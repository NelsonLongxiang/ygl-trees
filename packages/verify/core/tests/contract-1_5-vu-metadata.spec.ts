/**
 * #518 优先 4 (#94 选 A): VU tags/owner under contract 1.5 only — the version gate, the verbatim
 * report projection, and the guarantee that verifier output without them is byte-identical.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterAll, describe, expect, it } from "vitest";

import { CONTRACT_VERSION, KNOWN_CONTRACT_VERSIONS, type VerifySpec } from "../src/contract";
import { runVerify, uses15Shapes } from "../src/engine";
import { SqliteRunner } from "../src/sqlite-runner";

const scratch = mkdtempSync(join(tmpdir(), "ygl-contract-15-"));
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

const DB = makeDb("orders", `CREATE TABLE orders (id INTEGER PRIMARY KEY, batch TEXT, status TEXT);
  INSERT INTO orders (id, batch, status) VALUES (1, 'b1', 'ok'), (2, 'b1', 'bad');`);

function mkSpec(contractVersion: string, vu: unknown[]): VerifySpec {
  return {
    contract_version: contractVersion,
    spec_id: "spec_15_vu_metadata",
    spec_version: 1,
    title: "contract 1.5 VU metadata",
    domain: "test",
    created: "2026-12-19T00:00:00.000Z",
    runtime_min: "1",
    verifier: { engine_version: "0.1.0", corpus_version: "1.7" },
    as_of: { kind: "snapshot", value: "2026-12-19T00:00:00.000Z" },
    attachments: [],
    sealed: { review: false },
    vu,
  } as VerifySpec;
}

const unit = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  role: "assert",
  title: id,
  severity: "S1",
  source_clause: id,
  expected_from: { quote: id, locator: "spec.md:1" },
  // A sql unit passes when it finds nothing: match a status the snapshot never holds.
  checker: { type: "sql", sql: `SELECT id FROM orders WHERE status = '${id === "V1" ? "never-present" : "also-absent"}'` },
  ...extra,
});

async function exec(spec: VerifySpec) {
  const runner = new SqliteRunner(DB);
  try {
    return await runVerify(spec, { runner, mode: "open", nowIso: () => "2026-12-19T00:00:00.000Z", runId: "run_c15" });
  } finally {
    runner.close();
  }
}

describe("contract 1.5 (#518 优先 4): VU tags & owner", () => {
  it("is the contract the engine advertises, and 1.1-1.4 stay runnable", () => {
    expect(CONTRACT_VERSION).toBe("1.5");
    expect([...KNOWN_CONTRACT_VERSIONS]).toEqual(["1.1", "1.2", "1.3", "1.4", "1.5"]);
  });

  it.each(["1.1", "1.2", "1.3", "1.4"])("refuses tags/owner under %s through version_shape and names 1.5", async (version) => {
    for (const extra of [{ tags: ["sdk"] }, { owner: "seat-a" }]) {
      await expect(exec(mkSpec(version, [unit("V1", extra)]))).rejects.toThrow(
        /version_shape: .*but uses 1\.5-only shapes \(VU tags \/ owner\) — bump the spec to 1\.5/,
      );
    }
    expect(uses15Shapes(mkSpec(version, [unit("V1", { tags: ["sdk"] })]))).toBe(true);
  });

  it("runs a 1.5 spec with tags/owner and projects both verbatim into vu[]", async () => {
    const report = await exec(mkSpec("1.5", [unit("V1", { tags: ["sdk", "contract-1.5"], owner: "seat-a" })]));
    expect(report.contract_version).toBe("1.5");
    expect(report.overall).toBe("PASS");
    expect(report.vu[0].tags).toEqual(["sdk", "contract-1.5"]);
    expect(report.vu[0].owner).toBe("seat-a");
  });

  it("omits them when the unit declares none — a report without metadata serializes as before", async () => {
    const withMeta = await exec(mkSpec("1.5", [unit("V1", { tags: ["x"], owner: "o" })]));
    const without = await exec(mkSpec("1.5", [unit("V1")]));
    expect(Object.keys(withMeta.vu[0])).toContain("tags");
    expect(Object.keys(withMeta.vu[0])).toContain("owner");
    expect(Object.keys(without.vu[0])).not.toContain("tags");
    expect(Object.keys(without.vu[0])).not.toContain("owner");
    // Dropping the two metadata keys from the tagged result leaves exactly the untagged one.
    const strip = (r: Record<string, unknown>) => { const { tags, owner, ...rest } = r; return rest; };
    expect(JSON.stringify(strip(withMeta.vu[0] as Record<string, unknown>))).toBe(
      JSON.stringify(without.vu[0]),
    );
    expect(JSON.stringify(withMeta.summary)).toBe(JSON.stringify(without.summary));
    expect(withMeta.overall).toBe(without.overall);
  });

  it("does not change verdict or overall: the same unit with and without metadata folds the same", async () => {
    const plain = await exec(mkSpec("1.5", [unit("V1", {}), unit("V2", {})]));
    const tagged = await exec(mkSpec("1.5", [unit("V1", { tags: ["a"], owner: "o" }), unit("V2", { tags: ["b"] })]));
    expect(tagged.overall).toBe(plain.overall);
    expect(tagged.summary).toEqual(plain.summary);
    expect(tagged.vu.map((v) => v.verdict)).toEqual(plain.vu.map((v) => v.verdict));
  });

  it("rejects a tag that is not a lower-case slug and an empty owner, naming the unit", async () => {
    for (const bad of ["SDK", "has space", "-lead", "a/b"]) {
      await expect(exec(mkSpec("1.5", [unit("V1", { tags: [bad] })]))).rejects.toThrow(/V1: VU tag .* is not a lower-case slug/);
    }
    // The length bound is part of the syntax: 64 chars passes, 65 does not.
    expect(await exec(mkSpec("1.5", [unit("V1", { tags: ["a".repeat(64)] })]))).toBeTruthy();
    await expect(exec(mkSpec("1.5", [unit("V1", { tags: ["a".repeat(65)] })]))).rejects.toThrow(/V1: VU tag .* is not a lower-case slug/);
    await expect(exec(mkSpec("1.5", [unit("V1", { owner: "   " })]))).rejects.toThrow(/V1: VU owner must be a non-empty string/);
    await expect(exec(mkSpec("1.5", [unit("V1", { owner: "" })]))).rejects.toThrow(/V1: VU owner must be a non-empty string/);
  });

  // Review round 2 (#572, node-a): the shape is part of the contract. A string was iterated
  // character by character and accepted, a null was written out as null, and {} threw a raw
  // TypeError — all under a 1.5 spec that should have refused them.
  it("refuses a tags value that is not an array, in the same voice as the owner rule", async () => {
    for (const bad of ["abc", null, {}]) {
      await expect(exec(mkSpec("1.5", [unit("V1", { tags: bad })]))).rejects.toThrow(
        /V1: VU tags must be an array of lower-case slugs \(contract 1\.5\)/,
      );
    }
    // A non-array is refused under 1.1-1.4 by the version gate first, not by the shape check.
    for (const version of ["1.1", "1.2", "1.3", "1.4"]) {
      await expect(exec(mkSpec(version, [unit("V1", { tags: "abc" })]))).rejects.toThrow(/version_shape/);
    }
  });

  // Review round 2: the projection has to land on every result shape, not just the fact one.
  // Dropping `...vuMetadata(vu)` from the source branch or from the agent/command branch
  // survived the earlier suite, so those two are pinned here.
  it("projects tags/owner on a source unit and on an agent unit, not only on a fact unit", async () => {
    const report = await exec(
      mkSpec("1.5", [
        {
          ...unit("S1", { role: "source", outputs: ["rows"], tags: ["sdk"], owner: "seat-src" }),
          checker: { type: "sql", sql: "SELECT id FROM orders" },
        },
        {
          ...unit("V1", { tags: ["agent-tag"], owner: "seat-agent" }),
          checker: {
            type: "agent",
            rubric: [{ id: "R1", point: "faithful", evidence_required: "quote" }],
            pass_if: "all",
          },
        },
      ]),
    );
    const s1 = report.vu.find((v) => v.id === "S1")!;
    const v1 = report.vu.find((v) => v.id === "V1")!;
    expect(s1.role).toBe("source");
    expect(s1.tags).toEqual(["sdk"]);
    expect(s1.owner).toBe("seat-src");
    expect(v1.checker_type).toBe("agent");
    expect(v1.tags).toEqual(["agent-tag"]);
    expect(v1.owner).toBe("seat-agent");
  });

  // Review round 2: a 1.5 spec keeps the 1.3 guarantees. Removing 1.5 from isContractAtLeast13
  // used to survive the whole suite, so a 1.5 spec using glob was never exercised.
  it("a 1.5 spec still uses glob: the 1.3 shape stays available under 1.5", async () => {
    const globSpec = mkSpec("1.5", [
      unit("V1", {
        tags: ["sdk"],
        checker: {
          type: "sql",
          predicate: {
            from: "orders",
            select: ["id"],
            where: { op: "and", conditions: [{ col: "status", op: "glob", value: "o*" }] },
          },
          fail_when: "rows>0",
        },
      }),
    ]);
    const report = await exec(globSpec);
    expect(report.contract_version).toBe("1.5");
    // Two rows match 'o*' (both status values are 'ok' except row 2 which is 'bad').
    expect(report.vu[0].verdict).toBe("FAIL");
    expect(report.vu[0].tags).toEqual(["sdk"]);
  });

  // Review round 2: a 1.5 spec keeps the 1.4 guarantee too — an empty scan scope is NEEDS-MATERIAL.
  it("a 1.5 spec still judges an empty scan scope NEEDS-MATERIAL", async () => {
    const emptyScan = { op: "and", conditions: [{ col: "batch", op: "=", value: "never-a-batch" }] };
    const report = await exec(
      mkSpec("1.5", [
        unit("V1", {
          tags: ["sdk"],
          checker: {
            type: "count",
            predicate: {
              from: "orders",
              select: ["id"],
              scan: emptyScan,
              where: { op: "and", conditions: [{ col: "status", op: "=", value: "bad" }] },
            },
            op: ">=",
            value: 1,
          },
        }),
      ]),
    );
    expect(report.contract_version).toBe("1.5");
    expect(report.vu[0].verdict).toBe("NEEDS-MATERIAL");
    expect(report.vu[0].witness?.rows_scanned).toBe(0);
    expect(report.vu[0].witness?.rows_matched).toBe(0);
    expect(report.overall).toBe("NEEDS-MATERIAL");
    expect(report.vu[0].tags).toEqual(["sdk"]);
  });
});
