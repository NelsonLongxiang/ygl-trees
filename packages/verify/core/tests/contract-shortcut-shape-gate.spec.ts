/**
 * #518 S19（#94 优先 5 第二片，统筹选 A issuecomment-7868068836）· 契约 1.6：`vu[].requires`（VU 依赖与短路）。
 *
 * 两半，缺一不可：
 *   ① 形状门（fail-closed）：后于 1.4 冻结的形态不得被静默忽略后冻结进旧版本的字节。
 *      实测引擎对 VU 的未知键不设防（runVerify 只有版本门与 version_shape）；只加字段不设门，
 *      1.1–1.4 的 spec 写 `requires` 会被原样接受，等形态启用时同一份字节的含义突然改变。
 *   ② 执行语义：上游结论不满足 → 本单元不执行，判 NEEDS-MATERIAL（不新增第五个 verdict）。
 *
 * 版本序：1.5 是 #518 S18（VU 标签与负责人，#572）的增量，另片合入；本文件不替它声明 1.5。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterAll, describe, expect, it } from "vitest";

import { CONTRACT_VERSION, isContractAtLeast16, KNOWN_CONTRACT_VERSIONS, type VerifySpec } from "../src/contract";
import { runVerify, shortcutShapeErrors, topoOrder, usesShortcutShapes } from "../src/engine";
import { SqliteRunner } from "../src/sqlite-runner";

const scratch = mkdtempSync(join(tmpdir(), "ygl-contract-shortcut-"));
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const dbPath = join(scratch, "orders.sqlite");
{
  const db = new DatabaseSync(dbPath);
  db.exec(
    "CREATE TABLE orders(id TEXT PRIMARY KEY, amount REAL); INSERT INTO orders VALUES ('o1',10),('o2',20),('o3',30);" +
      "CREATE TABLE empty_table(id TEXT PRIMARY KEY);"
  );
  db.close();
}

const NEW = "1.6";
const OLD = KNOWN_CONTRACT_VERSIONS.filter((v) => !isContractAtLeast16(v));

const mkSpec = (contractVersion: string, vu: unknown[]): VerifySpec =>
  ({
    contract_version: contractVersion,
    spec_id: "spec_shortcut",
    spec_version: 1,
    title: "vu[].requires",
    domain: "test",
    created: "2026-12-19T00:00:00.000Z",
    runtime_min: "1",
    verifier: { engine_version: "0.1.0", corpus_version: "1.5" },
    as_of: { kind: "snapshot", value: "2026-12-19T00:00:00.000Z" },
    attachments: [],
    sealed: { review: false },
    vu,
  }) as VerifySpec;

/**
 * One sql assert in the engine's real semantics: `fail_when` defaults to "rows>0" — any row found is a
 * violation; "rows==0" fails only when nothing is found. A "rows>0" query must carry its own WHERE.
 */
const unit = (id: string, sql: string, extra: Record<string, unknown> = {}) => ({
  id,
  role: "assert",
  title: id,
  severity: "S1",
  source_clause: id,
  expected_from: { quote: id, locator: "spec.md:1" },
  checker: { type: "sql", sql, fail_when: "rows>0" },
  ...extra,
});
/** PASSES on the fixture (no order is that expensive). */
const passing = (id: string, extra: Record<string, unknown> = {}) => unit(id, "SELECT id FROM orders WHERE amount > 1000", extra);
/** FAILS on the fixture (three orders qualify). */
const failing = (id: string, extra: Record<string, unknown> = {}) => unit(id, "SELECT id FROM orders WHERE amount > 5", extra);

/**
 * Runs the spec and records every SQL text the runner is asked for — "did this unit execute at all"
 * is then read off the recorded texts (a unit that was short-circuited never asks for its own SQL).
 */
async function run(spec: VerifySpec) {
  const runner = new SqliteRunner(dbPath);
  const asked: string[] = [];
  const real = runner.query.bind(runner);
  (runner as { query: (sql: string) => unknown[] }).query = (sql: string) => {
    asked.push(sql);
    return real(sql) as unknown[];
  };
  try {
    const report = await runVerify(spec, {
      runner,
      mode: "open",
      nowIso: () => "2026-12-19T00:00:00.000Z",
      runId: "run_shortcut",
    } as never);
    /** How many recorded queries carry this unit's own SQL text (case-insensitive). */
    const ran = (id: string): number => {
      const u = spec.vu.find((x) => x.id === id);
      const sql = String((u?.checker as { sql?: string })?.sql ?? "");
      return sql ? asked.filter((s) => s.toLowerCase().includes(sql.toLowerCase())).length : 0;
    };
    return { report, ran };
  } finally {
    runner.close();
  }
}
const vu = (r: { report: { vu: Array<{ id: string }> } }, id: string) => r.report.vu.find((v) => v.id === id)!;

describe("① shape gate for vu[].requires (#518 S19)", () => {
  it("1.6 is the current contract and sits above every earlier one", () => {
    expect(CONTRACT_VERSION).toBe(NEW);
    expect(isContractAtLeast16(NEW)).toBe(true);
    for (const v of ["1.1", "1.2", "1.3", "1.4", "1.5"]) expect(isContractAtLeast16(v)).toBe(false);
    expect(OLD.length).toBeGreaterThan(0);
  });

  it.each(KNOWN_CONTRACT_VERSIONS.filter((v) => v !== NEW))(
    "a %s spec that carries vu[].requires is refused at the gate and names the version to bump to",
    async (version) => {
      const spec = mkSpec(version, [passing("U1"), failing("U2", { requires: [{ vu: "U1", when: "PASS" }] })]);
      expect(usesShortcutShapes(spec)).toBe(true);
      await expect(run(spec)).rejects.toThrow(/version_shape/);
      await expect(run(spec)).rejects.toThrow(/1\.6-only shapes/);
      await expect(run(spec)).rejects.toThrow(/bump the spec to 1\.6/);
      await expect(run(spec)).rejects.toThrow(/U2/);
    }
  );

  it.each(KNOWN_CONTRACT_VERSIONS.filter((v) => v !== NEW))(
    "a %s spec without vu[].requires is untouched (same units in, same verdicts out)",
    async (version) => {
      // U2 would PASS on its own; with `requires` absent the engine runs both units in full (no short-circuit).
      const r = await run(mkSpec(version, [failing("U1"), passing("U2")]));
      expect(usesShortcutShapes(mkSpec(version, [failing("U1"), passing("U2")]))).toBe(false);
      expect(r.report.overall).toBe("FAIL");
      expect(r.report.vu.map((v) => v.verdict)).toEqual(["FAIL", "PASS"]);
      expect((vu(r, "U2") as { evidence?: { short_circuited?: unknown } }).evidence?.short_circuited).toBeUndefined();
    }
  );

  it("an empty or absent requires is not the new shape (no false refusal of ordinary specs)", () => {
    expect(usesShortcutShapes(mkSpec("1.2", [passing("U1", { requires: [] })]))).toBe(false);
    expect(usesShortcutShapes(mkSpec("1.2", [passing("U1")]))).toBe(false);
  });
});

describe("① shape of vu[].requires itself — every malformed entry is named", () => {
  const withReq = (id: string, requires: unknown, other: unknown[] = []) => mkSpec(NEW, [...other, failing(id, { requires })]);

  it("a well-formed requires has no shape errors", () => {
    expect(shortcutShapeErrors(withReq("U2", [{ vu: "U1", when: "PASS" }], [passing("U1")]))).toEqual([]);
  });

  it("points at the exact entry that is malformed", () => {
    const cases: Array<[unknown, RegExp]> = [
      [[{ vu: "NOPE", when: "PASS" }], /^U2\.requires\[0\]: references unknown unit NOPE$/],
      [[{ vu: "U2", when: "PASS" }], /^U2\.requires\[0\]: a unit cannot require itself \(U2\)$/],
      [[{ vu: "U1", when: "MAYBE" }], /^U2\.requires\[0\]: when must be one of PASS, FAIL, NEEDS-MATERIAL, ERROR \(got "MAYBE"\)$/],
      [[{ vu: "U1" }], /^U2\.requires\[0\]: when must be one of .* \(got undefined\)$/],
      [[{ vu: "", when: "PASS" }], /^U2\.requires\[0\]: vu must be a non-empty string$/],
      [["U1"], /^U2\.requires\[0\]: must be an object \{ vu, when \}$/],
    ];
    for (const [requires, re] of cases) {
      expect(shortcutShapeErrors(withReq("U2", requires, [passing("U1")]))).toEqual([expect.stringMatching(re)]);
    }
    expect(shortcutShapeErrors(mkSpec(NEW, [passing("U1", { requires: "U1" })]))).toEqual(["U1: requires must be an array"]);
  });

  it("reports every malformed entry, not only the first", () => {
    expect(shortcutShapeErrors(withReq("U2", [{ vu: "NOPE", when: "PASS" }, { vu: "U1", when: "NO" }], [passing("U1")]))).toHaveLength(2);
  });

  it("a requires cycle is refused and names every unit stuck in it", async () => {
    const spec = mkSpec(NEW, [
      failing("A", { requires: [{ vu: "B", when: "PASS" }] }),
      failing("B", { requires: [{ vu: "A", when: "PASS" }] }),
      passing("C"),
    ]);
    expect(shortcutShapeErrors(spec)).toEqual(["requires cycle detected among: A, B"]);
    await expect(run(spec)).rejects.toThrow(/requires cycle detected among: A, B/);
  });

  it("a malformed requires is refused even on a version that does not allow the shape", async () => {
    // `requires: "x"` is not "the new shape" (not a non-empty array), so the version gate does not fire;
    // the shape gate must still refuse it rather than let a non-array through.
    const spec = mkSpec("1.2", [passing("U1", { requires: "U1" })]);
    expect(usesShortcutShapes(spec)).toBe(false);
    await expect(run(spec)).rejects.toThrow(/U1: requires must be an array/);
  });
});

describe("① requires is an ordering edge: the required unit runs first", () => {
  it("a three-unit requires chain executes in dependency order whatever order the spec lists", () => {
    const a = failing("A");
    const b = failing("B", { requires: [{ vu: "A", when: "PASS" }] });
    const c = failing("C", { requires: [{ vu: "B", when: "PASS" }, { vu: "A", when: "PASS" }] });
    const listed = mkSpec(NEW, [c, a, b]);
    expect(topoOrder(listed.vu)).toEqual({ order: [a, b, c] });
  });

  it("a spec without requires keeps the order it always had", () => {
    const ids = [passing("B"), passing("A"), passing("C")];
    // today's rule: ready units are taken in id order, independent of listing order
    expect(topoOrder(ids).order.map((v) => v.id)).toEqual(["A", "B", "C"]);
    expect(topoOrder([ids[2], ids[1], ids[0]]).order.map((v) => v.id)).toEqual(["A", "B", "C"]);
  });
});

describe("② short-circuit semantics under 1.6", () => {
  it("P3: upstream FAIL, downstream requires PASS -> downstream NOT executed, NEEDS-MATERIAL, overall stays FAIL", async () => {
    const r = await run(mkSpec(NEW, [failing("U1"), passing("U2", { requires: [{ vu: "U1", when: "PASS" }] })]));
    const u2 = vu(r, "U2") as { verdict: string; evidence?: Record<string, unknown>; witness?: { rows_scanned: number } };
    expect(u2.verdict).toBe("NEEDS-MATERIAL");
    expect(u2.evidence?.short_circuited).toEqual({
      by: "U1",
      expected: "PASS",
      got: "FAIL",
      all_unmet: [{ vu: "U1", expected: "PASS", got: "FAIL" }],
    });
    expect(String(u2.evidence?.reason)).toMatch(/requires not met: U1 FAIL \(expected PASS\) — unit not executed/);
    // it really did not run: no query was issued for it, and its witness is an honest zero scan
    expect(r.ran("U2")).toBe(0);
    expect(u2.witness?.rows_scanned).toBe(0);
    expect(r.report.overall).toBe("FAIL");
  });

  it("P4: upstream PASS, downstream requires PASS -> downstream runs exactly as today", async () => {
    const r = await run(mkSpec(NEW, [passing("U1"), failing("U2", { requires: [{ vu: "U1", when: "PASS" }] })]));
    expect((vu(r, "U2") as { verdict: string }).verdict).toBe("FAIL");
    expect((vu(r, "U2") as { evidence?: Record<string, unknown> }).evidence?.short_circuited).toBeUndefined();
    expect(r.ran("U2")).toBeGreaterThan(0);
  });

  it("P5: a short-circuited unit never turns the overall into FAIL", async () => {
    // U1 PASSES; U2 asks for a row that does not exist and so NEEDS-MATERIAL? No: "rows==0" FAILs.
    // Build a genuine NEEDS-MATERIAL instead: a table with no rows to scan.
    const empty = unit("U2", "SELECT id FROM empty_table WHERE id = 'x'", { checker: { type: "sql", sql: "SELECT id FROM empty_table WHERE id = 'x'", fail_when: "rows>0" } });
    const r = await run(
      mkSpec(NEW, [
        passing("U1"),
        empty,
        passing("U3", { requires: [{ vu: "U1", when: "PASS" }, { vu: "U2", when: "PASS" }] }),
      ])
    );
    expect((vu(r, "U2") as { verdict: string }).verdict).toBe("NEEDS-MATERIAL");
    expect((vu(r, "U3") as { verdict: string }).verdict).toBe("NEEDS-MATERIAL");
    expect(r.report.overall).toBe("NEEDS-MATERIAL");
    expect(r.report.summary.fail).toBe(0);
  });

  it("P6: short-circuit chains, and each link names the unit that triggered it", async () => {
    const r = await run(
      mkSpec(NEW, [
        failing("A"),
        passing("B", { requires: [{ vu: "A", when: "PASS" }] }),
        passing("C", { requires: [{ vu: "B", when: "PASS" }] }),
      ])
    );
    type Ev = { verdict: string; evidence?: { short_circuited?: { by: string; got: string } } };
    const b = vu(r, "B") as Ev;
    const c = vu(r, "C") as Ev;
    expect(b.verdict).toBe("NEEDS-MATERIAL");
    expect(b.evidence?.short_circuited).toMatchObject({ by: "A", got: "FAIL" });
    expect(c.verdict).toBe("NEEDS-MATERIAL");
    expect(c.evidence?.short_circuited).toMatchObject({ by: "B", got: "NEEDS-MATERIAL" });
    expect(r.ran("B")).toBe(0);
    expect(r.ran("C")).toBe(0);
    expect(r.report.overall).toBe("FAIL");
  });

  it("requires FAIL: a unit runs only when its upstream did NOT pass", async () => {
    const r = await run(mkSpec(NEW, [failing("U1"), passing("U2", { requires: [{ vu: "U1", when: "FAIL" }] })]));
    expect((vu(r, "U2") as { verdict: string }).verdict).toBe("PASS");
    expect(r.ran("U2")).toBeGreaterThan(0);
  });

  it("a downstream without requires keeps the pre-1.6 behaviour", async () => {
    const r = await run(mkSpec(NEW, [failing("U1"), passing("U2")]));
    expect(r.report.vu.map((v) => v.verdict)).toEqual(["FAIL", "PASS"]);
    expect(r.ran("U2")).toBeGreaterThan(0);
  });
});
