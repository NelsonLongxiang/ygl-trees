//! 统筹单 27fc621b 追补（#460 同类合约差异）：JS prepare 冻出的 spec 里 `as_of` 可能是纯字符串
//! （快照时刻），新合约要求 `{kind, value}`。已冻结 spec 不能改，Rust 读入时把字符串规范化成
//! `{kind:"snapshot", value}`（kind 照 JS contract.ts 的唯一合法取值）。本文件钉住两种读入形态。

use serde_json::json;
use yglverify::contract::{AsOfRef, VerifySpec};

#[test]
fn string_as_of_normalizes_to_snapshot_ref() {
    let a: AsOfRef = serde_json::from_value(json!("2026-12-09T00:00:00.000Z")).expect("string form must deserialize");
    assert_eq!(a.kind, "snapshot");
    assert_eq!(a.value, "2026-12-09T00:00:00.000Z");
}

#[test]
fn object_as_of_still_works() {
    let a: AsOfRef = serde_json::from_value(json!({ "kind": "snapshot", "value": "2026-12-09T00:00:00.000Z" }))
        .expect("object form must deserialize");
    assert_eq!(a.kind, "snapshot");
    assert_eq!(a.value, "2026-12-09T00:00:00.000Z");
}

fn spec_json(as_of: serde_json::Value) -> serde_json::Value {
    json!({
        "contract_version": "1.3", "spec_id": "spec_asof_string", "spec_version": 1, "title": "asof", "domain": "test",
        "created": "2026-12-09T00:00:00.000Z", "runtime_min": "1",
        "verifier": { "engine_version": "test", "corpus_version": "1.3" },
        "as_of": as_of,
        "vu": [ { "id": "V1", "role": "assert", "severity": "S1", "source_clause": "clause V1",
                  "checker": { "type": "count", "predicate": { "from": "t", "select": ["id"] }, "op": ">=", "value": 1 } } ],
        "attachments": [], "sealed": { "review": false }
    })
}

#[test]
fn verify_spec_accepts_string_as_of_and_prefers_snapshot_kind() {
    let spec: VerifySpec = serde_json::from_value(spec_json(json!("2026-12-09T00:00:00.000Z")))
        .expect("string as_of must not reject the spec");
    assert_eq!(spec.as_of.kind, "snapshot");
    assert_eq!(spec.as_of.value, "2026-12-09T00:00:00.000Z");
}

#[test]
fn verify_spec_accepts_object_as_of_unchanged() {
    let spec: VerifySpec = serde_json::from_value(spec_json(json!({ "kind": "snapshot", "value": "2026-12-10T00:00:00.000Z" })))
        .expect("object as_of must not reject the spec");
    assert_eq!(spec.as_of.kind, "snapshot");
    assert_eq!(spec.as_of.value, "2026-12-10T00:00:00.000Z");
}
