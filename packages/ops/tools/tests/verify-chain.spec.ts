/**
 * #518 S7 (`verify chain`) — covers all four #94 item 4 design points + D11 §4.5 graph compatibility +
 * immutable command_receipts (ADR D2A A) + frozen-artifact consistency + atomic FAIL writeback/degradation +
 * graduation execution loop + pack tree SHA pinning + `tree run --instance` + MCP `verify/chain`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { DB } from "../../../core/database/src/db";
import { Store } from "../../../research/pipeline/src/reads";
import { verifierInstanceCreateWithQuota, verifierInstanceTransition } from "../../../research/pipeline/src/verifier-lifecycle-apply";
import { buildTools } from "../src/mcp";
import { run as runVerifyCmd } from "../src/verify-cmds";
import {
  ChainReceiptConflictError,
  isConstructionStepCmd,
  parseWorkflowDocument,
  parseWorkflowPlan,
  recordRunAndMaybeDegrade,
  resolveWorkflowPath,
  STEP_BOUNDARY,
  stepRequestKey,
  WORKFLOW_FORMAT,
  workspaceReceiptScope,
  writeStepReceipt,
} from "../src/verify-chain";
import { lintPackPath } from "../src/verify-pack";
import { createWorkspaceOrmFixture } from "../../../../tests/support/workspace-orm";

const REPO = resolve(__dirname, "../../../..");
const ormFixture = createWorkspaceOrmFixture();
const ormFixtureB = createWorkspaceOrmFixture();

let workRoot = "";
let homeA = "";
let homeB = "";
let dbA!: DB;
let storeA!: Store;
let dbB!: DB;
let storeB!: Store;
let goodSnap = "";
let badSnap = "";
let materialFile = "";
let candidatesFile = "";
let reviewsFile = "";

const AS_OF = "2026-12-18T00:00:00.000Z";

function makeCap() {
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

async function execVerify(
  home: string,
  db: DB,
  store: Store,
  orm: ReturnType<typeof createWorkspaceOrmFixture>,
  action: string,
  rest: string[],
  flags: Record<string, any> = {},
  extraEnv: Record<string, any> = {},
) {
  const cap = makeCap();
  const env = { orm, home, db, store, ctx: cap.ctx, version: "0.132.0-chain", ...extraEnv } as any;
  const rc = await runVerifyCmd(env, action, rest, { flags });
  return { rc, json: cap.payloads[0], error: cap.errors.join("\n") };
}

beforeAll(() => {
  mkdirSync(join(REPO, "tmp"), { recursive: true });
  workRoot = mkdtempSync(join(REPO, "tmp", "verify-chain-"));
  homeA = join(workRoot, "home-a");
  homeB = join(workRoot, "home-b");
  mkdirSync(homeA, { recursive: true });
  mkdirSync(homeB, { recursive: true });
  dbA = new DB(join(workRoot, "a.db"));
  storeA = new Store(dbA);
  dbB = new DB(join(workRoot, "b.db"));
  storeB = new Store(dbB);

  // Fixture SQLite snapshots: good (amount >= 0) vs bad (amount < 0)
  goodSnap = join(workRoot, "good.sqlite");
  badSnap = join(workRoot, "bad.sqlite");
  for (const [file, val] of [[goodSnap, 100], [badSnap, -50]] as const) {
    const sdb = new DatabaseSync(file);
    try {
      sdb.exec(`CREATE TABLE bills(id TEXT PRIMARY KEY, amount INTEGER); INSERT INTO bills VALUES ('b1', ${val});`);
    } finally { sdb.close(); }
  }

  // Material + candidates + reviews for real submit → prepare → run chain
  const clause = "R1 bill amount must be nonnegative.";
  const anchor = { quote: clause, locator: "material.txt#R1" };
  materialFile = join(workRoot, "material.txt");
  candidatesFile = join(workRoot, "candidates.json");
  reviewsFile = join(workRoot, "reviews.json");
  writeFileSync(materialFile, `${clause}\n`, "utf8");
  writeFileSync(
    candidatesFile,
    JSON.stringify([
      {
        source_clause: clause,
        anchor,
        checker: {
          type: "sql",
          fail_when: "rows==0",
          predicate: {
            from: "bills",
            select: ["id"],
            where: { op: "and", conditions: [{ col: "amount", op: ">=", value: 0 }] },
          },
        },
      },
    ]),
    "utf8",
  );
  writeFileSync(
    reviewsFile,
    JSON.stringify([
      {
        source_clause: clause,
        findings: [
          { question: "faithful", verdict: "ok", reason: "exact", anchor },
          { question: "decidable", verdict: "ok", reason: "mechanical", anchor },
          { question: "not-vacuous", verdict: "ok", reason: "empty fails", anchor },
        ],
      },
    ]),
    "utf8",
  );
});

afterAll(async () => {
  await ormFixture.closeOrm();
  await ormFixtureB.closeOrm();
  dbA.close();
  dbB.close();
  if (workRoot && existsSync(workRoot)) {
    rmSync(workRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe("verify chain — D11 format, immutable receipts, frozen-artifact resume, PG bridge, atomic fail degradation (#518 S7)", () => {
  it("resolves D11 path, accepts both linear steps[] and verbatim §4.5 nodes/sources/links graph, excludes ui from chain_id (D12), and rejects bad plans", () => {
    const cwd = join(workRoot, "d11-proj");
    const wfDir = join(cwd, ".ygl-trees", "workflows");
    mkdirSync(wfDir, { recursive: true });
    expect(resolveWorkflowPath("nightly", cwd)).toBe(join(wfDir, "nightly.json"));

    const planBase = {
      format: WORKFLOW_FORMAT,
      name: "nightly",
      mode: "patrol",
      steps: [
        { id: "s1", cmd: "submit", args: { title: "t", text: materialFile } },
        { id: "s2", cmd: "run", args: { spec: "@s1.material_id", db: goodSnap } },
      ],
      ui: { s1: { x: 10, y: 20 } },
    };
    writeFileSync(join(wfDir, "nightly.json"), JSON.stringify(planBase), "utf8");
    const p1 = parseWorkflowPlan("nightly", cwd);
    expect(p1.error).toBeUndefined();
    expect(p1.parsed?.plan.plan_kind).toBe("steps");

    // Changing only `ui` must NOT change chain_id (D12)
    writeFileSync(join(wfDir, "nightly.json"), JSON.stringify({ ...planBase, ui: { s1: { x: 999, y: 888 } } }), "utf8");
    const p2 = parseWorkflowPlan("nightly", cwd);
    expect(p2.parsed?.chainId).toBe(p1.parsed?.chainId);

    // Verbatim §4.5 ygl-workflow/1 JSON example extracted from docs/reviews/verifier-pack-plan.md
    const docMd = readFileSync(join(REPO, "docs", "reviews", "verifier-pack-plan.md"), "utf8");
    const match = docMd.match(/```json\r?\n(\{\r?\n\s*"format":\s*"ygl-workflow\/1"[\s\S]*?)\r?\n```/);
    expect(match, "§4.5 ygl-workflow/1 JSON block must exist in verifier-pack-plan.md").toBeTruthy();
    const specDoc = JSON.parse(match![1]);
    const g1 = parseWorkflowDocument(specDoc, join(wfDir, "pr-gate.json"));
    expect(g1.error, g1.error).toBeUndefined();
    expect(g1.parsed?.plan.plan_kind).toBe("graph");
    expect(g1.parsed?.plan.steps.map((s) => s.id)).toEqual(["rel", "root"]);
    expect(g1.parsed?.plan.steps[0]).toMatchObject({
      id: "rel",
      cmd: "run",
      args: { spec: "releases", pack: "ygl-v-release-audit", db: "work/snap/releases.sqlite" },
    });
    expect(g1.parsed?.plan.steps[1]).toMatchObject({
      id: "root",
      cmd: "run",
      args: { spec: "aggregate", pack: "ygl-v-core-aggregate", children: ["@rel.run_id"] },
    });
    // D12 on graph format: changing `ui` leaves chain_id identical
    const g2 = parseWorkflowDocument({ ...specDoc, ui: { rel: { x: 500, y: 500 } } }, join(wfDir, "pr-gate.json"));
    expect(g2.parsed?.chainId).toBe(g1.parsed?.chainId);

    // Reject mixing steps[] and nodes[]
    const mixed = parseWorkflowDocument({
      format: WORKFLOW_FORMAT,
      name: "mixed",
      steps: [{ id: "a", cmd: "run", args: {} }],
      nodes: [{ id: "b", spec: "s1" }],
    }, join(workRoot, "mixed.json"));
    expect(mixed.code).toBe(2);
    expect(mixed.error).toMatch(/cannot mix steps\[\] and nodes\[\]/);

    // Reject graph cycle
    const cyclic = parseWorkflowDocument({
      format: WORKFLOW_FORMAT,
      name: "cyclic",
      nodes: [{ id: "a", spec: "s1" }, { id: "b", spec: "s2" }],
      links: [
        { from: "a.report", to: "b.in.children" },
        { from: "b.report", to: "a.in.children" },
      ],
    }, join(workRoot, "cyclic.json"));
    expect(cyclic.code).toBe(2);
    expect(cyclic.error).toMatch(/cycle/);

    // Reject undeclared pack reference
    const badPack = parseWorkflowDocument({
      format: WORKFLOW_FORMAT,
      name: "bad-pack",
      packs: { "ygl-v-a": "1.0.0" },
      nodes: [{ id: "n1", pack: "ygl-v-missing", spec: "s1" }],
    }, join(workRoot, "bad-pack.json"));
    expect(badPack.code).toBe(2);
    expect(badPack.error).toMatch(/undeclared pack/);

    // Reject forward reference in linear steps
    const badRef = join(workRoot, "bad-ref.json");
    writeFileSync(badRef, JSON.stringify({
      format: WORKFLOW_FORMAT,
      name: "bad",
      steps: [
        { id: "s1", cmd: "run", args: { spec: "@s2.spec_id", db: goodSnap } },
        { id: "s2", cmd: "submit", args: { title: "t", text: materialFile } },
      ],
    }));
    expect(parseWorkflowPlan(badRef).error).toMatch(/unknown or later step/);

    // Reject unknown cmd
    const badCmd = join(workRoot, "bad-cmd.json");
    writeFileSync(badCmd, JSON.stringify({
      format: WORKFLOW_FORMAT,
      name: "bad",
      steps: [{ id: "s1", cmd: "shell-exec", args: {} }],
    }));
    expect(parseWorkflowPlan(badCmd).error).toMatch(/unknown cmd/);
  });

  it("writes immutable command_receipts (ADR D2A A), rejects key/intent conflict, preserves old receipts on input change, and fails closed without workspace_identity", async () => {
    const planFile = join(workRoot, "full-chain.json");
    writeFileSync(
      planFile,
      JSON.stringify({
        format: WORKFLOW_FORMAT,
        name: "full-chain",
        mode: "gate",
        steps: [
          { id: "sub", cmd: "submit", args: { title: "chain-spec", text: materialFile, no_meta: true } },
          {
            id: "prep",
            cmd: "prepare",
            args: {
              material: "@sub.material_id",
              candidates: candidatesFile,
              reviews: reviewsFile,
              db: goodSnap,
              as_of: AS_OF,
              no_meta: true,
              candidates_author: "seat-a",
              reviews_author: "seat-b",
            },
          },
          { id: "exec", cmd: "run", args: { spec: "@prep.spec_id", db: goodSnap, no_archive: true } },
        ],
      }),
      "utf8",
    );

    // 1) --draft previews without writing any receipt
    const draft = await execVerify(homeA, dbA, storeA, ormFixture, "chain", [planFile], { draft: true });
    expect(draft.rc, draft.error).toBe(0);
    expect(draft.json.draft).toBe(true);
    expect(draft.json.steps.map((s: any) => s.action)).toEqual(["would_run", "would_run", "would_run"]);

    // 2) --until prep runs sub + prep only, recording 2 permanent receipts in command_receipts
    const half = await execVerify(homeA, dbA, storeA, ormFixture, "chain", [planFile], { until: "prep" });
    expect(half.rc, JSON.stringify(half.json) + half.error).toBe(0);
    expect(half.json.steps).toHaveLength(2);
    expect(half.json.steps[1].output.spec_version).toBe(1);
    expect(half.json.steps[1].frozen_artifact).toMatchObject({ kind: "spec", version: 1 });

    const ds = await ormFixture.getOrm(dbA.path);
    const receiptsAfterHalf = await ds.query("SELECT receipt_id, backend, namespace, operation, request_key, intent_sha256, canonical_intent, result_json, committed_at FROM command_receipts WHERE namespace='verify.chain' ORDER BY operation");
    expect(receiptsAfterHalf).toHaveLength(2);
    expect(receiptsAfterHalf.every((r: any) => r.backend === "sqlite")).toBe(true);

    // 3) --resume reuses sub + prep from command_receipts and runs exec
    const resumed = await execVerify(homeA, dbA, storeA, ormFixture, "chain", [planFile], { resume: true });
    expect(resumed.rc, resumed.error).toBe(0);
    expect(resumed.json.verdict).toBe("PASS");
    expect(resumed.json.steps.map((s: any) => s.status)).toEqual(["resumed", "resumed", "executed"]);
    expect(resumed.json.steps[1].output.spec_version).toBe(1);

    // 4) Re-running WITHOUT --resume skips unchanged prepare (because frozen spec matches sha256 + version)
    const rerun = await execVerify(homeA, dbA, storeA, ormFixture, "chain", [planFile], {});
    expect(rerun.rc, rerun.error).toBe(0);
    expect(rerun.json.verdict).toBe("PASS");
    expect(rerun.json.steps[1].status).toBe("unchanged");
    expect(rerun.json.steps[1].output.spec_version).toBe(1);
    expect(rerun.json.steps[2].status).toBe("executed");

    // 5) Input change + --resume MUST NOT reuse stale receipt and MUST preserve old receipt verbatim (never DO UPDATE overwrite!)
    const snapVar = join(workRoot, "mutating.sqlite");
    const initSdb = new DatabaseSync(snapVar);
    initSdb.exec("CREATE TABLE bills(id TEXT PRIMARY KEY, amount INTEGER); INSERT INTO bills VALUES ('b1', 200);");
    initSdb.close();

    const realSpecId = readdirSync(join(homeA, "verify", "specs")).find((d) => d.startsWith("spec_"))!;
    const mutPlan = join(workRoot, "mut-input.json");
    writeFileSync(mutPlan, JSON.stringify({
      format: WORKFLOW_FORMAT,
      name: "mut-input",
      steps: [{ id: "check", cmd: "run", args: { spec: realSpecId, db: snapVar, no_archive: true } }],
    }));

    const firstMut = await execVerify(homeA, dbA, storeA, ormFixture, "chain", [mutPlan], { resume: true });
    expect(firstMut.rc, firstMut.error).toBe(0);
    expect(firstMut.json.verdict).toBe("PASS");
    const firstReceiptId = firstMut.json.steps[0].receipt_id;
    const firstRowBefore = (await ds.query("SELECT receipt_id, request_key, intent_sha256, canonical_intent, result_json, committed_at FROM command_receipts WHERE receipt_id=?", [firstReceiptId]))[0];
    expect(firstRowBefore).toBeTruthy();

    // Mutate snapshot input so verdict flips to FAIL -> --resume MUST re-execute and write a NEW receipt without modifying firstReceiptId!
    const flipSdb = new DatabaseSync(snapVar);
    flipSdb.exec("UPDATE bills SET amount = -10 WHERE id='b1';");
    flipSdb.close();

    const secondMut = await execVerify(homeA, dbA, storeA, ormFixture, "chain", [mutPlan], { resume: true });
    expect(secondMut.rc, secondMut.error).toBe(0);
    expect(secondMut.json.steps[0].status).toBe("executed");
    expect(secondMut.json.verdict).toBe("FAIL");
    expect(secondMut.json.steps[0].receipt_id).not.toBe(firstReceiptId);

    const firstRowAfter = (await ds.query("SELECT receipt_id, request_key, intent_sha256, canonical_intent, result_json, committed_at FROM command_receipts WHERE receipt_id=?", [firstReceiptId]))[0];
    expect(firstRowAfter).toEqual(firstRowBefore);

    // 6) Direct writeStepReceipt conflict test: same request_key with different canonical_intent throws ChainReceiptConflictError and never overwrites
    const scope = await workspaceReceiptScope(ds);
    const conflictKey = stepRequestKey("chain_conflict_test", "s1", "a".repeat(64));
    const stepObj = { id: "s1", cmd: "run" as const, args: {} };
    const w1 = await writeStepReceipt(ds, scope, "chain_conflict_test", stepObj, conflictKey, '{"v":1}', "a".repeat(64), { rc: 0, v: 1 });
    expect(w1.duplicate).toBe(false);
    // Same canonical intent -> idempotent replay returning original receipt_id
    const wReplay = await writeStepReceipt(ds, scope, "chain_conflict_test", stepObj, conflictKey, '{"v":1}', "a".repeat(64), { rc: 0, v: 1 });
    expect(wReplay).toEqual({ receipt_id: w1.receipt_id, duplicate: true });
    // Different canonical intent on same request_key -> ChainReceiptConflictError (kills DO UPDATE mutant!)
    await expect(
      writeStepReceipt(ds, scope, "chain_conflict_test", stepObj, conflictKey, '{"v":2}', "b".repeat(64), { rc: 0, v: 2 }),
    ).rejects.toThrow(ChainReceiptConflictError);
    const storedConflictRow = (await ds.query("SELECT receipt_id, canonical_intent, intent_sha256 FROM command_receipts WHERE request_key=?", [conflictKey]))[0];
    expect(storedConflictRow).toEqual({ receipt_id: w1.receipt_id, canonical_intent: '{"v":1}', intent_sha256: "a".repeat(64) });

    // 7) Fail-closed workspaceReceiptScope when workspace_identity is missing
    const noIdOrm = createWorkspaceOrmFixture();
    const noIdDb = new DB(join(workRoot, "noid.db"));
    try {
      const noIdDs = await noIdOrm.getOrm(noIdDb.path);
      await noIdDs.query("DELETE FROM workspace_identity");
      await expect(workspaceReceiptScope(noIdDs)).rejects.toThrow(/workspace_identity/);
    } finally {
      await noIdOrm.closeOrm();
      noIdDb.close();
    }
  });

  it("invalidates cached prepare on frozen artifact tamper, version change, or deletion and keeps downstream run consistent", async () => {
    const isoHome = join(workRoot, "home-frozen");
    mkdirSync(isoHome, { recursive: true });
    const isoDb = new DB(join(workRoot, "frozen.db"));
    const isoStore = new Store(isoDb);
    const isoOrm = createWorkspaceOrmFixture();
    try {
      const planFile = join(workRoot, "frozen-chain.json");
      writeFileSync(planFile, JSON.stringify({
        format: WORKFLOW_FORMAT,
        name: "frozen-consistency",
        steps: [
          { id: "sub", cmd: "submit", args: { title: "frozen-spec", text: materialFile, no_meta: true } },
          {
            id: "prep",
            cmd: "prepare",
            args: {
              material: "@sub.material_id",
              candidates: candidatesFile,
              reviews: reviewsFile,
              db: goodSnap,
              as_of: AS_OF,
              no_meta: true,
              candidates_author: "seat-a",
              reviews_author: "seat-b",
            },
          },
          { id: "exec", cmd: "run", args: { spec: "@prep.spec_id", db: goodSnap, no_archive: true } },
        ],
      }));

      const run1 = await execVerify(isoHome, isoDb, isoStore, isoOrm, "chain", [planFile]);
      expect(run1.rc, run1.error).toBe(0);
      const specId = run1.json.steps[1].output.spec_id as string;
      const specPath = join(isoHome, "verify", "specs", specId, "spec.json");
      const prepReceipt1 = run1.json.steps[1].receipt_id;
      const execReceipt1 = run1.json.steps[2].receipt_id;
      expect(run1.json.steps[1].output.spec_version).toBe(1);

      // (a) Tamper spec.json content + version -> --resume MUST detect drift, re-run prepare (bumping to v2), AND re-run downstream exec!
      const rawSpec = JSON.parse(readFileSync(specPath, "utf8"));
      writeFileSync(specPath, JSON.stringify({ ...rawSpec, spec_version: 99, title: "tampered" }), "utf8");

      const runAfterTamper = await execVerify(isoHome, isoDb, isoStore, isoOrm, "chain", [planFile], { resume: true });
      expect(runAfterTamper.rc, runAfterTamper.error).toBe(0);
      expect(runAfterTamper.json.steps[0].status).toBe("resumed");
      expect(runAfterTamper.json.steps[1].status).toBe("executed");
      expect(runAfterTamper.json.steps[1].receipt_id).not.toBe(prepReceipt1);
      expect(runAfterTamper.json.steps[2].status).toBe("executed");
      expect(runAfterTamper.json.steps[2].receipt_id).not.toBe(execReceipt1);

      // Subsequent --resume now cleanly reuses the recovered frozen artifact!
      const runAfterRecover = await execVerify(isoHome, isoDb, isoStore, isoOrm, "chain", [planFile], { resume: true });
      expect(runAfterRecover.rc, runAfterRecover.error).toBe(0);
      expect(runAfterRecover.json.steps.map((s: any) => s.status)).toEqual(["resumed", "resumed", "resumed"]);

      // (b) Delete spec.json -> --resume detects missing frozen file and re-executes prepare + keeps downstream consistent
      unlinkSync(specPath);
      expect(existsSync(specPath)).toBe(false);
      const runAfterDelete = await execVerify(isoHome, isoDb, isoStore, isoOrm, "chain", [planFile], { resume: true });
      expect(runAfterDelete.rc, runAfterDelete.error).toBe(0);
      expect(runAfterDelete.json.steps[1].status).toBe("executed");
      expect(existsSync(specPath)).toBe(true);
      expect(runAfterDelete.json.verdict).toBe("PASS");

      // (c) Execute verbatim D11 §4.5 multi-node graph (`rel -> root` with `in.children` group aggregation) end-to-end
      const docMd = readFileSync(join(REPO, "docs", "reviews", "verifier-pack-plan.md"), "utf8");
      const docMatch = docMd.match(/```json\r?\n(\{\r?\n\s*"format":\s*"ygl-workflow\/1"[\s\S]*?)\r?\n```/);
      expect(docMatch).toBeTruthy();
      const graphSnap = join(workRoot, "section45-graph.sqlite");
      const gSdb = new DatabaseSync(graphSnap);
      gSdb.exec("CREATE TABLE bills(id TEXT PRIMARY KEY, amount INTEGER); INSERT INTO bills VALUES ('b1', 100);");
      gSdb.close();

      const verbatimGraph = JSON.parse(docMatch![1]);
      verbatimGraph.nodes[0].spec = specId;
      verbatimGraph.nodes[0].args = { no_archive: true };
      verbatimGraph.sources[0].path = graphSnap;
      const graphPlan = join(workRoot, "exec-section45-graph.json");
      writeFileSync(graphPlan, JSON.stringify(verbatimGraph, null, 2), "utf8");

      const gRun = await execVerify(isoHome, isoDb, isoStore, isoOrm, "chain", [graphPlan]);
      expect(gRun.rc, gRun.error).toBe(0);
      expect(gRun.json.plan_kind).toBe("graph");
      expect(gRun.json.verdict).toBe("PASS");
      expect(gRun.json.steps.map((s: any) => s.id)).toEqual(["rel", "root"]);
      expect(gRun.json.steps[0].output.overall).toBe("PASS");
      expect(gRun.json.steps[1].output).toMatchObject({
        node_id: "root",
        spec_id: "aggregate",
        pack: "ygl-v-core-aggregate",
        aggregate: "all_pass",
        overall: "PASS",
        verdict: "PASS",
      });
      expect(gRun.json.steps[1].output.children).toHaveLength(1);
      expect(gRun.json.steps[1].output.children[0]).toMatchObject({
        node_id: "rel",
        run_id: gRun.json.steps[0].output.run_id,
        spec_id: specId,
        verdict: "PASS",
      });

      // --resume reuses BOTH rel and root receipts
      const gResume = await execVerify(isoHome, isoDb, isoStore, isoOrm, "chain", [graphPlan], { resume: true });
      expect(gResume.rc, gResume.error).toBe(0);
      expect(gResume.json.verdict).toBe("PASS");
      expect(gResume.json.steps.map((s: any) => s.status)).toEqual(["resumed", "resumed"]);

      // Mutate snapshot -> rel flips to FAIL, root invalidates its cached PASS receipt and aggregates to FAIL
      const gSdbBad = new DatabaseSync(graphSnap);
      gSdbBad.exec("UPDATE bills SET amount = -5 WHERE id='b1';");
      gSdbBad.close();
      const gFail = await execVerify(isoHome, isoDb, isoStore, isoOrm, "chain", [graphPlan], { resume: true });
      expect(gFail.rc, gFail.error).toBe(0);
      expect(gFail.json.verdict).toBe("FAIL");
      expect(gFail.json.steps.map((s: any) => s.status)).toEqual(["executed", "executed"]);
      expect(gFail.json.steps[1].output.overall).toBe("FAIL");
      expect(gFail.json.steps[1].output.children[0].verdict).toBe("FAIL");

      // Multi-child fan-in: leafA (PASS) + leafB (FAIL) -> all_pass=FAIL, any_pass=PASS, bad op=rc2
      const fanIn = (op: string) => ({
        format: WORKFLOW_FORMAT,
        name: `fanin-${op}`,
        mode: "gate",
        nodes: [
          { id: "a", spec: specId, args: { no_archive: true } },
          { id: "b", spec: specId, args: { no_archive: true } },
          { id: "root", spec: "aggregate", args: { aggregate: op } },
        ],
        sources: [
          { id: "good", kind: "snapshot", path: goodSnap },
          { id: "bad", kind: "snapshot", path: badSnap },
        ],
        links: [
          { from: "good", to: "a.in.bills" },
          { from: "bad", to: "b.in.bills" },
          { from: "a.report", to: "root.in.children" },
          { from: "b.report", to: "root.in.children" },
        ],
      });
      const fanAllPath = join(workRoot, "fanin-all.json");
      writeFileSync(fanAllPath, JSON.stringify(fanIn("all_pass")));
      const fanAll = await execVerify(isoHome, isoDb, isoStore, isoOrm, "chain", [fanAllPath]);
      expect(fanAll.rc, fanAll.error).toBe(0);
      expect(fanAll.json.verdict).toBe("FAIL");
      expect(fanAll.json.steps[2].output.children.map((c: any) => `${c.node_id}:${c.verdict}`)).toEqual(["a:PASS", "b:FAIL"]);

      const fanAnyPath = join(workRoot, "fanin-quorum1.json");
      writeFileSync(fanAnyPath, JSON.stringify(fanIn("quorum(1)")));
      const fanAny = await execVerify(isoHome, isoDb, isoStore, isoOrm, "chain", [fanAnyPath]);
      expect(fanAny.rc, fanAny.error).toBe(0);
      expect(fanAny.json.verdict).toBe("PASS");

      const fanBadOpPath = join(workRoot, "fanin-badop.json");
      writeFileSync(fanBadOpPath, JSON.stringify(fanIn("unknown_op")));
      const fanBadOp = await execVerify(isoHome, isoDb, isoStore, isoOrm, "chain", [fanBadOpPath]);
      expect(fanBadOp.rc).toBe(2);

      // (d) Built bundle CLI smoke on verbatim §4.5 graph (`rel -> root`, no args override on rel/root)
      const binPath = join(REPO, "dist", "bundle", "bin.cjs");
      if (existsSync(binPath)) {
        const cliGraph = JSON.parse(docMatch![1]);
        cliGraph.nodes[0].spec = specId;
        cliGraph.sources[0].path = goodSnap;
        const cliGraphPath = join(workRoot, "cli-section45-graph.json");
        writeFileSync(cliGraphPath, JSON.stringify(cliGraph, null, 2), "utf8");
        const cliHome = join(workRoot, "home-bundle-graph");
        mkdirSync(cliHome, { recursive: true });
        const initRes = spawnSync(process.execPath, [binPath, "db", "init", "--json"], {
          cwd: REPO,
          encoding: "utf8",
          env: { ...process.env, YGL_HOME: cliHome, YGL_DB_URL: "", YGL_PG_URL: "", YGL_NO_UPDATE_CHECK: "1", YGL_EVAL_OFFLINE: "1" },
        });
        expect(initRes.status, initRes.stderr).toBe(0);
        // Carry spec into cliHome via export/import so cliHome is fully isolated
        const portableForCli = join(workRoot, "cli-graph-spec.yglverify.json");
        const expCli = await execVerify(isoHome, isoDb, isoStore, isoOrm, "export", [specId], { portable: true, out: portableForCli });
        expect(expCli.rc, expCli.error).toBe(0);
        const impCli = spawnSync(process.execPath, [binPath, "verify", "import", portableForCli, "--json"], {
          cwd: REPO,
          encoding: "utf8",
          env: { ...process.env, YGL_HOME: cliHome, YGL_DB_URL: "", YGL_PG_URL: "", YGL_NO_UPDATE_CHECK: "1", YGL_EVAL_OFFLINE: "1" },
        });
        expect(impCli.status, impCli.stderr).toBe(0);

        const cliRun = spawnSync(process.execPath, [binPath, "verify", "chain", cliGraphPath, "--json"], {
          cwd: REPO,
          encoding: "utf8",
          env: { ...process.env, YGL_HOME: cliHome, YGL_DB_URL: "", YGL_PG_URL: "", YGL_NO_UPDATE_CHECK: "1", YGL_EVAL_OFFLINE: "1" },
        });
        expect(cliRun.status, cliRun.stdout + cliRun.stderr).toBe(0);
        const cliOut = JSON.parse(cliRun.stdout);
        expect(cliOut.ok).toBe(true);
        expect(cliOut.plan_kind).toBe("graph");
        expect(cliOut.verdict).toBe("PASS");
        expect(cliOut.steps.map((s: any) => s.id)).toEqual(["rel", "root"]);
        expect(cliOut.steps[1].output.overall).toBe("PASS");
      }
    } finally {
      await isoOrm.closeOrm();
      isoDb.close();
    }
  });

  it("uniformly refuses all construction steps (submit/prepare/tree-prepare) in PG mode and transfers frozen specs via export-portable / import-portable (#94 item 4③)", async () => {
    expect(isConstructionStepCmd("submit")).toBe(true);
    expect(isConstructionStepCmd("prepare")).toBe(true);
    expect(isConstructionStepCmd("tree-prepare")).toBe(true);
    expect(isConstructionStepCmd("import-portable")).toBe(false);
    expect(isConstructionStepCmd("run")).toBe(false);
    expect(STEP_BOUNDARY["export-portable"]).toBe("bridge");
    expect(STEP_BOUNDARY["tree-run"]).toBe("execution");

    for (const [cmd, args] of [
      ["submit", { title: "x", text: materialFile }],
      ["prepare", { material: "mat_1", candidates: candidatesFile, reviews: reviewsFile, db: goodSnap, as_of: AS_OF }],
      ["tree-prepare", { material: "mat_1" }],
    ] as const) {
      const pgBlocked = join(workRoot, `pg-block-${cmd}.json`);
      writeFileSync(pgBlocked, JSON.stringify({
        format: WORKFLOW_FORMAT,
        name: `pg-bad-${cmd}`,
        steps: [{ id: "c1", cmd, args }],
      }));
      const refused = await execVerify(homeA, dbA, storeA, ormFixture, "chain", [pgBlocked], {}, { pgUrl: "postgres://user:pass@127.0.0.1:5432/ygl" });
      expect(refused.rc, `${cmd} must be refused on PG`).toBe(2);
      expect(refused.error).toMatch(/PG mode does not permit construction step/);
    }

    const specsA = join(homeA, "verify", "specs");
    const realSpecId = readdirSync(specsA).find((d) => d.startsWith("spec_"))!;
    expect(realSpecId).toBeTruthy();

    const portableOut = join(workRoot, "carried.yglverify.json");
    const exportPlan = join(workRoot, "export-plan.json");
    writeFileSync(exportPlan, JSON.stringify({
      format: WORKFLOW_FORMAT,
      name: "export-side",
      steps: [{ id: "exp", cmd: "export-portable", args: { spec: realSpecId, out: portableOut } }],
    }));
    const expRes = await execVerify(homeA, dbA, storeA, ormFixture, "chain", [exportPlan]);
    expect(expRes.rc, JSON.stringify(expRes.json) + expRes.error).toBe(0);
    expect(existsSync(portableOut)).toBe(true);

    const importPlan = join(workRoot, "import-and-run.json");
    writeFileSync(importPlan, JSON.stringify({
      format: WORKFLOW_FORMAT,
      name: "import-side",
      steps: [
        { id: "imp", cmd: "import-portable", args: { file: portableOut } },
        { id: "run", cmd: "run", args: { spec: "@imp.spec_id", db: goodSnap, no_archive: true } },
      ],
    }));
    const impRes = await execVerify(homeB, dbB, storeB, ormFixtureB, "chain", [importPlan]);
    expect(impRes.rc, impRes.error).toBe(0);
    expect(impRes.json.verdict).toBe("PASS");
    expect(impRes.json.steps[0].output.spec_id).toBe(realSpecId);
  });

  it("atomically writes FAIL review to verifier_runs and degrades graduated instance to stale, rolls back on partial failure, and rejects missing/conflicting instances (#94 item 4④)", async () => {
    const ds = await ormFixture.getOrm(dbA.path);
    const created = await verifierInstanceCreateWithQuota(ds, {
      id: "vi_gradchain0000000000000001",
      identity_sha256: "a".repeat(64),
      kind: "pack",
      pack: "ygl-v-core-aggregate",
      pack_version: "1.0.0",
      binding: JSON.stringify({ target: "git:org/repo", rev: "main", params: {} }),
      owner: "team-qa",
      schedule: "every:60m",
      state: "active",
    });
    const instId = String(created.row.id);
    await verifierInstanceTransition(ds, { id: instId, to: "graduated", reason: "passed 3 runs" });

    const realSpecId = readdirSync(join(homeA, "verify", "specs")).find((d) => d.startsWith("spec_"))!;

    const reviewPlan = join(workRoot, "grad-review.json");
    writeFileSync(reviewPlan, JSON.stringify({
      format: WORKFLOW_FORMAT,
      name: "grad-review",
      mode: "patrol",
      steps: [{ id: "check", cmd: "run", args: { spec: realSpecId, db: badSnap, no_archive: true } }],
      on_fail: { instance_id: instId, degrade_to: "stale", reason: "graduated review failed on bad snapshot" },
    }));

    const res = await execVerify(homeA, dbA, storeA, ormFixture, "chain", [reviewPlan]);
    expect(res.rc, res.error).toBe(0);
    expect(res.json.verdict).toBe("FAIL");
    expect(res.json.degraded_instances).toHaveLength(1);
    const recordedRunId = String(res.json.degraded_instances[0].run_id);
    expect(recordedRunId).toBe(String(res.json.steps[0].output.run_id));
    expect(res.json.degraded_instances[0]).toMatchObject({
      instance_id: instId,
      run_recorded: true,
      verdict: "fail",
      previous_state: "graduated",
      state: "stale",
      degraded: true,
    });

    // Query verifier_runs directly by exact run_id (kills run_id mutation!)
    const instRow = (await ds.query("SELECT state FROM verifier_instances WHERE id=?", [instId]))[0];
    expect(instRow.state).toBe("stale");
    const runById = await ds.query("SELECT id, instance_id, verdict, spec_id FROM verifier_runs WHERE id=?", [recordedRunId]);
    expect(runById).toEqual([{ id: recordedRunId, instance_id: instId, verdict: "fail", spec_id: realSpecId }]);

    // Error branch 1: unknown instance throws
    await expect(
      recordRunAndMaybeDegrade(ds, {
        instanceId: "vi_does_not_exist",
        runId: "run_missing_inst",
        specId: realSpecId,
        specVersion: 1,
        verdict: "FAIL",
        engineVersion: "0.132.0",
        degradeOnFail: { to: "stale", reason: "test" },
      }),
    ).rejects.toThrow(/verifier instance not found/);

    // Error branch 2: run already recorded under a different instance throws
    const otherInst = await verifierInstanceCreateWithQuota(ds, {
      id: "vi_otherinst0000000000000099",
      identity_sha256: "e".repeat(64),
      kind: "pack",
      pack: "ygl-v-core-aggregate",
      pack_version: "1.0.0",
      binding: JSON.stringify({ target: "git:org/other", rev: "main", params: {} }),
      owner: "team-qa",
      schedule: "every:60m",
      state: "draft",
    });
    await expect(
      recordRunAndMaybeDegrade(ds, {
        instanceId: String(otherInst.row.id),
        runId: recordedRunId,
        specId: realSpecId,
        specVersion: 1,
        verdict: "FAIL",
        engineVersion: "0.132.0",
      }),
    ).rejects.toThrow(/is already recorded under instance/);

    // Atomic single-transaction rollback & retry recovery:
    // `draft -> stale` is forbidden by VALID_STATE_TRANSITIONS; failing the transition MUST roll back the
    // verifier_runs INSERT so zero half-written row remains, and retrying after fixing state succeeds!
    const rollbackRunId = "run_atomic_rollback_001";
    await expect(
      recordRunAndMaybeDegrade(ds, {
        instanceId: String(otherInst.row.id),
        runId: rollbackRunId,
        specId: realSpecId,
        specVersion: 1,
        verdict: "FAIL",
        engineVersion: "0.132.0",
        degradeOnFail: { to: "stale", reason: "cannot degrade draft directly" },
      }),
    ).rejects.toThrow(/cannot transition verifier instance/);
    const afterRollback = await ds.query("SELECT id FROM verifier_runs WHERE id=?", [rollbackRunId]);
    expect(afterRollback).toHaveLength(0);

    // Promote draft -> active -> graduated and retry exact same runId -> atomic commit succeeds!
    await verifierInstanceTransition(ds, { id: String(otherInst.row.id), to: "active", reason: "activate" });
    await verifierInstanceTransition(ds, { id: String(otherInst.row.id), to: "graduated", reason: "graduate" });
    const recovered = await recordRunAndMaybeDegrade(ds, {
      instanceId: String(otherInst.row.id),
      runId: rollbackRunId,
      specId: realSpecId,
      specVersion: 1,
      verdict: "FAIL",
      engineVersion: "0.132.0",
      degradeOnFail: { to: "stale", reason: "retry after recovery" },
    });
    expect(recovered).toMatchObject({ run_id: rollbackRunId, run_recorded: true, previous_state: "graduated", state: "stale", degraded: true });
    expect(await ds.query("SELECT id FROM verifier_runs WHERE id=?", [rollbackRunId])).toHaveLength(1);
  });

  it("supports pack tree SHA pinning, tree run --instance, full graduate --schedule execution loop, and MCP verify/chain", async () => {
    // 1) Pack tree SHA pinning
    const packDir = join(workRoot, "tree-pack");
    mkdirSync(packDir, { recursive: true });
    const specBytes = JSON.stringify({ spec_id: "spec_p1", spec_version: 1 });
    writeFileSync(join(packDir, "spec.json"), specBytes);
    const specSha = createHash("sha256").update(specBytes).digest("hex");
    const treeBytes = JSON.stringify({ tree_spec_version: 1, tree_spec_id: "ts_pack01", tree_spec_sha256: "b".repeat(64) });
    writeFileSync(join(packDir, "tree.json"), treeBytes);
    const treeSha = createHash("sha256").update(treeBytes).digest("hex");
    const manifest = {
      contract: "ygl-verifier-pack/1",
      pack: "ygl-v-core-aggregate",
      version: "1.0.0",
      engine: "0.132.0",
      contract_version: "1.2",
      tags: { domain: ["ops"], business: ["qa"], mode: ["tree"] },
      specs: [{ name: "s1", spec_id: "spec_p1", spec_version: 1, sha256: specSha, file: "spec.json" }],
      trees: [{ name: "main-tree", tree_spec_id: "ts_pack01", sha256: treeSha, file: "tree.json" }],
    };
    writeFileSync(join(packDir, "pack.json"), JSON.stringify(manifest, null, 2));
    const lintOk = lintPackPath(packDir);
    expect(lintOk.ok, lintOk.problems.join("; ")).toBe(true);
    expect(lintOk.trees?.[0]).toMatchObject({ name: "main-tree", tree_spec_id: "ts_pack01", digest_checked: true });

    // Tamper tree file -> digest mismatch detected
    writeFileSync(join(packDir, "tree.json"), treeBytes + " ");
    const lintBad = lintPackPath(packDir);
    expect(lintBad.ok).toBe(false);
    expect(lintBad.problems.join(" ")).toMatch(/tree "main-tree" digest mismatch/);

    // 2) tree run --instance records run and degrades on FAIL
    const ds = await ormFixture.getOrm(dbA.path);
    const treeInst = await verifierInstanceCreateWithQuota(ds, {
      id: "vi_treeinst0000000000000002",
      identity_sha256: "c".repeat(64),
      kind: "pack",
      pack: "ygl-v-core-aggregate",
      pack_version: "1.0.0",
      binding: JSON.stringify({ target: "git:org/repo-tree", rev: "main", params: {} }),
      owner: "team-qa",
      schedule: "every:60m",
      state: "active",
    });
    const realSpecId = readdirSync(join(homeA, "verify", "specs")).find((d) => d.startsWith("spec_"))!;
    const treeDir = join(homeA, "verify", "trees");
    mkdirSync(treeDir, { recursive: true });
    writeFileSync(join(treeDir, "ts_inst_test.json"), JSON.stringify({
      tree_spec_version: 1,
      tree_spec_id: "ts_inst_test",
      tree_spec_sha256: "d".repeat(64),
      root: "root",
      nodes: [
        { id: "root", kind: "group", aggregate: "all_pass", children: ["leaf"] },
        { id: "leaf", kind: "leaf", spec_id: realSpecId },
      ],
      pinned: {},
    }));
    const treeRes = await execVerify(homeA, dbA, storeA, ormFixture, "tree", ["run", "ts_inst_test"], {
      db: badSnap,
      "no-archive": true,
      instance: treeInst.row.id,
    });
    expect(treeRes.rc, treeRes.error).toBe(0);
    expect(treeRes.json.verdict).toBe("FAIL");
    expect(treeRes.json.instance_run).toMatchObject({ instance_id: treeInst.row.id, run_recorded: true, state: "stale", degraded: true });

    // 3) Full graduation loop: graduate --instance --schedule creates job + workflow plan, then execute the generated workflow plan!
    const dsB = await ormFixtureB.getOrm(dbB.path);
    const gradInst = await verifierInstanceCreateWithQuota(dsB, {
      id: "vi_gradloop0000000000000003",
      identity_sha256: "f".repeat(64),
      kind: "pack",
      pack: "ygl-v-core-aggregate",
      pack_version: "1.0.0",
      binding: JSON.stringify({ target: "git:org/grad-loop", rev: "main", params: {} }),
      owner: "team-qa",
      schedule: "every:60m",
      state: "active",
    });
    await verifierInstanceTransition(dsB, { id: String(gradInst.row.id), to: "graduated", reason: "ready for patrol" });

    const gradSnap = join(workRoot, "grad-loop.sqlite");
    const gsdb = new DatabaseSync(gradSnap);
    gsdb.exec("CREATE TABLE bills(id TEXT PRIMARY KEY, amount INTEGER); INSERT INTO bills VALUES ('b1', 50);");
    gsdb.close();

    const gradRes = await execVerify(homeB, dbB, storeB, ormFixtureB, "graduate", [realSpecId], {
      "min-runs": "1",
      "min-span-days": "0",
      db: gradSnap,
      instance: gradInst.row.id,
      schedule: true,
      every: "60",
    });
    expect(gradRes.rc, gradRes.error).toBe(0);
    expect(gradRes.json.workflow_plan).toBeTruthy();
    expect(existsSync(gradRes.json.workflow_plan)).toBe(true);
    expect(gradRes.json.job_command).toContain("ygl-trees verify chain");
    const jobs = await dsB.query("SELECT id, command FROM jobs WHERE command LIKE '%verify chain%'");
    expect(jobs.length).toBeGreaterThanOrEqual(1);

    // Execute generated graduated workflow plan on good snapshot -> PASS, instance remains graduated
    const patrolPass = await execVerify(homeB, dbB, storeB, ormFixtureB, "chain", [gradRes.json.workflow_plan]);
    expect(patrolPass.rc, patrolPass.error).toBe(0);
    expect(patrolPass.json.verdict).toBe("PASS");
    expect((await dsB.query("SELECT state FROM verifier_instances WHERE id=?", [gradInst.row.id]))[0].state).toBe("graduated");

    // Now break the snapshot and re-run the generated graduated workflow plan -> FAIL + degrades graduated -> stale!
    const gsdbBad = new DatabaseSync(gradSnap);
    gsdbBad.exec("UPDATE bills SET amount = -99 WHERE id='b1';");
    gsdbBad.close();

    const patrolFail = await execVerify(homeB, dbB, storeB, ormFixtureB, "chain", [gradRes.json.workflow_plan]);
    expect(patrolFail.rc, patrolFail.error).toBe(0);
    expect(patrolFail.json.verdict).toBe("FAIL");
    expect(patrolFail.json.degraded_instances[0]).toMatchObject({
      instance_id: gradInst.row.id,
      previous_state: "graduated",
      state: "stale",
      degraded: true,
    });
    expect((await dsB.query("SELECT state FROM verifier_instances WHERE id=?", [gradInst.row.id]))[0].state).toBe("stale");

    // 4) MCP exposes verify/chain as a write route under `trees`
    const tools = buildTools({ YGL_HOME: homeA });
    const trees = tools.find((t) => t.name === "trees")!;
    const routes = (trees._meta!["ygl-trees/dispatch"] as any).routes as Array<any>;
    expect(routes).toContainEqual({ domain: "verify", action: "chain", access: "write", legacy_tool: "verify" });
    const detail: any = await trees.execute({ domain: "verify", action: "help", params: { action: "chain" } });
    expect(detail.params_schema.properties).toHaveProperty("resume");
    expect(detail.params_schema.properties).toHaveProperty("until");
    expect(detail.params_schema.properties).toHaveProperty("draft");
  });
});
