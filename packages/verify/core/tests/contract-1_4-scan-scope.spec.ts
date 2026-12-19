import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterAll, describe, expect, it } from "vitest";

import { CONTRACT_VERSION, KNOWN_CONTRACT_VERSIONS, type VerifySpec } from "../src/contract";
import { runVerify } from "../src/engine";
import { SqliteRunner } from "../src/sqlite-runner";

const scratch = mkdtempSync(join(tmpdir(), "ygl-contract-14-"));
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function makeDb(name: string, sql: string): string {
  const dbPath = join(scratch, `${name}.sqlite`);
  const db = new DatabaseSync(dbPath);
  db.exec(sql);
  db.close();
  return dbPath;
}

function mkSpec(contractVersion: string, vu: unknown[], views?: unknown[]): VerifySpec {
  return {
    contract_version: contractVersion,
    spec_id: "spec_14_scan",
    spec_version: 1,
    title: "contract 1.4 scan scope",
    domain: "test",
    created: "2026-12-18T00:00:00.000Z",
    runtime_min: "1",
    verifier: { engine_version: "0.1.0", corpus_version: "1.5" },
    as_of: { kind: "snapshot", value: "2026-12-18T00:00:00.000Z" },
    attachments: [],
    sealed: { review: false },
    ...(views ? { views } : {}),
    vu,
  } as VerifySpec;
}

const unit = (id: string, checker: unknown) => ({
  id,
  role: "assert",
  title: id,
  severity: "S1",
  source_clause: id,
  expected_from: { quote: id, locator: "spec.md:1" },
  checker,
});

async function exec(dbPath: string, spec: VerifySpec) {
  const runner = new SqliteRunner(dbPath);
  try {
    return await runVerify(spec, { runner, mode: "open", nowIso: () => "2026-12-18T00:00:00.000Z", runId: "run_c14" });
  } finally {
    runner.close();
  }
}

describe("contract 1.4 (#518 S2): count/exists predicate scan scope & version gate", () => {
  const dbPath = makeDb(
    "orders",
    `
      CREATE TABLE orders (id INTEGER PRIMARY KEY, batch TEXT, status TEXT, path TEXT);
      INSERT INTO orders (id, batch, status, path) VALUES
        (1, 'b1', 'ok', 'pkg/a.ts'),
        (2, 'b1', 'ok', 'pkg/b.ts'),
        (3, 'b1', 'err', 'pkg/c.ts'),
        (4, 'b2', 'ok', 'other/d.ts');
      CREATE TABLE policy (id INTEGER PRIMARY KEY, limit_n INTEGER);
      CREATE TABLE non_empty_policy (id INTEGER PRIMARY KEY, limit_n INTEGER);
      INSERT INTO non_empty_policy (id, limit_n) VALUES (1, 5);
    `,
  );

  // #518 S19 raised CONTRACT_VERSION to 1.6 (vu[].requires). 1.5 is #518 S18's increment (#572), not merged:
  // it stays unadvertised and refused here until that PR lands and updates this very line.
  it("advertises 1.6 in CONTRACT_VERSION/KNOWN_CONTRACT_VERSIONS and rejects 1.5", async () => {
    expect(CONTRACT_VERSION).toBe("1.6");
    expect([...KNOWN_CONTRACT_VERSIONS]).toEqual(["1.1", "1.2", "1.3", "1.4", "1.6"]);
    await expect(
      exec(dbPath, mkSpec("1.5", [unit("V1", { type: "exists", predicate: { from: "orders", select: ["id"] }, expect: true })])),
    ).rejects.toThrow("unsupported contract_version 1.5");
  });

  it("1.4 enforces empty scan scope -> NEEDS-MATERIAL for count (PASS/FAIL/against) and exists (true/false), while 1.3 stays compatible", async () => {
    const emptyScan = { op: "and", conditions: [{ col: "batch", op: "=", value: "b9" }] };
    const whereBad = { op: "and", conditions: [{ col: "status", op: "=", value: "bad" }] };
    const vus = [
      unit("V1", { type: "count", predicate: { from: "orders", select: ["id"], scan: emptyScan, where: whereBad }, op: ">=", value: 1 }),
      unit("V2", { type: "count", predicate: { from: "orders", select: ["id"], scan: emptyScan, where: whereBad }, op: "==", value: 0 }),
      unit("V3", { type: "count", predicate: { from: "orders", select: ["id"], scan: emptyScan, where: whereBad }, against: { from: "non_empty_policy", col: "limit_n", agg: "max" }, op: "<=" }),
      unit("V4", { type: "exists", predicate: { from: "orders", select: ["id"], scan: emptyScan, where: whereBad }, expect: true }),
      unit("V5", { type: "exists", predicate: { from: "orders", select: ["id"], scan: emptyScan, where: whereBad }, expect: false }),
    ];

    const r14 = await exec(dbPath, mkSpec("1.4", vus));
    expect(r14.contract_version).toBe("1.4");
    expect(r14.overall).toBe("NEEDS-MATERIAL");
    for (const r of r14.vu) {
      expect(r.verdict, r.id).toBe("NEEDS-MATERIAL");
      expect(r.witness?.rows_scanned, r.id).toBe(0);
      expect(r.witness?.rows_matched, r.id).toBe(0);
    }

    // Legacy 1.3 keeps whole-table scanned count (4) and original verdicts.
    const r13 = await exec(dbPath, mkSpec("1.3", vus));
    expect(r13.vu.map((v) => `${v.id}:${v.verdict}:${v.witness?.rows_scanned}`)).toEqual([
      "V1:FAIL:4",
      "V2:PASS:4",
      "V3:PASS:4",
      "V4:FAIL:4",
      "V5:PASS:4",
    ]);
  });

  it("1.4 preserves ERROR priority over empty scan (against NULL) and inherits 1.3 glob/views shapes", async () => {
    const emptyScan = { op: "and", conditions: [{ col: "batch", op: "=", value: "b9" }] };
    const b1Scan = { op: "and", conditions: [{ col: "batch", op: "=", value: "b1" }] };
    const r = await exec(
      dbPath,
      mkSpec("1.4", [
        unit("V1", {
          type: "count",
          predicate: { from: "orders", select: ["id"], scan: emptyScan, where: { op: "and", conditions: [{ col: "status", op: "=", value: "ok" }] } },
          against: { from: "policy", col: "limit_n", agg: "max" },
          op: "<=",
        }),
        unit("V2", {
          type: "count",
          predicate: { from: "orders", select: ["id"], scan: b1Scan, where: { op: "and", conditions: [{ col: "path", op: "glob", value: "pkg/*" }] } },
          op: "==",
          value: 3,
        }),
      ]),
    );
    expect(r.vu[0].verdict).toBe("ERROR");
    expect(r.vu[0].witness?.rows_scanned).toBe(0);
    expect(r.vu[1].verdict).toBe("PASS");
    expect(r.vu[1].witness).toMatchObject({ rows_scanned: 3, rows_matched: 3 });
  });
});
