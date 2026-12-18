/**
 * Tree Contract 1.3 (#518 S6, #94 item 3, TS-only):
 *   1. quorum(N) decidability: infra blockage (ERROR / INFRA_BLOCKED) is never counted as business FAIL
 *   2. count_fail(k): tolerate up to k business FAIL children (0 <= k < children.length)
 *   3. seq: execute in declared order, short-circuit on first non-PASS, mark rest skipped
 *   4. first_decisive: try in declared order with required strategies[] (precondition/success_when/switch_on),
 *      switch on INFRA_BLOCKED, stop on first decisive (PASS/FAIL) or higher-precedence (STALE/NEUTRALIZED)
 *   5. severity: "block" | "warn": projection-only (`blocking_projection`), never alters five-value total order
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { DB } from "../../../core/database/src/db";
import { Store } from "../../../research/pipeline/src/reads";
import { run as runVerifyCmd } from "../src/verify-cmds";
import { verifyArchiveFile } from "../src/archive";
import {
  aggregateTreeVerdict,
  computeBlockingProjection,
  validateTreeSpec,
  type TreeStrategySpec,
} from "../src/verify-tree";
import { createWorkspaceOrmFixture } from "../../../../tests/support/workspace-orm";

const REPO = resolve(__dirname, "../../../..");
const ormFixture = createWorkspaceOrmFixture();

let workRoot = "";
let home = "";
let db!: DB;
let store!: Store;
let snaps: Record<"good" | "bad" | "empty" | "schema", string>;
let seqCounter = 0;

function makeCaptureCtx() {
  const payloads: any[] = [];
  const errors: string[] = [];
  return {
    ctx: {
      json: true,
      color: false,
      quiet: true,
      emitJson: (p: unknown) => payloads.push(p),
      failJson: (m: string) => errors.push(m),
    },
    payloads,
    errors,
  };
}

async function runTreeCmd(action: "tree" | "submit", rest: string[], flags: Record<string, any> = {}) {
  const cap = makeCaptureCtx();
  const env = { orm: ormFixture, home, db, store, ctx: cap.ctx, version: "0.132.0-t13" } as any;
  const rc = await runVerifyCmd(env, action, rest, { flags });
  return { rc, json: cap.payloads[0], error: cap.errors.join("\n") };
}

async function prepareTree(treeObj: Record<string, unknown>, extraFlags: Record<string, any> = {}) {
  const matId = `mat_t13_${++seqCounter}`;
  const matDir = join(home, "verify", "materials", matId);
  mkdirSync(matDir, { recursive: true });
  writeFileSync(join(matDir, "material.txt"), JSON.stringify(treeObj, null, 2), "utf8");
  writeFileSync(
    join(matDir, "material.json"),
    JSON.stringify({ material_id: matId, title: `t13-${seqCounter}`, created: "2026-12-18T00:00:00.000Z", text_sha256: "", text_path: "material.txt", files: [] }),
    "utf8",
  );
  return runTreeCmd("tree", ["prepare", matId], extraFlags);
}

const strat = (node_id: string, extra: Partial<TreeStrategySpec> = {}): TreeStrategySpec => ({
  node_id,
  precondition: `snapshot has inputs for ${node_id}`,
  success_when: `${node_id} returns decisive PASS or FAIL`,
  switch_on: "INFRA_BLOCKED",
  ...extra,
});

beforeAll(() => {
  mkdirSync(join(REPO, "tmp"), { recursive: true });
  workRoot = mkdtempSync(join(REPO, "tmp", "verify-tree-13-"));
  home = join(workRoot, "home");
  mkdirSync(home, { recursive: true });
  db = new DB(join(workRoot, "ygl.db"));
  store = new Store(db);

  // Seed a frozen leaf spec (sql rows>0 fails when value < 0; empty table -> NEEDS-MATERIAL; missing table -> ERROR)
  const specId = "spec_t13_leaf";
  const specDir = join(home, "verify", "specs", specId);
  const matDir = join(home, "verify", "materials", "mat_t13_leaf");
  mkdirSync(specDir, { recursive: true });
  mkdirSync(matDir, { recursive: true });
  writeFileSync(join(matDir, "material.txt"), "S1 values must be nonnegative.\n", "utf8");
  writeFileSync(
    join(matDir, "material.json"),
    JSON.stringify({ material_id: "mat_t13_leaf", title: "leaf", created: "2026-12-18T00:00:00.000Z", text_sha256: "", text_path: "material.txt", files: [] }),
    "utf8",
  );
  writeFileSync(join(specDir, "prepare.json"), JSON.stringify({ material_id: "mat_t13_leaf" }), "utf8");
  writeFileSync(
    join(specDir, "spec.json"),
    JSON.stringify({
      contract_version: "1.2",
      spec_id: specId,
      spec_version: 1,
      title: "leaf",
      domain: "general",
      created: "2026-12-18T00:00:00.000Z",
      runtime_min: "",
      verifier: { engine_version: "0.132.0-t13", corpus_version: "1.4" },
      as_of: { kind: "snapshot", value: "2026-12-18T00:00:00.000Z" },
      attachments: [],
      sealed: { review: false },
      vu: [
        {
          id: "V1",
          role: "assert",
          title: "nonnegative",
          severity: "S3",
          source_clause: "S1 values must be nonnegative.",
          expected_from: { quote: "S1 values must be nonnegative.", locator: "material.txt#L1" },
          checker: { type: "sql", sql: "SELECT id FROM records WHERE value < 0", fail_when: "rows>0" },
        },
      ],
    }),
    "utf8",
  );

  snaps = {} as typeof snaps;
  for (const [kind, sql] of Object.entries({
    good: "CREATE TABLE records(id INTEGER, value INTEGER); INSERT INTO records VALUES(1, 10);",
    bad: "CREATE TABLE records(id INTEGER, value INTEGER); INSERT INTO records VALUES(1, -5);",
    empty: "CREATE TABLE records(id INTEGER, value INTEGER);",
    schema: "CREATE TABLE unrelated(id INTEGER);",
  })) {
    const dir = join(workRoot, kind);
    mkdirSync(dir, { recursive: true });
    const f = join(dir, `${kind}.sqlite`);
    const sdb = new DatabaseSync(f);
    try { sdb.exec(sql); } finally { sdb.close(); }
    snaps[kind as keyof typeof snaps] = f;
  }
});

afterAll(async () => {
  await ormFixture.closeOrm();
  db.close();
  if (workRoot && existsSync(workRoot)) {
    rmSync(workRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe("Tree Contract 1.3 — pure validation & operator semantics (#518 S6)", () => {
  const existsAll = () => true;

  it("enforces version gate: 1.2 rejects 1.3 features; 1.3 accepts all five and rejects malformed inputs", () => {
    // Unsupported tree_contract_version
    expect(validateTreeSpec({ tree_spec_version: 1, tree_contract_version: "1.9", root: "a", nodes: [{ id: "a", kind: "leaf", spec_id: "s" }] }, "m", "t", existsAll).error)
      .toMatch(/unsupported tree_contract_version/);

    // 1.2 rejects count_fail(k), seq, first_decisive, severity, strategies
    for (const op of ["count_fail(1)", "seq", "first_decisive"]) {
      const r = validateTreeSpec(
        {
          tree_spec_version: 1,
          root: "root",
          nodes: [
            { id: "root", kind: "group", aggregate: op, children: ["a", "b"] },
            { id: "a", kind: "leaf", spec_id: "s" },
            { id: "b", kind: "leaf", spec_id: "s" },
          ],
        },
        "m",
        "t",
        existsAll,
      );
      expect(r.error, op).toMatch(/unknown aggregate/);
      expect(r.error, op).toContain('tree_contract_version: "1.3"');
    }

    expect(validateTreeSpec(
      { tree_spec_version: 1, root: "a", nodes: [{ id: "a", kind: "leaf", spec_id: "s", severity: "warn" }] },
      "m",
      "t",
      existsAll,
    ).error).toMatch(/severity requires tree_contract_version "1\.3"/);

    // 1.3 count_fail(k) bounds: 0 <= k < children.length
    expect(validateTreeSpec(
      {
        tree_spec_version: 1,
        tree_contract_version: "1.3",
        root: "root",
        nodes: [
          { id: "root", kind: "group", aggregate: "count_fail(2)", children: ["a", "b"] },
          { id: "a", kind: "leaf", spec_id: "s" },
          { id: "b", kind: "leaf", spec_id: "s" },
        ],
      },
      "m",
      "t",
      existsAll,
    ).error).toMatch(/count_fail\(k\) needs 0 <= k < 2/);

    expect(validateTreeSpec(
      {
        tree_spec_version: 1,
        tree_contract_version: "1.3",
        root: "root",
        nodes: [
          { id: "root", kind: "group", aggregate: "count_fail(1)", children: ["a", "b"] },
          { id: "a", kind: "leaf", spec_id: "s" },
          { id: "b", kind: "leaf", spec_id: "s" },
        ],
      },
      "m",
      "t",
      existsAll,
    ).spec?.tree_contract_version).toBe("1.3");

    // 1.3 first_decisive requires strategies[] matching children 1:1 with precondition, success_when, switch_on
    const baseFd = {
      tree_spec_version: 1,
      tree_contract_version: "1.3",
      root: "root",
      nodes: [
        { id: "root", kind: "group", aggregate: "first_decisive", children: ["a", "b"] },
        { id: "a", kind: "leaf", spec_id: "s" },
        { id: "b", kind: "leaf", spec_id: "s" },
      ],
    };
    expect(validateTreeSpec(baseFd, "m", "t", existsAll).error).toMatch(/first_decisive requires strategies/);

    // Wrong order
    const wrongOrder = structuredClone(baseFd) as any;
    wrongOrder.nodes[0].strategies = [strat("b"), strat("a")];
    expect(validateTreeSpec(wrongOrder, "m", "t", existsAll).error).toMatch(/strategies\[0\]\.node_id must match children\[0\]/);

    // Blank field
    const blankPre = structuredClone(baseFd) as any;
    blankPre.nodes[0].strategies = [strat("a", { precondition: "   " }), strat("b")];
    expect(validateTreeSpec(blankPre, "m", "t", existsAll).error).toMatch(/precondition must be a non-empty string/);

    // Strategies forbidden on non-first_decisive groups
    expect(validateTreeSpec(
      {
        tree_spec_version: 1,
        tree_contract_version: "1.3",
        root: "root",
        nodes: [
          { id: "root", kind: "group", aggregate: "seq", children: ["a"], strategies: [strat("a")] },
          { id: "a", kind: "leaf", spec_id: "s" },
        ],
      },
      "m",
      "t",
      existsAll,
    ).error).toMatch(/only allowed on first_decisive/);

    // Invalid severity value
    expect(validateTreeSpec(
      { tree_spec_version: 1, tree_contract_version: "1.3", root: "a", nodes: [{ id: "a", kind: "leaf", spec_id: "s", severity: "info" }] },
      "m",
      "t",
      existsAll,
    ).error).toMatch(/severity must be block\|warn/);

    // Canonical digest changes when severity or strategy metadata changes
    const fd1 = structuredClone(baseFd) as any;
    fd1.nodes[0].strategies = [strat("a"), strat("b")];
    const fd2 = structuredClone(fd1);
    fd2.nodes[0].strategies[0].switch_on = "INFRA_BLOCKED or timeout";
    const s1 = validateTreeSpec(fd1, "m", "t", existsAll).spec!;
    const s2 = validateTreeSpec(fd2, "m", "t", existsAll).spec!;
    expect(s1.tree_spec_id).not.toBe(s2.tree_spec_id);
  });

  it("item ① quorum(N) decidability: infra blockage is never counted as business FAIL in 1.3 (while 1.2 stays legacy)", () => {
    // Key regression fixed from #518: 1 PASS + 2 INFRA_BLOCKED under quorum(2)
    expect(aggregateTreeVerdict("quorum(2)", ["PASS", "INFRA_BLOCKED", "INFRA_BLOCKED"], "1.2")).toBe("FAIL");
    expect(aggregateTreeVerdict("quorum(2)", ["PASS", "INFRA_BLOCKED", "INFRA_BLOCKED"], "1.3")).toBe("INFRA_BLOCKED");

    const cases: Array<[string, string[], string]> = [
      ["quorum(2)", ["PASS", "PASS", "FAIL"], "PASS"],
      ["quorum(2)", ["PASS", "FAIL", "FAIL"], "FAIL"],
      ["quorum(2)", ["PASS", "PASS", "ERROR"], "INFRA_BLOCKED"],          // Q10-B cap-on-PASS
      ["quorum(2)", ["PASS", "PASS", "INFRA_BLOCKED"], "INFRA_BLOCKED"],  // Q10-B cap-on-PASS
      ["quorum(2)", ["PASS", "FAIL", "INFRA_BLOCKED"], "INFRA_BLOCKED"],  // max possible PASS = 2 >= 2 (undecidable!)
      ["quorum(2)", ["PASS", "FAIL", "ERROR"], "INFRA_BLOCKED"],          // max possible PASS = 2 >= 2 (undecidable!)
      ["quorum(2)", ["FAIL", "FAIL", "INFRA_BLOCKED"], "FAIL"],           // max possible PASS = 1 < 2 (proven FAIL!)
      ["quorum(3)", ["PASS", "FAIL", "INFRA_BLOCKED"], "FAIL"],           // max possible PASS = 2 < 3 (proven FAIL!)
      ["quorum(2)", ["PASS", "ERROR"], "INFRA_BLOCKED"],
      ["quorum(2)", ["INFRA_BLOCKED", "INFRA_BLOCKED"], "INFRA_BLOCKED"],
      ["quorum(2)", ["PASS", "PASS", "STALE"], "STALE"],
      ["quorum(2)", ["PASS", "PASS", "NEUTRALIZED"], "NEUTRALIZED"],
    ];
    for (const [op, vs, want] of cases) {
      expect(aggregateTreeVerdict(op, vs, "1.3"), `${op} ${vs.join("+")}`).toBe(want);
    }
  });

  it("item ② count_fail(k): tolerates at most k business FAILs without weakening infra/STALE/NEUTRALIZED", () => {
    const cases: Array<[string, string[], string]> = [
      ["count_fail(0)", ["PASS", "PASS"], "PASS"],
      ["count_fail(0)", ["PASS", "FAIL"], "FAIL"],
      ["count_fail(1)", ["PASS", "PASS", "PASS"], "PASS"],
      ["count_fail(1)", ["PASS", "PASS", "FAIL"], "PASS"],
      ["count_fail(1)", ["PASS", "FAIL", "FAIL"], "FAIL"],
      ["count_fail(1)", ["PASS", "FAIL", "INFRA_BLOCKED"], "INFRA_BLOCKED"],
      ["count_fail(1)", ["PASS", "PASS", "ERROR"], "INFRA_BLOCKED"],
      ["count_fail(1)", ["FAIL", "FAIL", "INFRA_BLOCKED"], "FAIL"],
      ["count_fail(1)", ["PASS", "PASS", "STALE"], "STALE"],
      ["count_fail(1)", ["PASS", "PASS", "NEUTRALIZED"], "NEUTRALIZED"],
    ];
    for (const [op, vs, want] of cases) {
      expect(aggregateTreeVerdict(op, vs, "1.3"), `${op} ${vs.join("+")}`).toBe(want);
    }
  });

  it("item ③ seq and item ④ first_decisive pure aggregation", () => {
    expect(aggregateTreeVerdict("seq", ["PASS", "PASS"], "1.3")).toBe("PASS");
    expect(aggregateTreeVerdict("seq", ["PASS", "FAIL", "PASS"], "1.3")).toBe("FAIL");
    expect(aggregateTreeVerdict("seq", ["PASS", "ERROR", "FAIL"], "1.3")).toBe("INFRA_BLOCKED");
    expect(aggregateTreeVerdict("seq", ["PASS", "STALE", "FAIL"], "1.3")).toBe("STALE");
    expect(aggregateTreeVerdict("seq", ["NEUTRALIZED", "PASS"], "1.3")).toBe("NEUTRALIZED");

    expect(aggregateTreeVerdict("first_decisive", ["PASS", "FAIL"], "1.3")).toBe("PASS");
    expect(aggregateTreeVerdict("first_decisive", ["FAIL", "PASS"], "1.3")).toBe("FAIL");
    expect(aggregateTreeVerdict("first_decisive", ["INFRA_BLOCKED", "PASS"], "1.3")).toBe("PASS");
    expect(aggregateTreeVerdict("first_decisive", ["ERROR", "FAIL"], "1.3")).toBe("FAIL");
    expect(aggregateTreeVerdict("first_decisive", ["INFRA_BLOCKED", "ERROR"], "1.3")).toBe("INFRA_BLOCKED");
    expect(aggregateTreeVerdict("first_decisive", ["STALE", "PASS"], "1.3")).toBe("STALE");
    expect(aggregateTreeVerdict("first_decisive", ["NEUTRALIZED", "PASS"], "1.3")).toBe("NEUTRALIZED");
  });

  it("item ⑤ computeBlockingProjection never mutates five-value verdicts", () => {
    const spec = {
      root: "root",
      nodes: [
        { id: "root", kind: "group" as const, aggregate: "all_pass", children: ["hard", "soft"], severity: "block" as const },
        { id: "hard", kind: "leaf" as const, spec_id: "s", severity: "block" as const },
        { id: "soft", kind: "group" as const, aggregate: "all_pass", children: ["leaf_soft"], severity: "warn" as const },
        { id: "leaf_soft", kind: "leaf" as const, spec_id: "s" },
      ],
    };
    const nodes = [
      { node_id: "hard", kind: "leaf", verdict: "PASS" },
      { node_id: "leaf_soft", kind: "leaf", verdict: "FAIL" },
      { node_id: "soft", kind: "group", verdict: "FAIL" },
      { node_id: "root", kind: "group", verdict: "FAIL" },
    ];
    const proj = computeBlockingProjection(spec, nodes);
    // Five-value verdict on root remains FAIL; only projection says non-blocking
    expect(nodes.find((n) => n.node_id === "root")?.verdict).toBe("FAIL");
    expect(proj).toEqual({
      blocked: false,
      root_severity: "block",
      blocking_nodes: [],
      warning_nodes: ["leaf_soft", "soft"],
    });
  });
});

describe("Tree Contract 1.3 — end-to-end CLI prepare / run / archive verify (#518 S6)", () => {
  it("quorum(2) on 1.3 turns [PASS, INFRA_BLOCKED, INFRA_BLOCKED] into INFRA_BLOCKED and [FAIL, FAIL, INFRA_BLOCKED] into FAIL", async () => {
    const prep = await prepareTree({
      tree_spec_version: 1,
      tree_contract_version: "1.3",
      contract_version: "1.3",
      root: "root",
      nodes: [
        { id: "root", kind: "group", aggregate: "quorum(2)", children: ["a", "b", "c"] },
        { id: "a", kind: "leaf", spec_id: "spec_t13_leaf" },
        { id: "b", kind: "leaf", spec_id: "spec_t13_leaf" },
        { id: "c", kind: "leaf", spec_id: "spec_t13_leaf" },
      ],
    });
    expect(prep.rc, prep.error).toBe(0);
    expect(prep.json.tree_contract_version).toBe("1.3");
    const tid = prep.json.tree_spec_id;

    // 1 PASS + 2 INFRA_BLOCKED (empty + schema) -> INFRA_BLOCKED (NOT business FAIL!)
    const rInfra = await runTreeCmd("tree", ["run", tid], {
      db: [`a=${snaps.good}`, `b=${snaps.empty}`, `c=${snaps.schema}`],
    });
    expect(rInfra.rc, rInfra.error).toBe(0);
    expect(rInfra.json.tree_contract_version).toBe("1.3");
    expect(rInfra.json.verdict).toBe("INFRA_BLOCKED");
    expect(rInfra.json.blocking_projection.blocked).toBe(true);
    for (const n of rInfra.json.nodes) {
      expect(verifyArchiveFile(n.archive_path).ok, n.node_id).toBe(true);
    }

    // 2 FAIL + 1 INFRA_BLOCKED -> proven FAIL
    const rFail = await runTreeCmd("tree", ["run", tid], {
      db: [`a=${snaps.bad}`, `b=${snaps.bad}`, `c=${snaps.empty}`],
    });
    expect(rFail.rc, rFail.error).toBe(0);
    expect(rFail.json.verdict).toBe("FAIL");
  });

  it("count_fail(1) tolerates 1 business FAIL (PASS, blocked=false) and rejects 2 FAILs (FAIL, blocked=true)", async () => {
    const prep = await prepareTree({
      tree_spec_version: 1,
      tree_contract_version: "1.3",
      root: "root",
      nodes: [
        { id: "root", kind: "group", aggregate: "count_fail(1)", children: ["a", "b", "c"] },
        { id: "a", kind: "leaf", spec_id: "spec_t13_leaf" },
        { id: "b", kind: "leaf", spec_id: "spec_t13_leaf" },
        { id: "c", kind: "leaf", spec_id: "spec_t13_leaf" },
      ],
    });
    expect(prep.rc, prep.error).toBe(0);
    const tid = prep.json.tree_spec_id;

    const rPass = await runTreeCmd("tree", ["run", tid], {
      db: [`a=${snaps.good}`, `b=${snaps.good}`, `c=${snaps.bad}`],
    });
    expect(rPass.rc, rPass.error).toBe(0);
    expect(rPass.json.verdict).toBe("PASS");
    expect(rPass.json.blocking_projection).toEqual({
      blocked: false,
      root_severity: "block",
      blocking_nodes: [],
      warning_nodes: [],
    });

    const rFail = await runTreeCmd("tree", ["run", tid], {
      db: [`a=${snaps.good}`, `b=${snaps.bad}`, `c=${snaps.bad}`],
    });
    expect(rFail.rc, rFail.error).toBe(0);
    expect(rFail.json.verdict).toBe("FAIL");
    expect(rFail.json.blocking_projection.blocked).toBe(true);
    expect(rFail.json.blocking_projection.blocking_nodes).toEqual(["b", "c", "root"]);
  });

  it("seq executes in declared order and short-circuits on first non-PASS without evaluating skipped subtrees", async () => {
    const prep = await prepareTree({
      tree_spec_version: 1,
      tree_contract_version: "1.3",
      root: "root",
      nodes: [
        { id: "root", kind: "group", aggregate: "seq", children: ["step1", "step2", "step3_group"] },
        { id: "step1", kind: "leaf", spec_id: "spec_t13_leaf" },
        { id: "step2", kind: "leaf", spec_id: "spec_t13_leaf" },
        { id: "step3_group", kind: "group", aggregate: "all_pass", children: ["step3_leaf"] },
        { id: "step3_leaf", kind: "leaf", spec_id: "spec_t13_leaf" },
      ],
    });
    expect(prep.rc, prep.error).toBe(0);
    const tid = prep.json.tree_spec_id;

    // All live leaves need a valid binding at precheck, even if seq later skips them.
    const refused = await runTreeCmd("tree", ["run", tid], {
      db: [`step1=${snaps.good}`, `step2=${snaps.bad}`],
    });
    expect(refused.rc, refused.error).toBe(2);
    expect(refused.error).toContain("no --db binding for leaf step3_leaf");
    const rStop = await runTreeCmd("tree", ["run", tid], {
      db: [`step1=${snaps.good}`, `step2=${snaps.bad}`, `step3_leaf=${snaps.good}`],
    });
    expect(rStop.rc, rStop.error).toBe(0);
    expect(rStop.json.verdict).toBe("FAIL");
    const byId = Object.fromEntries(rStop.json.nodes.map((n: any) => [n.node_id, n]));
    expect(byId.step1.verdict).toBe("PASS");
    expect(byId.step2.verdict).toBe("FAIL");
    expect(byId.step3_group).toMatchObject({ verdict: "SKIPPED", skipped: true });
    expect(byId.step3_leaf).toMatchObject({ verdict: "SKIPPED", skipped: true });
    expect(byId.step3_leaf.report_id).toBeUndefined();
    expect(verifyArchiveFile(byId.root.archive_path).ok).toBe(true);

    // Determinism (V7) & unique run id (Q11) on v1.3
    const rStop2 = await runTreeCmd("tree", ["run", tid], {
      db: [`step1=${snaps.good}`, `step2=${snaps.bad}`, `step3_leaf=${snaps.good}`],
    });
    expect(rStop2.rc, rStop2.error).toBe(0);
    expect(rStop2.json.tree_run_id).not.toBe(rStop.json.tree_run_id);
    expect(rStop2.json.verdict_digest).toBe(rStop.json.verdict_digest);
  });

  it("first_decisive switches on INFRA_BLOCKED, stops on first decisive PASS/FAIL, skips remaining, and audits strategy_trace", async () => {
    const prep = await prepareTree({
      tree_spec_version: 1,
      tree_contract_version: "1.3",
      root: "root",
      nodes: [
        {
          id: "root",
          kind: "group",
          aggregate: "first_decisive",
          children: ["primary", "fallback", "last_resort"],
          strategies: [
            strat("primary", { precondition: "primary table present" }),
            strat("fallback", { precondition: "primary infra-blocked; fallback ledger present" }),
            strat("last_resort", { precondition: "both earlier strategies blocked" }),
          ],
        },
        { id: "primary", kind: "leaf", spec_id: "spec_t13_leaf" },
        { id: "fallback", kind: "leaf", spec_id: "spec_t13_leaf" },
        { id: "last_resort", kind: "leaf", spec_id: "spec_t13_leaf" },
      ],
    });
    expect(prep.rc, prep.error).toBe(0);
    const tid = prep.json.tree_spec_id;

    // 1) primary=INFRA_BLOCKED (schema error) -> switches to fallback=PASS -> skips last_resort.
    const rFallbackPass = await runTreeCmd("tree", ["run", tid], {
      db: [`primary=${snaps.schema}`, `fallback=${snaps.good}`, `last_resort=${snaps.bad}`],
    });
    expect(rFallbackPass.rc, rFallbackPass.error).toBe(0);
    expect(rFallbackPass.json.verdict).toBe("PASS");
    expect(rFallbackPass.json.blocking_projection.blocked).toBe(false);
    const rootPass = rFallbackPass.json.nodes.find((n: any) => n.node_id === "root");
    expect(rootPass.selected_child).toBe("fallback");
    expect(rootPass.strategy_trace).toEqual([
      expect.objectContaining({ node_id: "primary", verdict: "INFRA_BLOCKED", action: "switched", precondition: "primary table present", switch_on: "INFRA_BLOCKED" }),
      expect.objectContaining({ node_id: "fallback", verdict: "PASS", action: "selected" }),
      expect.objectContaining({ node_id: "last_resort", verdict: "SKIPPED", action: "skipped" }),
    ]);
    const lastResort = rFallbackPass.json.nodes.find((n: any) => n.node_id === "last_resort");
    expect(lastResort).toMatchObject({ verdict: "SKIPPED", skipped: true });
    expect(lastResort.report_id).toBeUndefined();
    // Group archive verifies cleanly and ordinary overall matches selected PASS
    expect(verifyArchiveFile(rootPass.archive_path).ok).toBe(true);
    const groupRep = JSON.parse(readFileSync(join(home, "verify", "reports", `${rootPass.report_id}.json`), "utf8"));
    expect(groupRep.overall).toBe("PASS");
    expect(groupRep.vu.find((v: any) => v.id === "primary").role).toBe("source");
    expect(groupRep.vu.find((v: any) => v.id === "fallback").role).toBe("assert");

    // 2) primary=FAIL -> decisive! Must NOT switch to fallback (even though fallback would PASS)
    const rPrimaryFail = await runTreeCmd("tree", ["run", tid], {
      db: [`primary=${snaps.bad}`, `fallback=${snaps.good}`, `last_resort=${snaps.good}`],
    });
    expect(rPrimaryFail.rc, rPrimaryFail.error).toBe(0);
    expect(rPrimaryFail.json.verdict).toBe("FAIL");
    const rootFail = rPrimaryFail.json.nodes.find((n: any) => n.node_id === "root");
    expect(rootFail.selected_child).toBe("primary");
    expect(rPrimaryFail.json.nodes.find((n: any) => n.node_id === "fallback")).toMatchObject({ verdict: "SKIPPED", skipped: true });
    expect(verifyArchiveFile(rootFail.archive_path).ok).toBe(true);

    // 3) All INFRA_BLOCKED -> exhausted -> INFRA_BLOCKED, selected_child: null
    const rAllBlocked = await runTreeCmd("tree", ["run", tid], {
      db: [`primary=${snaps.schema}`, `fallback=${snaps.empty}`, `last_resort=${snaps.schema}`],
    });
    expect(rAllBlocked.rc, rAllBlocked.error).toBe(0);
    expect(rAllBlocked.json.verdict).toBe("INFRA_BLOCKED");
    const rootEx = rAllBlocked.json.nodes.find((n: any) => n.node_id === "root");
    expect(rootEx.selected_child).toBeNull();
    expect(rootEx.strategy_trace.map((x: any) => x.action)).toEqual(["switched", "switched", "exhausted"]);
    expect(verifyArchiveFile(rootEx.archive_path).ok).toBe(true);
  });

  it("severity block|warn projects blocking_projection without changing five-value verdicts", async () => {
    const prep = await prepareTree({
      tree_spec_version: 1,
      tree_contract_version: "1.3",
      root: "root",
      nodes: [
        { id: "root", kind: "group", aggregate: "all_pass", children: ["hard", "soft"], severity: "block" },
        { id: "hard", kind: "group", aggregate: "all_pass", children: ["leaf_hard"], severity: "block" },
        { id: "soft", kind: "group", aggregate: "all_pass", children: ["leaf_soft"], severity: "warn" },
        { id: "leaf_hard", kind: "leaf", spec_id: "spec_t13_leaf" },
        { id: "leaf_soft", kind: "leaf", spec_id: "spec_t13_leaf" },
      ],
    });
    expect(prep.rc, prep.error).toBe(0);
    const tid = prep.json.tree_spec_id;

    // Only warn subtree fails: root verdict stays FAIL (five-value unchanged!), blocking_projection.blocked is false
    const rWarnOnly = await runTreeCmd("tree", ["run", tid], {
      db: [`leaf_hard=${snaps.good}`, `leaf_soft=${snaps.bad}`],
    });
    expect(rWarnOnly.rc, rWarnOnly.error).toBe(0);
    expect(rWarnOnly.json.verdict).toBe("FAIL");
    expect(rWarnOnly.json.blocking_projection).toEqual({
      blocked: false,
      root_severity: "block",
      blocking_nodes: [],
      warning_nodes: ["leaf_soft", "soft"],
    });

    // Hard subtree also fails: root verdict FAIL and blocking_projection.blocked is true
    const rBoth = await runTreeCmd("tree", ["run", tid], {
      db: [`leaf_hard=${snaps.bad}`, `leaf_soft=${snaps.bad}`],
    });
    expect(rBoth.rc, rBoth.error).toBe(0);
    expect(rBoth.json.verdict).toBe("FAIL");
    expect(rBoth.json.blocking_projection).toEqual({
      blocked: true,
      root_severity: "block",
      blocking_nodes: ["hard", "leaf_hard", "root"],
      warning_nodes: ["leaf_soft", "soft"],
    });
  });
});
