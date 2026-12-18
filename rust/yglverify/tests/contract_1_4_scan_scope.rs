//! Contract 1.4 (#518 S2): count/exists predicate empty-scan-scope gate, ERROR priority,
//! 1.3 shape inheritance, and legacy 1.3 compatibility on the Rust engine.

mod common;

use std::fs;
use std::process::Command;

use serde_json::{json, Value};

fn bin() -> String {
    env!("CARGO_BIN_EXE_yglverify").to_string()
}

fn seed_db(dir: &std::path::Path) -> std::path::PathBuf {
    let p = dir.join("orders.sqlite");
    let conn = rusqlite::Connection::open(&p).unwrap();
    conn.execute_batch(
        "
        CREATE TABLE orders (id INTEGER PRIMARY KEY, batch TEXT, status TEXT, path TEXT);
        INSERT INTO orders (id, batch, status, path) VALUES
          (1, 'b1', 'ok', 'pkg/a.ts'),
          (2, 'b1', 'ok', 'pkg/b.ts'),
          (3, 'b1', 'err', 'pkg/c.ts'),
          (4, 'b2', 'ok', 'other/d.ts');
        CREATE TABLE policy (id INTEGER PRIMARY KEY, limit_n INTEGER);
        CREATE TABLE non_empty_policy (id INTEGER PRIMARY KEY, limit_n INTEGER);
        INSERT INTO non_empty_policy (id, limit_n) VALUES (1, 5);
        ",
    )
    .unwrap();
    p
}

fn mk_spec(version: &str, vu: Value) -> Value {
    json!({
        "contract_version": version,
        "spec_id": "spec_14_scan",
        "spec_version": 1,
        "title": "contract 1.4 scan scope",
        "domain": "test",
        "created": "2026-12-18T00:00:00.000Z",
        "runtime_min": "1",
        "verifier": { "engine_version": "0.1.0", "corpus_version": "1.5" },
        "as_of": { "kind": "snapshot", "value": "2026-12-18T00:00:00.000Z" },
        "attachments": [],
        "sealed": { "review": false },
        "vu": vu
    })
}

fn unit(id: &str, checker: Value) -> Value {
    json!({
        "id": id,
        "role": "assert",
        "title": id,
        "severity": "S1",
        "source_clause": id,
        "expected_from": { "quote": id, "locator": "spec.md:1" },
        "checker": checker
    })
}

fn run_raw(dir: &std::path::Path, db: &std::path::Path, name: &str, spec: &Value) -> std::process::Output {
    let sp = dir.join(format!("{name}.json"));
    fs::write(&sp, serde_json::to_string(spec).unwrap()).unwrap();
    Command::new(bin())
        .args([
            "run",
            "--spec",
            sp.to_str().unwrap(),
            "--db",
            db.to_str().unwrap(),
            "--json",
            "--now",
            "2026-12-18T00:00:00.000Z",
            "--run-id",
            "run_c14",
        ])
        .output()
        .unwrap()
}

#[test]
fn contract_1_4_empty_scan_error_priority_and_legacy_1_3_compat() {
    let dir = common::TempDir::new("yglverify", "c14-scan");
    let db = seed_db(&dir);

    // Unsupported 1.5 rejected.
    let bad = run_raw(
        &dir,
        &db,
        "v15",
        &mk_spec("1.5", json!([unit("V1", json!({ "type": "exists", "predicate": { "from": "orders", "select": ["id"] }, "expect": true }))])),
    );
    assert!(!bad.status.success());
    let stderr = String::from_utf8_lossy(&bad.stderr);
    assert!(stderr.contains("unsupported contract_version \"1.5\""), "{stderr}");

    let empty_scan = json!({ "op": "and", "conditions": [{ "col": "batch", "op": "=", "value": "b9" }] });
    let where_bad = json!({ "op": "and", "conditions": [{ "col": "status", "op": "=", "value": "bad" }] });
    let vus = json!([
        unit("V1", json!({ "type": "count", "predicate": { "from": "orders", "select": ["id"], "scan": empty_scan, "where": where_bad }, "op": ">=", "value": 1 })),
        unit("V2", json!({ "type": "count", "predicate": { "from": "orders", "select": ["id"], "scan": empty_scan, "where": where_bad }, "op": "==", "value": 0 })),
        unit("V3", json!({ "type": "count", "predicate": { "from": "orders", "select": ["id"], "scan": empty_scan, "where": where_bad }, "against": { "from": "non_empty_policy", "col": "limit_n", "agg": "max" }, "op": "<=" })),
        unit("V4", json!({ "type": "exists", "predicate": { "from": "orders", "select": ["id"], "scan": empty_scan, "where": where_bad }, "expect": true })),
        unit("V5", json!({ "type": "exists", "predicate": { "from": "orders", "select": ["id"], "scan": empty_scan, "where": where_bad }, "expect": false })),
    ]);

    // Under 1.4: all 5 empty-scan units become NEEDS-MATERIAL with rows_scanned=0.
    let out14 = run_raw(&dir, &db, "v14", &mk_spec("1.4", vus.clone()));
    assert!(out14.status.success(), "{}", String::from_utf8_lossy(&out14.stderr));
    let r14: Value = serde_json::from_slice(&out14.stdout).unwrap();
    assert_eq!(r14["contract_version"], "1.4");
    assert_eq!(r14["overall"], "NEEDS-MATERIAL");
    for vu in r14["vu"].as_array().unwrap() {
        assert_eq!(vu["verdict"], "NEEDS-MATERIAL", "{vu}");
        assert_eq!(vu["witness"]["rows_scanned"], 0, "{vu}");
        assert_eq!(vu["witness"]["rows_matched"], 0, "{vu}");
    }

    // Under legacy 1.3: whole-table scanned count (4) and original verdicts preserved.
    let out13 = run_raw(&dir, &db, "v13", &mk_spec("1.3", vus));
    assert!(out13.status.success(), "{}", String::from_utf8_lossy(&out13.stderr));
    let r13: Value = serde_json::from_slice(&out13.stdout).unwrap();
    let summary: Vec<String> = r13["vu"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| format!("{}:{}:{}", v["id"].as_str().unwrap(), v["verdict"].as_str().unwrap(), v["witness"]["rows_scanned"]))
        .collect();
    assert_eq!(summary, vec!["V1:FAIL:4", "V2:PASS:4", "V3:PASS:4", "V4:FAIL:4", "V5:PASS:4"]);

    // ERROR priority (against NULL on empty scan) + 1.3 glob shape under 1.4.
    let b1_scan = json!({ "op": "and", "conditions": [{ "col": "batch", "op": "=", "value": "b1" }] });
    let prio_spec = mk_spec(
        "1.4",
        json!([
            unit("V1", json!({
                "type": "count",
                "predicate": { "from": "orders", "select": ["id"], "scan": empty_scan, "where": { "op": "and", "conditions": [{ "col": "status", "op": "=", "value": "ok" }] } },
                "against": { "from": "policy", "col": "limit_n", "agg": "max" },
                "op": "<="
            })),
            unit("V2", json!({
                "type": "count",
                "predicate": { "from": "orders", "select": ["id"], "scan": b1_scan, "where": { "op": "and", "conditions": [{ "col": "path", "op": "glob", "value": "pkg/*" }] } },
                "op": "==",
                "value": 3
            }))
        ]),
    );
    let out_prio = run_raw(&dir, &db, "v14_prio", &prio_spec);
    assert!(out_prio.status.success(), "{}", String::from_utf8_lossy(&out_prio.stderr));
    let r_prio: Value = serde_json::from_slice(&out_prio.stdout).unwrap();
    assert_eq!(r_prio["vu"][0]["verdict"], "ERROR");
    assert_eq!(r_prio["vu"][0]["witness"]["rows_scanned"], 0);
    assert_eq!(r_prio["vu"][1]["verdict"], "PASS");
    assert_eq!(r_prio["vu"][1]["witness"]["rows_scanned"], 3);
    assert_eq!(r_prio["vu"][1]["witness"]["rows_matched"], 3);
}
