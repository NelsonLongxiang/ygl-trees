/**
 * #518 S5: Single verdict execution core (`verify-judge.ts`) shared by:
 * 1. CLI `verify run` (plain and `--instance` leased runs)
 * 2. CLI `verify tree run` (non-pinned leaves)
 * 3. HTTP `runViaHttp`
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { DB } from "../../../core/database/src/db";
import { Store } from "../../../research/pipeline/src/reads";
import type { MeasurementProducer, VerifySpec } from "../../../verify/core/src/contract";
import { payloadHash } from "../../../verify/core/src/engine";
import * as sqliteRunnerMod from "../../../verify/core/src/sqlite-runner";
import { putBlob, blobPath } from "../src/blob-store";
import { run as runVerifyCmd } from "../src/verify-cmds";
import { runViaHttp } from "../src/verify-jobs";
import {
  executeSpecJudgment,
  JudgeExecutionError,
  snapshotCopy,
  SnapshotFailure,
} from "../src/verify-judge";
import { createWorkspaceOrmFixture } from "../../../../tests/support/workspace-orm";

const REPO = resolve(__dirname, "../../../..");
const SRC_DIR = resolve(__dirname, "../src");

const ormFixture = createWorkspaceOrmFixture();
let rootTmp = "";
let scratchTmp = "";
let prevTemp: string | undefined;
let prevTmpdir: string | undefined;

function makeSpec(specId: string, opts: { sql?: string; contractVersion?: string; fileGlob?: string; commandArgv?: string[] } = {}): VerifySpec {
  const checker = opts.commandArgv
    ? { type: "command" as const, argv: opts.commandArgv, expect_exit: 0 }
    : opts.fileGlob
      ? { type: "file" as const, glob: opts.fileGlob, min_count: 1 }
      : { type: "exists" as const, sql: opts.sql ?? "SELECT 1 FROM items WHERE id = 1", expect: true };
  return {
    contract_version: (opts.contractVersion ?? "1.2") as VerifySpec["contract_version"],
    spec_id: specId,
    spec_version: 1,
    title: `Spec ${specId}`,
    domain: "general",
    created: "2026-12-18T00:00:00.000Z",
    runtime_min: "",
    verifier: { engine_version: "0.132.0", corpus_version: "1.4" },
    as_of: { kind: "snapshot", value: "2026-12-18T00:00:00.000Z" },
    attachments: [],
    sealed: { review: false },
    vu: [
      {
        id: "V1",
        role: "assert",
        title: "row exists",
        severity: "S3",
        source_clause: "R1 item 1 exists",
        expected_from: { quote: "R1 item 1 exists", locator: "material.txt#L1" },
        checker,
      },
    ],
  };
}

function makeSqliteDb(file: string, sql = "CREATE TABLE items(id INTEGER PRIMARY KEY); INSERT INTO items VALUES (1);"): void {
  const db = new DatabaseSync(file);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

function seedFrozenSpec(verifyRoot: string, spec: VerifySpec, withMaterial = true): void {
  const specDir = join(verifyRoot, "specs", spec.spec_id);
  mkdirSync(specDir, { recursive: true });
  writeFileSync(join(specDir, "spec.json"), JSON.stringify(spec, null, 2), "utf8");
  if (withMaterial) {
    const matId = `mat_${spec.spec_id}`;
    const matDir = join(verifyRoot, "materials", matId);
    mkdirSync(matDir, { recursive: true });
    writeFileSync(join(matDir, "material.txt"), "R1 item 1 exists\n", "utf8");
    writeFileSync(
      join(matDir, "material.json"),
      JSON.stringify({ material_id: matId, title: spec.title, created: "2026-12-18T00:00:00.000Z", text_sha256: "", text_path: "material.txt", files: [] }),
      "utf8",
    );
    writeFileSync(join(specDir, "prepare.json"), JSON.stringify({ material_id: matId }), "utf8");
  }
}

function snapshotScratchFiles(): string[] {
  const dir = join(scratchTmp, "ygl-verify-snapshots");
  return existsSync(dir) ? readdirSync(dir) : [];
}

function makeCaptureCtx(json = true) {
  const payloads: unknown[] = [];
  const errors: string[] = [];
  return {
    ctx: {
      json,
      color: false,
      quiet: true,
      emitJson: (payload: unknown) => payloads.push(payload),
      failJson: (message: string) => errors.push(message),
    },
    payloads,
    errors,
  };
}

beforeAll(() => {
  mkdirSync(join(REPO, "tmp"), { recursive: true });
  rootTmp = mkdtempSync(join(REPO, "tmp", "verify-judge-"));
  scratchTmp = join(rootTmp, "scratch");
  mkdirSync(scratchTmp, { recursive: true });
  prevTemp = process.env.TEMP;
  prevTmpdir = process.env.TMPDIR;
  process.env.TEMP = scratchTmp;
  process.env.TMPDIR = scratchTmp;
});

afterAll(async () => {
  if (prevTemp === undefined) delete process.env.TEMP;
  else process.env.TEMP = prevTemp;
  if (prevTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = prevTmpdir;
  await ormFixture.closeOrm();
  if (rootTmp && existsSync(rootTmp)) {
    rmSync(rootTmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe("verify-judge single verdict core (#518 S5)", () => {
  it("runs owned snapshot, persists payload_sha256 + provenance, archives, and cleans up working copy", async () => {
    const verifyRoot = join(rootTmp, "owned-ok", "verify");
    const reportsDir = join(verifyRoot, "reports");
    mkdirSync(reportsDir, { recursive: true });
    const spec = makeSpec("spec_judge_owned");
    seedFrozenSpec(verifyRoot, spec, true);
    const dbFile = join(rootTmp, "owned-ok", "snap.sqlite");
    makeSqliteDb(dbFile);

    const producer: MeasurementProducer = {
      probe_sha256: "sha256:" + "a".repeat(64),
      platform: "test-os",
      runtime: "node-24",
      package_manager: "pnpm-9",
      identity: "judge-unit",
    };

    const res = await executeSpecJudgment({
      verifyRoot,
      reportsDir,
      spec,
      dbPath: dbFile,
      engineVersion: "9.9.9-unit",
      producer,
      archive: { flags: {}, throwOnError: false },
    });

    expect(res.report.overall).toBe("PASS");
    expect(res.persisted.verifier.engine_version).toBe("9.9.9-unit");
    expect(res.persisted.payload_sha256).toBe(payloadHash(res.persisted));
    expect(res.persisted.data_source).toMatchObject({
      kind: "sqlite-snapshot",
      source: "snap.sqlite",
      provenance: { status: "first" },
    });
    expect("id" in (res.persisted.data_source as Record<string, unknown>)).toBe(false);
    expect(existsSync(res.reportPath)).toBe(true);
    expect(res.archiveError).toBe("");
    expect(res.archived?.archive_sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
    const retainedPath = join(verifyRoot, "snapshots", `${res.snapshot.sha256.replace(/^sha256:/, "")}.sqlite`);
    expect(existsSync(retainedPath)).toBe(true);
    expect(snapshotScratchFiles()).toEqual([]);
  });

  it("throws SnapshotFailure on invalid dbPath and JudgeExecutionError on rejected spec (still cleaning up copy)", async () => {
    const verifyRoot = join(rootTmp, "errors", "verify");
    const reportsDir = join(verifyRoot, "reports");
    mkdirSync(reportsDir, { recursive: true });
    const spec = makeSpec("spec_judge_err");

    // Directory instead of SQLite file → SnapshotFailure
    let snapErr: unknown;
    try {
      await executeSpecJudgment({ verifyRoot, reportsDir, spec, dbPath: verifyRoot, archive: false });
    } catch (e) {
      snapErr = e;
    }
    expect(snapErr).toBeInstanceOf(SnapshotFailure);
    expect((snapErr as SnapshotFailure).message).toContain("cannot snapshot --db:");
    expect((snapErr as SnapshotFailure).rawMessage).toContain("not a directory");

    // SqliteRunner constructor throws (#327) → JudgeExecutionError and owned working copy cleaned up
    const dbFile = join(rootTmp, "errors", "snap.sqlite");
    makeSqliteDb(dbFile);
    const ctorSpy = vi.spyOn(sqliteRunnerMod, "SqliteRunner").mockImplementation(function () {
      throw new Error("synthetic open failure (#327)");
    } as never);
    let ctorErr: unknown;
    try {
      await executeSpecJudgment({ verifyRoot, reportsDir, spec, dbPath: dbFile, archive: false });
    } catch (e) {
      ctorErr = e;
    } finally {
      ctorSpy.mockRestore();
    }
    expect(ctorErr).toBeInstanceOf(JudgeExecutionError);
    expect((ctorErr as JudgeExecutionError).rawMessage).toContain("synthetic open failure");
    expect(snapshotScratchFiles()).toEqual([]);

    // Bad contract_version → JudgeExecutionError and working copy removed
    const badSpec = makeSpec("spec_judge_badver", { contractVersion: "0.0" });
    let execErr: unknown;
    try {
      await executeSpecJudgment({ verifyRoot, reportsDir, spec: badSpec, dbPath: dbFile, archive: false });
    } catch (e) {
      execErr = e;
    }
    expect(execErr).toBeInstanceOf(JudgeExecutionError);
    expect((execErr as JudgeExecutionError).rawMessage).toMatch(/contract_version/i);
    expect(snapshotScratchFiles()).toEqual([]);
  });

  it("preserves caller-owned reusable snapshots and attaches dataSourceId (tree leaf mode)", async () => {
    const verifyRoot = join(rootTmp, "borrowed", "verify");
    const reportsDir = join(verifyRoot, "reports");
    mkdirSync(reportsDir, { recursive: true });
    const spec = makeSpec("spec_judge_leaf");
    seedFrozenSpec(verifyRoot, spec, true);
    const dbFile = join(rootTmp, "borrowed", "leaf.sqlite");
    makeSqliteDb(dbFile);

    const shared = snapshotCopy(dbFile);
    try {
      const r1 = await executeSpecJudgment({
        verifyRoot,
        reportsDir,
        spec,
        snapshot: shared,
        dataSourceId: shared.source,
        archive: false,
      });
      // Caller-owned snapshot must remain available for sibling leaves
      expect(existsSync(shared.path)).toBe(true);
      expect((r1.persisted.data_source as Record<string, unknown>).id).toBe("leaf.sqlite");
      const r2 = await executeSpecJudgment({
        verifyRoot,
        reportsDir,
        spec,
        snapshot: shared,
        dataSourceId: shared.source,
        archive: false,
      });
      expect(r2.report.overall).toBe("PASS");
      expect(r2.report.run_id).not.toBe(r1.report.run_id);
    } finally {
      shared.cleanup();
    }
    expect(snapshotScratchFiles()).toEqual([]);
  });

  it("separates reportDir from reportsDir (leased handback), runs betweenChecks, and writes submission-scans sidecar", async () => {
    const base = join(rootTmp, "handback");
    const verifyRoot = join(base, "verify");
    const reportsDir = join(verifyRoot, "reports");
    const handbackDir = join(verifyRoot, "handback");
    const subDir = join(base, "submission");
    mkdirSync(reportsDir, { recursive: true });
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(subDir, "invoice.csv"), "id,amount\n1,100\n", "utf8");

    const spec = makeSpec("spec_judge_sub", { fileGlob: "*.csv" });
    const dbFile = join(base, "snap.sqlite");
    makeSqliteDb(dbFile);

    const producer: MeasurementProducer = {
      probe_sha256: "sha256:" + "c".repeat(64),
      platform: "test-os",
      runtime: "node-24",
      package_manager: "pnpm-9",
      identity: "lease-seat",
    };

    // Baseline run in reportsDir
    const baseline = await executeSpecJudgment({
      verifyRoot,
      reportsDir,
      spec,
      dbPath: dbFile,
      submissionDir: subDir,
      producer,
      archive: false,
    });
    expect(baseline.persisted.data_source?.provenance?.status).toBe("first");

    // Leased run writes to handbackDir while reading baseline from reportsDir
    let ticks = 0;
    const leased = await executeSpecJudgment({
      verifyRoot,
      reportsDir,
      reportDir: handbackDir,
      spec,
      dbPath: dbFile,
      submissionDir: subDir,
      producer,
      betweenChecks: async () => {
        ticks += 1;
      },
      archive: false,
    });
    expect(ticks).toBeGreaterThanOrEqual(1);
    expect(leased.reportPath.startsWith(handbackDir)).toBe(true);
    expect(existsSync(leased.reportPath)).toBe(true);
    expect(leased.persisted.data_source?.provenance).toMatchObject({
      status: "same",
      baseline_run_id: baseline.report.run_id,
    });
    expect(leased.scanFile && existsSync(leased.scanFile)).toBe(true);
    expect(leased.fileScans.reduce((n, x) => n + x.matched.length, 0)).toBe(1);
    expect(snapshotScratchFiles()).toEqual([]);
  });

  it("honors archive throwOnError=false vs throwOnError=true when prepare.json is absent", async () => {
    const base = join(rootTmp, "archive-err");
    const verifyRoot = join(base, "verify");
    const reportsDir = join(verifyRoot, "reports");
    mkdirSync(reportsDir, { recursive: true });
    const spec = makeSpec("spec_no_prep");
    seedFrozenSpec(verifyRoot, spec, false);
    const dbFile = join(base, "snap.sqlite");
    makeSqliteDb(dbFile);

    const soft = await executeSpecJudgment({
      verifyRoot,
      reportsDir,
      spec,
      dbPath: dbFile,
      archive: { flags: {}, throwOnError: false },
    });
    expect(existsSync(soft.reportPath)).toBe(true);
    expect(soft.archived).toBeUndefined();
    expect(soft.archiveError).toContain("prepare.json");

    await expect(
      executeSpecJudgment({
        verifyRoot,
        reportsDir,
        spec,
        dbPath: dbFile,
        archive: { flags: {}, throwOnError: true },
      }),
    ).rejects.toThrow(/prepare\.json/);
    expect(snapshotScratchFiles()).toEqual([]);
  });

  it("produces consistent verdicts and shares provenance baseline across CLI run, HTTP run, and tree leaf", async () => {
    const base = join(rootTmp, "three-way");
    const home = join(base, "home");
    const verifyRoot = join(home, "verify");
    mkdirSync(verifyRoot, { recursive: true });

    const db = new DB(join(base, "ygl.db"));
    const store = new Store(db);
    const spec = makeSpec("spec_three_way");
    seedFrozenSpec(verifyRoot, spec, true);

    const snapFile = join(base, "biz.sqlite");
    makeSqliteDb(snapFile);
    const blobRef = putBlob(verifyRoot, readFileSync(snapFile), "biz.sqlite", "application/vnd.sqlite3");

    const producerA = {
      probe_sha256: "d".repeat(64),
      platform: "darwin",
      runtime: "node-24",
      package_manager: "pnpm-9",
      identity: "seat-a",
    };
    const producerB = { ...producerA, probe_sha256: "e".repeat(64) };
    const prodFileA = join(base, "prod-a.json");
    const prodFileB = join(base, "prod-b.json");
    writeFileSync(prodFileA, JSON.stringify(producerA), "utf8");
    writeFileSync(prodFileB, JSON.stringify(producerB), "utf8");

    try {
      // 1) CLI verify run sets baseline ("first")
      const cliCap = makeCaptureCtx(true);
      const envCli = { orm: ormFixture, home, db, store, ctx: cliCap.ctx, version: "0.132.0-test" } as any;
      const rcCli = await runVerifyCmd(envCli, "run", [spec.spec_id], { flags: { db: snapFile, provenance: prodFileA } });
      expect(rcCli, cliCap.errors.join("\n")).toBe(0);
      const cliOut = cliCap.payloads[0] as any;
      expect(cliOut.overall).toBe("PASS");
      expect(cliOut.data_source.provenance.status).toBe("first");

      // 2) HTTP runViaHttp reads the same baseline ("same") and labels data_source.source as blob:<12>
      const httpRes = await runViaHttp(
        { orm: ormFixture, home, db, store, version: "0.132.0-test" } as any,
        { spec_id: spec.spec_id, snapshot_sha256: blobRef.sha256, provenance: producerA },
        { commandAllowlist: [] },
      );
      expect(httpRes.status).toBe(200);
      const httpBody = httpRes.body as any;
      expect(httpBody.overall).toBe("PASS");
      expect(httpBody.summary).toEqual(cliOut.summary);
      expect(httpBody.data_source.provenance).toMatchObject({ status: "same", baseline_run_id: cliOut.run_id });
      expect(httpBody.data_source.source).toBe(`blob:${blobRef.sha256.slice(0, 12)}`);

      // 3) CLI verify tree run leaf sees drifted producer ("changed" → STALE leaf, intrinsic report_verdict PASS)
      const treeDir = join(verifyRoot, "trees");
      mkdirSync(treeDir, { recursive: true });
      const treeSpec = {
        tree_spec_version: 1,
        tree_spec_id: "ts_threeway01",
        tree_spec_sha256: "f".repeat(64),
        root: "root",
        nodes: [
          { id: "root", kind: "group", aggregate: "all_pass", children: ["leaf"] },
          { id: "leaf", kind: "leaf", spec_id: spec.spec_id },
        ],
        pinned: {},
      };
      writeFileSync(join(treeDir, "ts_threeway01.json"), JSON.stringify(treeSpec), "utf8");

      const treeCap = makeCaptureCtx(true);
      const envTree = { orm: ormFixture, home, db, store, ctx: treeCap.ctx, version: "0.132.0-test" } as any;
      const rcTree = await runVerifyCmd(envTree, "tree", ["run", "ts_threeway01"], { flags: { db: snapFile, provenance: prodFileB } });
      expect(rcTree, treeCap.errors.join("\n")).toBe(0);
      const treeOut = treeCap.payloads[0] as any;
      expect(treeOut.verdict).toBe("STALE");
      const leafNode = treeOut.nodes.find((n: any) => n.node_id === "leaf");
      expect(leafNode).toMatchObject({ verdict: "STALE", report_verdict: "PASS", stale: true });

      const leafReport = JSON.parse(readFileSync(join(verifyRoot, "reports", `${leafNode.report_id}.json`), "utf8"));
      expect(leafReport.payload_sha256).toBe(payloadHash(leafReport));
      expect(leafReport.data_source.provenance).toMatchObject({ status: "changed", baseline_run_id: cliOut.run_id });
      expect(snapshotScratchFiles()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("verify tree run completes and cleans up working copy when verify/snapshots is unwritable", async () => {
    const base = join(rootTmp, "tree-unwritable-snap");
    const home = join(base, "home");
    const verifyRoot = join(home, "verify");
    mkdirSync(join(verifyRoot, "trees"), { recursive: true });
    // Place a regular file at verify/snapshots so mkdirSync(..., { recursive: true }) inside retainSnapshot
    // fails deterministically even in root containers (macOS/Linux/Windows).
    writeFileSync(join(verifyRoot, "snapshots"), "not-a-directory", "utf8");

    const db = new DB(join(base, "ygl.db"));
    const store = new Store(db);
    const spec = makeSpec("spec_tree_unwritable");
    seedFrozenSpec(verifyRoot, spec, true);
    const snapFile = join(base, "biz.sqlite");
    makeSqliteDb(snapFile);

    const treeSpec = {
      tree_spec_version: 1,
      tree_spec_id: "ts_unwritable01",
      tree_spec_sha256: "b".repeat(64),
      root: "root",
      nodes: [
        { id: "root", kind: "group", aggregate: "all_pass", children: ["leaf"] },
        { id: "leaf", kind: "leaf", spec_id: spec.spec_id },
      ],
      pinned: {},
    };
    writeFileSync(join(verifyRoot, "trees", "ts_unwritable01.json"), JSON.stringify(treeSpec), "utf8");

    try {
      const cap = makeCaptureCtx(true);
      const envTree = { orm: ormFixture, home, db, store, ctx: cap.ctx, version: "0.132.0-test" } as any;
      const rc = await runVerifyCmd(envTree, "tree", ["run", "ts_unwritable01"], { flags: { db: snapFile } });
      expect(rc, cap.errors.join("\n")).toBe(0);
      const treeOut = cap.payloads[0] as any;
      expect(treeOut.verdict).toBe("PASS");
      expect(snapshotScratchFiles()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("runViaHttp forwards server commandAllowlist and maps SnapshotFailure / JudgeExecutionError to HTTP 422", async () => {
    const base = join(rootTmp, "http-seams");
    const home = join(base, "home");
    const verifyRoot = join(home, "verify");
    mkdirSync(verifyRoot, { recursive: true });

    const db = new DB(join(base, "ygl.db"));
    const store = new Store(db);
    const cmdSpec = makeSpec("spec_http_cmd", { commandArgv: [process.execPath, "-e", "process.exit(0)"] });
    seedFrozenSpec(verifyRoot, cmdSpec, true);
    const badVerSpec = makeSpec("spec_http_badver", { contractVersion: "0.0" });
    seedFrozenSpec(verifyRoot, badVerSpec, true);

    const snapFile = join(base, "biz.sqlite");
    makeSqliteDb(snapFile);
    const blobRef = putBlob(verifyRoot, readFileSync(snapFile), "biz.sqlite", "application/vnd.sqlite3");
    const httpEnv = { orm: ormFixture, home, db, store, version: "0.132.0-test" } as any;

    try {
      // Server allowlist permits process.execPath → PASS (kills dropping commandAllowlist forwarding)
      const allowed = await runViaHttp(
        httpEnv,
        { spec_id: cmdSpec.spec_id, snapshot_sha256: blobRef.sha256, no_archive: true },
        { commandAllowlist: [process.execPath] },
      );
      expect(allowed.status).toBe(200);
      expect((allowed.body as any).overall).toBe("PASS");

      // Empty server allowlist rejects command → ERROR
      const denied = await runViaHttp(
        httpEnv,
        { spec_id: cmdSpec.spec_id, snapshot_sha256: blobRef.sha256, no_archive: true },
        { commandAllowlist: [] },
      );
      expect(denied.status).toBe(200);
      expect((denied.body as any).overall).toBe("ERROR");

      // JudgeExecutionError maps to HTTP 422 (never 500) and cleans up working copy
      const rejected = await runViaHttp(
        httpEnv,
        { spec_id: badVerSpec.spec_id, snapshot_sha256: blobRef.sha256, no_archive: true },
        { commandAllowlist: [] },
      );
      expect(rejected.status).toBe(422);
      expect(String((rejected.body as any).error)).toContain("run rejected:");
      expect(snapshotScratchFiles()).toEqual([]);

      // SnapshotFailure maps to HTTP 422 (never 500): replace blob file with a directory so snapshotCopy fails
      const bPath = blobPath(verifyRoot, blobRef.sha256);
      rmSync(bPath, { force: true });
      mkdirSync(bPath, { recursive: true });
      const snapFailed = await runViaHttp(
        httpEnv,
        { spec_id: cmdSpec.spec_id, snapshot_sha256: blobRef.sha256, no_archive: true },
        { commandAllowlist: [process.execPath] },
      );
      expect(snapFailed.status).toBe(422);
      expect(String((snapFailed.body as any).error)).toContain("cannot copy snapshot:");
      expect(snapshotScratchFiles()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("regression guard: all three production verdict paths delegate to executeSpecJudgment", () => {
    const cmdsSrc = readFileSync(join(SRC_DIR, "verify-cmds.ts"), "utf8");
    const jobsSrc = readFileSync(join(SRC_DIR, "verify-jobs.ts"), "utf8");

    // HTTP run path delegates completely to verify-judge
    expect(jobsSrc).toContain("executeSpecJudgment(");
    expect(jobsSrc).not.toMatch(/\brunVerify\s*\(/);
    expect(jobsSrc).not.toMatch(/\bnew\s+SqliteRunner\s*\(/);

    // CLI verify-cmds calls executeSpecJudgment in treeRun + leased run + plain run (3 call sites)
    const judgeCalls = cmdsSrc.match(/\bexecuteSpecJudgment\s*\(/g) ?? [];
    expect(judgeCalls.length).toBe(3);

    // Remaining direct runVerify calls in verify-cmds.ts are strictly minimalRedTeam + draftRun (2 sites)
    const directRunVerify = cmdsSrc.match(/\brunVerify\s*\(/g) ?? [];
    expect(directRunVerify.length).toBe(2);
  });
});
