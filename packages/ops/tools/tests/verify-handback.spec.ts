/**
 * #205 S2 (Slice 2) unit & CLI suite — evidence staging, atomic PG hand-back,
 * publish recovery, C4/C5/C6/C7 fault injection, and D1 SQLite fail-closed refusal.
 */
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DataSource } from "typeorm";
import { DB } from "../../../core/database/src/db";
import { createWorkspaceOrm } from "../../../../apps/cli/src/workspace-orm";
import type { VerifyReport } from "../../../verify/core/src/contract";
import { payloadHash } from "../../../verify/core/src/engine";
import {
  VerifierLeaseError,
  verifierLeaseReceiptLookup,
} from "../../../research/pipeline/src/verifier-leases";
import {
  canonicalExecutionTupleHash,
  SEAL_LEASE_SQL,
  validateEvidenceRef,
  validateSha256Hex,
  verifierRunAccept,
  verifierRunPublish,
} from "../../../research/pipeline/src/verifier-handback";
import { acceptAndPublishRun, publishAcceptedRun, stageAndValidateReport } from "../src/verify-handback";
import { blobPath, putBlob } from "../src/blob-store";
import { leasePreflight } from "../src/verify-lease";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");
const SPEC_SHA = "a".repeat(64);
const TARGET_SHA = "b".repeat(64);

function makeReport(overrides: Partial<VerifyReport> = {}): VerifyReport {
  const base: VerifyReport = {
    contract_version: "1.1",
    run_id: "run_s2_001",
    spec_id: "spec_s2_001",
    data_source: { kind: "sqlite-snapshot", sha256: TARGET_SHA, source: "snap.db", captured_at: "2026-12-06T00:00:00Z" },
    started: "2026-12-06T00:00:00Z",
    finished: "2026-12-06T00:00:05Z",
    verifier: { mode: "open", engine_version: "0.129.0", spec_version: 2, corpus_version: "1.0", sealed_review: false },
    as_of: { kind: "commit", ref: "abc1234" },
    summary: { pass: 1, fail: 0, needs_material: 0, error: 0 },
    overall: "PASS",
    reason: "all checks passed",
    vu: [],
    exceptions: [],
    ...overrides,
  };
  return { ...base, payload_sha256: payloadHash({ ...base, payload_sha256: undefined } as VerifyReport) };
}

/**
 * Transactional in-memory PostgreSQL DataSource emulator supporting exact S2 queries,
 * rollback snapshots (for C5 fault injection), BigInt decimal generations, and clock expiry control.
 */
function createMockPg() {
  let state = {
    meta: new Map<string, string>([
      ["verifier.registry_id", "reg_test000000000001"],
      ["verifier.registry_incarnation", "rinc_test000000000001"],
    ]),
    instances: new Map<string, { id: string; state: string; incarnation: string; binding_rev: number; pack: string; pack_version: string }>([
      ["vi_s2_1", { id: "vi_s2_1", state: "active", incarnation: "inc_1", binding_rev: 1, pack: "ygl-v-pr-gate", pack_version: "1.0.0" }],
      ["vi_s2_2", { id: "vi_s2_2", state: "active", incarnation: "inc_2", binding_rev: 1, pack: "ygl-v-pr-gate", pack_version: "1.0.0" }],
    ]),
    leases: new Map<string, { instance_id: string; generation: string; holder: string | null; attempt_id: string | null; terminal_run_id: string | null; is_live: boolean; updated: string }>([
      ["vi_s2_1", { instance_id: "vi_s2_1", generation: "9007199254740993", holder: "worker-a", attempt_id: "att_1", terminal_run_id: null, is_live: true, updated: "2026-12-06T00:00:00.000000Z" }],
    ]),
    runs: new Map<string, Record<string, any>>(),
    receipts: new Map<string, Record<string, any>>(),
    events: [] as Array<Record<string, any>>,
  };
  let nowTs = "2026-12-06T00:01:00.000000Z";

  const cloneState = () => ({
    meta: new Map(state.meta),
    instances: new Map([...state.instances.entries()].map(([k, v]) => [k, { ...v }])),
    leases: new Map([...state.leases.entries()].map(([k, v]) => [k, { ...v }])),
    runs: new Map([...state.runs.entries()].map(([k, v]) => [k, { ...v }])),
    receipts: new Map([...state.receipts.entries()].map(([k, v]) => [k, { ...v }])),
    events: state.events.map((e) => ({ ...e })),
  });

  async function execQuery(s: typeof state, sql: string, params: any[] = []): Promise<any> {
    const q = sql.trim();
    if (q.startsWith("INSERT INTO meta")) {
      if (!s.meta.has(params[0])) s.meta.set(params[0], params[1]);
      return [];
    }
    if (q.startsWith("SELECT key,value FROM meta")) {
      return [...s.meta.entries()].filter(([k]) => k === "verifier.registry_id" || k === "verifier.registry_incarnation").map(([key, value]) => ({ key, value }));
    }
    if (q.startsWith("SELECT op_id,instance_id,kind,actor")) {
      const r = s.receipts.get(params[0]);
      return r ? [{ ...r }] : [];
    }
    if (q.startsWith("SELECT id,state,incarnation")) {
      const i = s.instances.get(params[0]);
      return i ? [{ ...i }] : [];
    }
    if (q.startsWith("SELECT instance_id,generation::text AS generation,holder,attempt_id,terminal_run_id")) {
      const l = s.leases.get(params[0]);
      return l ? [{ ...l }] : [];
    }
    if (q.startsWith("SELECT generation::text AS generation,holder FROM verifier_leases")) {
      const l = s.leases.get(params[0]);
      return l ? [{ generation: l.generation, holder: l.holder }] : [];
    }
    if (q.startsWith("SELECT id,instance_id,tuple_sha256,op_id FROM verifier_runs")) {
      const r = s.runs.get(params[0]);
      return r ? [{ id: r.id, instance_id: r.instance_id, tuple_sha256: r.tuple_sha256, op_id: r.op_id }] : [];
    }
    if (q.startsWith("SELECT id,instance_id,mode,publish_state,evidence_ref FROM verifier_runs")) {
      const r = s.runs.get(params[0]);
      return r && r.instance_id === params[1] ? [{ id: r.id, instance_id: r.instance_id, mode: r.mode, publish_state: r.publish_state, evidence_ref: r.evidence_ref }] : [];
    }
    if (q.includes("UPDATE verifier_leases SET terminal_run_id=$4")) {
      const [instId, holder, gen, runId, attemptId] = params;
      const l = s.leases.get(instId);
      if (l && l.holder === holder && l.generation === String(gen) && l.attempt_id === attemptId && l.terminal_run_id === null && l.is_live) {
        l.terminal_run_id = runId;
        l.updated = nowTs;
        return [[{ generation: l.generation, updated: l.updated }], 1];
      }
      return [[], 0];
    }
    if (q.includes("UPDATE verifier_leases SET generation=generation+1,holder=NULL")) {
      const [instId, holder, gen] = params;
      const l = s.leases.get(instId);
      if (l && l.holder === holder && l.generation === String(gen)) {
        l.generation = (BigInt(l.generation) + 1n).toString();
        l.holder = null;
        l.attempt_id = null;
        l.is_live = false;
        l.updated = nowTs;
        return [[{ generation: l.generation, updated: l.updated }], 1];
      }
      return [[], 0];
    }
    if (q.startsWith("INSERT INTO verifier_runs")) {
      const [id, instance_id, verdict, judged_at, target_sha, payload_sha256, archive_sha256, executor, engine_version, created, lease_generation, attempt_id, op_id, spec_id, spec_version, spec_sha256, evidence_ref, tuple_sha256] = params;
      if (s.runs.has(id)) { const err: any = new Error("duplicate run_id"); err.code = "23505"; throw err; }
      s.runs.set(id, { id, instance_id, verdict, judged_at, target_sha, payload_sha256, archive_sha256, executor, engine_version, created, mode: "s2", lease_generation: String(lease_generation), attempt_id, op_id, spec_id, spec_version, spec_sha256, evidence_ref, publish_state: "pending", tuple_sha256 });
      return [];
    }
    if (q.startsWith("UPDATE verifier_runs SET publish_state=$1")) {
      const [nextState, id, instId] = params;
      const r = s.runs.get(id);
      if (r && r.instance_id === instId) r.publish_state = nextState;
      return [];
    }
    if (q.startsWith("INSERT INTO verifier_op_receipts")) {
      const isAccept = q.includes("'accept'");
      const op_id = params[0];
      if (s.receipts.has(op_id)) { const err: any = new Error("duplicate op_id"); err.code = "23505"; throw err; }
      if (isAccept) {
        const [, instance_id, actor, request_sha256, generation, result_json, created] = params;
        s.receipts.set(op_id, { op_id, instance_id, kind: "accept", actor, request_sha256, generation: String(generation), outcome: "accepted", result_json, created });
      } else {
        const [, instance_id, kind, actor, request_sha256, generation, result_json, created] = params;
        s.receipts.set(op_id, { op_id, instance_id, kind, actor, request_sha256, generation: String(generation), outcome: "accepted", result_json, created });
      }
      return [];
    }
    if (q.startsWith("INSERT INTO events")) {
      s.events.push({ sql: q, params: [...params] });
      return [];
    }
    throw new Error(`Unhandled mock PG SQL: ${q}`);
  }

  const ds = {
    options: { type: "postgres" },
    query: (sql: string, params?: any[]) => execQuery(state, sql, params),
    transaction: async <T>(fn: (mgr: any) => Promise<T>): Promise<T> => {
      const snap = cloneState();
      const mgr = {
        connection: { options: { type: "postgres" } },
        query: (sql: string, params?: any[]) => execQuery(snap, sql, params),
        insert: async (_entity: unknown, row: Record<string, any>) => {
          snap.events.push({ ...row });
          return { identifiers: [{ id: row.id }] };
        },
      };
      const out = await fn(mgr);
      state = snap;
      return out;
    },
  } as unknown as DataSource;

  return {
    ds,
    get state() { return state; },
    setNow(ts: string) { nowTs = ts; },
  };
}

describe("#205 S2 Slice 2 preflight & D1 SQLite fail-closed", () => {
  it("validates accept and publish CLI preflight strictly with zero I/O", () => {
    expect(leasePreflight(["accept", "vi_1"], { holder: "w1", "op-id": "op1", generation: "9007199254740993", "attempt-id": "att1", report: "r.json", "spec-sha": SPEC_SHA })).toBeNull();
    expect(leasePreflight(["accept", "vi_1"], { holder: "w1", "op-id": "op1", generation: "1", "attempt-id": "att1", report: "r.json", "spec-sha": SPEC_SHA, "release-op-id": "rel1", "binding-rev": "2" })).toBeNull();
    expect(leasePreflight(["publish", "vi_1", "run_1"], { holder: "w1" })).toBeNull();
    expect(leasePreflight(["publish", "vi_1", "run_1"], { holder: "w1", "evidence-ref": `sha256:${SPEC_SHA}` })).toBeNull();

    expect(leasePreflight(["accept", "vi_1"], { holder: "w1", "op-id": "op1", generation: "1", "attempt-id": "att1", "spec-sha": SPEC_SHA })).toMatch(/--report/);
    expect(leasePreflight(["accept", "vi_1"], { holder: "w1", "op-id": "op1", generation: "1", "attempt-id": "att1", report: "r.json", "spec-sha": "bad" })).toMatch(/64 lowercase hex/);
    expect(leasePreflight(["accept", "vi_1"], { holder: "w1", "op-id": "op1", generation: "1", "attempt-id": "att1", report: "r.json", "spec-sha": SPEC_SHA, ttl: "60" })).toMatch(/--ttl does not apply/);
    expect(leasePreflight(["publish", "vi_1"], { holder: "w1", "evidence-ref": `sha256:${SPEC_SHA}` })).toMatch(/<instance-id> <run-id>/);
    expect(leasePreflight(["publish", "vi_1", "run_1"], { holder: "w1", "evidence-ref": "/tmp/evil.json" })).toMatch(/sha256:/);
    expect(() => validateEvidenceRef("/tmp/raw.json")).toThrow(VerifierLeaseError);
    expect(() => validateSha256Hex("not-hex", "spec_sha256")).toThrow(VerifierLeaseError);
  });

  it("refuses verifierRunAccept and verifierRunPublish on SQLite DataSource (rc=2)", async () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const dir = mkdtempSync(join(ROOT, "tmp/s2-hb-sqlite-"));
    try {
      const file = join(dir, "w.db");
      const db = new DB(file); db.close();
      const owner = createWorkspaceOrm({ dialect: "sqlite", file });
      try {
        const ds = await owner.getOrm(file);
        await expect(verifierRunAccept(ds, {
          instance_id: "vi_1", run_id: "run_1", holder: "w1", op_id: "op1", generation: "1", attempt_id: "att1",
          verdict: "PASS", judged_at: "2026-12-06T00:00:05Z", spec_id: "spec_1", spec_version: 1,
          spec_sha256: SPEC_SHA, payload_sha256: SPEC_SHA, engine_version: "0.129.0", evidence_ref: `sha256:${SPEC_SHA}`,
        })).rejects.toMatchObject({ rc: 2, reason: "invalid" });
        await expect(verifierRunPublish(ds, {
          instance_id: "vi_1", run_id: "run_1", state: "ready", actor: "w1",
        })).rejects.toMatchObject({ rc: 2, reason: "invalid" });
      } finally { await owner.close(); }
    } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  });

  it.skipIf(!existsSync(BIN))("bundled CLI refuses verify lease accept/publish on SQLite with rc 2 and creates zero files", () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const empty = mkdtempSync(join(ROOT, "tmp/s2-hb-cli-sqlite-"));
    try {
      const env = { ...process.env, YGL_HOME: empty, YGL_DB_URL: "", YGL_PG_URL: "", YGL_NO_UPDATE_CHECK: "1" };
      const r1 = spawnSync(process.execPath, [BIN, "verify", "lease", "accept", "vi_1", "--holder", "w1", "--op-id", "op1", "--generation", "1", "--attempt-id", "att1", "--report", "r.json", "--spec-sha", SPEC_SHA, "--json"], { cwd: ROOT, encoding: "utf8", env });
      expect(r1.status).toBe(2);
      expect(JSON.parse(r1.stdout).error).toMatch(/central PG/);
      const r2 = spawnSync(process.execPath, [BIN, "verify", "lease", "publish", "vi_1", "run_1", "--holder", "w1", "--evidence-ref", `sha256:${SPEC_SHA}`, "--json"], { cwd: ROOT, encoding: "utf8", env });
      expect(r2.status).toBe(2);
      expect(readdirSync(empty)).toEqual([]);
    } finally { rmSync(empty, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  });
});

describe("#205 S2 Slice 2 staging, atomic hand-back, fault injection & publish recovery (C4–C7)", () => {
  function makeVerifyRoot() {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const dir = mkdtempSync(join(ROOT, "tmp/s2-hb-"));
    const verifyRoot = join(dir, "verify");
    mkdirSync(join(verifyRoot, "registrations"), { recursive: true });
    mkdirSync(join(verifyRoot, "binaries"), { recursive: true });
    const ctx = { registrationsDir: join(verifyRoot, "registrations"), binariesDir: join(verifyRoot, "binaries"), resolveKeyTable: () => null };
    return { dir, verifyRoot, ctx };
  }

  it("C7: stages into immutable blob store before validation, rejects tampered reports with zero reports/ writes, and ignores post-stage path swaps", async () => {
    const { dir, verifyRoot, ctx } = makeVerifyRoot();
    try {
      const badFile = join(dir, "tampered.json");
      const badReport = makeReport();
      badReport.overall = "FAIL"; // tamper after payloadHash
      writeFileSync(badFile, JSON.stringify(badReport));
      expect(() => stageAndValidateReport(verifyRoot, badFile, ctx, { spec_sha256: SPEC_SHA })).toThrow(/report validation failed/);
      expect(existsSync(join(verifyRoot, "reports"))).toBe(false);

      const goodFile = join(dir, "good.json");
      const goodReport = makeReport();
      writeFileSync(goodFile, JSON.stringify(goodReport));
      // Mismatched target_sha refused as invalid_evidence
      expect(() => stageAndValidateReport(verifyRoot, goodFile, ctx, { spec_sha256: SPEC_SHA, target_sha: "c".repeat(64) })).toThrow(/target_sha mismatch/);

      const archiveFile = join(dir, "arc.zip");
      writeFileSync(archiveFile, Buffer.from("PK\x03\x04synthetic-archive"));
      const staged = stageAndValidateReport(verifyRoot, goodFile, ctx, { spec_sha256: SPEC_SHA, archive_path: archiveFile });
      expect(staged.evidence_ref).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(staged.archive_sha256).toBe(createHash("sha256").update("PK\x03\x04synthetic-archive").digest("hex"));
      expect(existsSync(join(verifyRoot, "reports"))).toBe(false);

      // Mutate caller's input path after staging; publish reads ONLY immutable blob!
      writeFileSync(goodFile, JSON.stringify({ ...goodReport, overall: "ERROR" }));
      const pg = createMockPg();
      const accepted = await verifierRunAccept(pg.ds, {
        instance_id: "vi_s2_1", run_id: staged.run_id, holder: "worker-a", op_id: "op_acc_1",
        generation: "9007199254740993", attempt_id: "att_1", verdict: staged.verdict, judged_at: staged.judged_at,
        spec_id: staged.spec_id, spec_version: staged.spec_version, spec_sha256: staged.spec_sha256,
        payload_sha256: staged.payload_sha256, archive_sha256: staged.archive_sha256, target_sha: staged.target_sha,
        engine_version: staged.engine_version, evidence_ref: staged.evidence_ref,
      });
      expect(accepted.publish_state).toBe("pending");
      const pub = await publishAcceptedRun(verifyRoot, pg.ds, {
        instance_id: "vi_s2_1", run_id: staged.run_id, evidence_ref: accepted.evidence_ref, actor: "worker-a",
      });
      expect(pub.publish_state).toBe("ready");
      expect(JSON.parse(readFileSync(pub.report_path!, "utf8")).overall).toBe("PASS");
    } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  });

  it("enforces all 5 rejection priorities: conflict, invalid_evidence, inactive, stale_acquisition (incl. BigInt >2^53 & second terminal run)", async () => {
    const pg = createMockPg();
    const base = {
      instance_id: "vi_s2_1", run_id: "run_1", holder: "worker-a", op_id: "op_1",
      generation: "9007199254740993", attempt_id: "att_1", verdict: "PASS",
      judged_at: "2026-12-06T00:00:05Z", spec_id: "spec_1", spec_version: 2,
      spec_sha256: SPEC_SHA, payload_sha256: SPEC_SHA, target_sha: TARGET_SHA,
      engine_version: "0.129.0", evidence_ref: `sha256:${SPEC_SHA}`,
    };

    // Pack mismatch → invalid_evidence (rc=2)
    await expect(verifierRunAccept(pg.ds, { ...base, pack: "ygl-v-other" })).rejects.toMatchObject({ rc: 2, reason: "invalid_evidence" });
    // Binding rev changed → inactive (rc=2)
    await expect(verifierRunAccept(pg.ds, { ...base, binding_rev: 2 })).rejects.toMatchObject({ rc: 2, reason: "inactive" });
    // Wrong BigInt generation (off by 1 above 2^53) → stale_acquisition
    await expect(verifierRunAccept(pg.ds, { ...base, generation: "9007199254740992" })).rejects.toMatchObject({ rc: 2, reason: "stale_acquisition" });
    // Wrong attempt_id → stale_acquisition
    await expect(verifierRunAccept(pg.ds, { ...base, attempt_id: "att_other" })).rejects.toMatchObject({ rc: 2, reason: "stale_acquisition" });
    // Wrong registry_incarnation & wrong incarnation (I2) → stale_acquisition
    await expect(verifierRunAccept(pg.ds, { ...base, registry_incarnation: "rinc_old" })).rejects.toMatchObject({ rc: 2, reason: "stale_acquisition" });
    await expect(verifierRunAccept(pg.ds, { ...base, incarnation: "inc_wrong" })).rejects.toMatchObject({ rc: 2, reason: "stale_acquisition" });
    // SQL seal contract pins (S1–S4)
    expect(SEAL_LEASE_SQL).toContain("clock_timestamp()");
    expect(SEAL_LEASE_SQL).toContain("attempt_id=$5");
    expect(SEAL_LEASE_SQL).toContain("terminal_run_id IS NULL");
    expect(SEAL_LEASE_SQL).toContain("expires_at::timestamptz>(SELECT t FROM d)");

    // Happy accept
    const ok = await verifierRunAccept(pg.ds, base);
    expect(ok.duplicate).toBe(false);
    expect(ok.mode).toBe("s2");
    expect(ok.publish_state).toBe("pending");
    expect(pg.state.leases.get("vi_s2_1")!.terminal_run_id).toBe("run_1");
    expect(ok.tuple_sha256).toBe(canonicalExecutionTupleHash({
      registry_id: ok.registry_id, registry_incarnation: ok.registry_incarnation, instance_id: ok.instance_id,
      incarnation: ok.incarnation, binding_rev: ok.binding_rev, run_id: ok.run_id, executor: ok.executor,
      generation: ok.generation, attempt_id: ok.attempt_id, verdict: ok.verdict, judged_at: ok.judged_at,
      target_sha: ok.target_sha, spec_id: ok.spec_id, spec_version: ok.spec_version, spec_sha256: ok.spec_sha256,
      payload_sha256: ok.payload_sha256, archive_sha256: ok.archive_sha256, engine_version: ok.engine_version,
      evidence_ref: ok.evidence_ref,
    }));

    // Same op_id with different params → conflict (rc=2)
    await expect(verifierRunAccept(pg.ds, { ...base, verdict: "FAIL" })).rejects.toMatchObject({ rc: 2, reason: "conflict" });
    // Same op_id with different actor → conflict (rc=2)
    await expect(verifierRunAccept(pg.ds, { ...base, holder: "worker-b" })).rejects.toMatchObject({ rc: 2, reason: "conflict" });
    // Second terminal run on same acquisition (new run_id + new op_id) → conflict (rc=2)
    await expect(verifierRunAccept(pg.ds, { ...base, run_id: "run_2", op_id: "op_2" })).rejects.toMatchObject({ rc: 2, reason: "conflict" });
    // Combined §5 priority: 1 conflict > 2 invalid_evidence > 3 inactive > 4 stale_acquisition
    // 2nd terminal run + pack mismatch → conflict (NOT invalid_evidence)
    await expect(verifierRunAccept(pg.ds, { ...base, run_id: "run_2", op_id: "op_2p", pack: "ygl-v-other" })).rejects.toMatchObject({ rc: 2, reason: "conflict" });
    // 2nd terminal run + binding_rev changed → conflict (NOT inactive)
    await expect(verifierRunAccept(pg.ds, { ...base, run_id: "run_2", op_id: "op_2b", binding_rev: 99 })).rejects.toMatchObject({ rc: 2, reason: "conflict" });
    // Reuse existing run_id + pack mismatch → conflict (NOT invalid_evidence)
    await expect(verifierRunAccept(pg.ds, { ...base, op_id: "op_reuse_p", pack: "ygl-v-other" })).rejects.toMatchObject({ rc: 2, reason: "conflict" });
    // Global run_id conflict on another instance → conflict (rc=2)
    pg.state.leases.set("vi_s2_2", { instance_id: "vi_s2_2", generation: "1", holder: "worker-b", attempt_id: "att_2", terminal_run_id: null, is_live: true, updated: "2026-12-06T00:00:00Z" });
    await expect(verifierRunAccept(pg.ds, { ...base, instance_id: "vi_s2_2", holder: "worker-b", generation: "1", attempt_id: "att_2", op_id: "op_cross" })).rejects.toMatchObject({ rc: 2, reason: "conflict" });

    // Retired instance with fresh op_id (I1):
    // - with existing run_id → conflict (1 > 3)
    // - with fresh run_id + pack mismatch → invalid_evidence (2 > 3)
    // - with fresh run_id + wrong incarnation → inactive (3 > 4)
    pg.state.instances.get("vi_s2_2")!.state = "retired";
    await expect(verifierRunAccept(pg.ds, { ...base, instance_id: "vi_s2_2", holder: "worker-b", generation: "1", attempt_id: "att_2", op_id: "op_ret_conf" })).rejects.toMatchObject({ rc: 2, reason: "conflict" });
    await expect(verifierRunAccept(pg.ds, { ...base, instance_id: "vi_s2_2", run_id: "run_ret_pack", holder: "worker-b", generation: "1", attempt_id: "att_2", op_id: "op_ret_pack", pack: "ygl-v-other" })).rejects.toMatchObject({ rc: 2, reason: "invalid_evidence" });
    await expect(verifierRunAccept(pg.ds, { ...base, instance_id: "vi_s2_2", run_id: "run_ret_i1", holder: "worker-b", generation: "1", attempt_id: "att_2", op_id: "op_ret_i1", incarnation: "inc_wrong" })).rejects.toMatchObject({ rc: 2, reason: "inactive" });
  });

  it("C5: fault injection after lease seal, run write, receipt write, or audit write rolls back with zero residue", async () => {
    for (const point of ["afterLeaseSeal", "afterRunWrite", "afterReceiptWrite", "afterAuditWrite"] as const) {
      const pg = createMockPg();
      await expect(verifierRunAccept(pg.ds, {
        instance_id: "vi_s2_1", run_id: `run_${point}`, holder: "worker-a", op_id: `op_${point}`,
        generation: "9007199254740993", attempt_id: "att_1", verdict: "PASS",
        judged_at: "2026-12-06T00:00:05Z", spec_id: "spec_1", spec_version: 2,
        spec_sha256: SPEC_SHA, payload_sha256: SPEC_SHA, engine_version: "0.129.0", evidence_ref: `sha256:${SPEC_SHA}`,
      }, { [point]: async () => { throw new Error(`boom:${point}`); } })).rejects.toMatchObject({ rc: 1, reason: "process_error" });

      expect(pg.state.runs.size).toBe(0);
      expect(pg.state.receipts.size).toBe(0);
      expect(pg.state.events.length).toBe(0);
      expect(pg.state.leases.get("vi_s2_1")!.terminal_run_id).toBeNull();
    }
  });

  it("C6: lost-ACK active replay returns duplicate:true without extra audit; expired/retired write refuses (no prior-first bypass); read-only lookup works", async () => {
    const pg = createMockPg();
    const req = {
      instance_id: "vi_s2_1", run_id: "run_ack", holder: "worker-a", op_id: "op_ack",
      generation: "9007199254740993", attempt_id: "att_1", verdict: "PASS",
      judged_at: "2026-12-06T00:00:05Z", spec_id: "spec_1", spec_version: 2,
      spec_sha256: SPEC_SHA, payload_sha256: SPEC_SHA, engine_version: "0.129.0", evidence_ref: `sha256:${SPEC_SHA}`,
    };
    const first = await verifierRunAccept(pg.ds, req);
    expect(first.duplicate).toBe(false);
    expect(pg.state.events.length).toBe(1);

    // Active replay → duplicate: true, zero extra audit
    const dup = await verifierRunAccept(pg.ds, req);
    expect(dup.duplicate).toBe(true);
    expect(dup.run_id).toBe("run_ack");
    expect(pg.state.events.length).toBe(1);

    // R2: lease terminal_run_id no longer matches saved.run_id → refuse stale_acquisition
    pg.state.leases.get("vi_s2_1")!.terminal_run_id = "run_other";
    await expect(verifierRunAccept(pg.ds, req)).rejects.toMatchObject({ rc: 2, reason: "stale_acquisition" });
    pg.state.leases.get("vi_s2_1")!.terminal_run_id = "run_ack";

    // Lease expires → write replay MUST refuse stale_acquisition (no prior-first bypass!)
    pg.state.leases.get("vi_s2_1")!.is_live = false;
    await expect(verifierRunAccept(pg.ds, req)).rejects.toMatchObject({ rc: 2, reason: "stale_acquisition" });

    // Read-only receipt lookup succeeds with historical=true, authority=false, zero writes/audit
    const hist = await verifierLeaseReceiptLookup(pg.ds, { op_id: "op_ack", holder: "worker-a" });
    expect(hist.historical).toBe(true);
    expect(hist.authority).toBe(false);
    expect(hist.kind).toBe("accept");
    expect(pg.state.events.length).toBe(1);

    // Different holder cannot read receipt (unauthorized)
    await expect(verifierLeaseReceiptLookup(pg.ds, { op_id: "op_ack", holder: "worker-b" })).rejects.toMatchObject({ rc: 2, reason: "unauthorized" });

    // Instance retired → write replay refuses inactive
    pg.state.instances.get("vi_s2_1")!.state = "retired";
    await expect(verifierRunAccept(pg.ds, req)).rejects.toMatchObject({ rc: 2, reason: "inactive" });
  });

  it("C7: publish failure leaves run pending & recovers idempotently; missing/corrupt staged blob marks evidence_unavailable and recovers once bytes return; post-commit release failure sets cleanup_pending without rolling back run", async () => {
    const { dir, verifyRoot, ctx } = makeVerifyRoot();
    try {
      const reportFile = join(dir, "r.json");
      const rep = makeReport({ run_id: "run_pub_1" });
      writeFileSync(reportFile, JSON.stringify(rep));
      const pg = createMockPg();

      // 1. Injected publish failure + post-commit release failure (lease expired right before release)
      let failOnce = true;
      const res1 = await acceptAndPublishRun(verifyRoot, pg.ds, {
        instance_id: "vi_s2_1", holder: "worker-a", op_id: "op_pub_1", generation: "9007199254740993",
        attempt_id: "att_1", report_path: reportFile, spec_sha256: SPEC_SHA, release_op_id: "op_rel_1",
      }, ctx, {
        publish: {
          beforeWriteReport: () => {
            if (failOnce) {
              failOnce = false;
              // Simulate lease moving on before post-commit release too
              pg.state.leases.get("vi_s2_1")!.holder = "worker-other";
              throw new Error("ENOSPC simulated");
            }
          },
        },
      });
      expect(res1.run_id).toBe("run_pub_1");
      expect(res1.publish_state).toBe("pending");
      expect(res1.publish_error).toContain("ENOSPC");
      expect(res1.released).toBe(false);
      expect(res1.cleanup_pending).toBe(true);
      expect(pg.state.runs.get("run_pub_1")!.publish_state).toBe("pending");
      expect(existsSync(join(verifyRoot, "reports", "run_pub_1.json"))).toBe(false);

      // 2. Mismatched evidence_ref or unknown run_id refused BEFORE touching reports/
      await expect(publishAcceptedRun(verifyRoot, pg.ds, {
        instance_id: "vi_s2_1", run_id: "run_pub_1", evidence_ref: `sha256:${"f".repeat(64)}`, actor: "worker-a",
      })).rejects.toMatchObject({ rc: 2, reason: "conflict" });
      await expect(publishAcceptedRun(verifyRoot, pg.ds, {
        instance_id: "vi_s2_1", run_id: "run_unknown", actor: "worker-a",
      })).rejects.toMatchObject({ rc: 1, reason: "not_found" });
      expect(existsSync(join(verifyRoot, "reports", "run_pub_1.json"))).toBe(false);
      expect(existsSync(join(verifyRoot, "reports", "run_unknown.json"))).toBe(false);

      // 3. Idempotent publish recovery (reading authoritative evidence_ref from PG) → ready (never re-accepts run!)
      const rec = await publishAcceptedRun(verifyRoot, pg.ds, {
        instance_id: "vi_s2_1", run_id: "run_pub_1", actor: "worker-a",
      });
      expect(rec.publish_state).toBe("ready");
      expect(rec.changed).toBe(true);
      expect(existsSync(rec.report_path!)).toBe(true);
      const eventsAfterReady = pg.state.events.length;

      // Second publish is a no-op (changed: false, zero extra audit)
      const rec2 = await publishAcceptedRun(verifyRoot, pg.ds, {
        instance_id: "vi_s2_1", run_id: "run_pub_1", evidence_ref: res1.evidence_ref, actor: "worker-a",
      });
      expect(rec2.publish_state).toBe("ready");
      expect(rec2.changed).toBe(false);
      expect(pg.state.events.length).toBe(eventsAfterReady);

      // 4. Staged blob disappears → marks evidence_unavailable without creating fake navigation
      const sha = res1.evidence_ref.slice("sha256:".length);
      const savedBytes = readFileSync(blobPath(verifyRoot, sha));
      unlinkSync(blobPath(verifyRoot, sha));
      unlinkSync(join(verifyRoot, "reports", "run_pub_1.json"));
      const unavail = await publishAcceptedRun(verifyRoot, pg.ds, {
        instance_id: "vi_s2_1", run_id: "run_pub_1", evidence_ref: res1.evidence_ref, actor: "worker-a",
      });
      expect(unavail.publish_state).toBe("evidence_unavailable");
      expect(unavail.publish_error).toContain("missing");
      expect(pg.state.runs.get("run_pub_1")!.publish_state).toBe("evidence_unavailable");
      expect(existsSync(join(verifyRoot, "reports", "run_pub_1.json"))).toBe(false);

      // 4b. Corrupt staged blob on disk → still refused as evidence_unavailable (digest mismatch)
      writeFileSync(blobPath(verifyRoot, sha), Buffer.from("{\"tampered\":true}"));
      const corrupt = await publishAcceptedRun(verifyRoot, pg.ds, {
        instance_id: "vi_s2_1", run_id: "run_pub_1", evidence_ref: res1.evidence_ref, actor: "worker-a",
      });
      expect(corrupt.publish_state).toBe("evidence_unavailable");
      expect(corrupt.publish_error).toContain("digest mismatch");
      expect(existsSync(join(verifyRoot, "reports", "run_pub_1.json"))).toBe(false);

      // 5. Restore exact staged bytes → recovers back to ready
      writeFileSync(blobPath(verifyRoot, sha), savedBytes);
      const restored = await publishAcceptedRun(verifyRoot, pg.ds, {
        instance_id: "vi_s2_1", run_id: "run_pub_1", evidence_ref: res1.evidence_ref, actor: "worker-a",
      });
      expect(restored.publish_state).toBe("ready");
      expect(restored.changed).toBe(true);
      expect(existsSync(join(verifyRoot, "reports", "run_pub_1.json"))).toBe(true);

      // 6. V3: staged blob has matching SHA-256 & valid JSON, but invalid payload_sha256 inside report → evidence_unavailable
      const badPayloadRep = { ...makeReport({ run_id: "run_bad_ph" }), overall: "FAIL" };
      const stagedBadPh = putBlob(verifyRoot, Buffer.from(JSON.stringify(badPayloadRep)), "report.json", "application/json");
      pg.state.runs.set("run_bad_ph", { id: "run_bad_ph", instance_id: "vi_s2_1", mode: "s2", publish_state: "pending", evidence_ref: `sha256:${stagedBadPh.sha256}` });
      const badPhRes = await publishAcceptedRun(verifyRoot, pg.ds, { instance_id: "vi_s2_1", run_id: "run_bad_ph", actor: "worker-a" });
      expect(badPhRes.publish_state).toBe("evidence_unavailable");
      expect(badPhRes.publish_error).toContain("payload_sha256 invalid");
      expect(existsSync(join(verifyRoot, "reports", "run_bad_ph.json"))).toBe(false);

      // 7. Non-blocking resilience: PG error during publish inside acceptAndPublishRun still returns committed receipt + attempts release
      const pg2 = createMockPg();
      const rep2File = join(dir, "r2.json");
      writeFileSync(rep2File, JSON.stringify(makeReport({ run_id: "run_pub_pgerr" })));
      const origQuery = pg2.ds.query.bind(pg2.ds);
      (pg2.ds as any).query = async (sql: string, params?: any[]) => {
        if (sql.includes("SELECT id,instance_id,mode,publish_state,evidence_ref FROM verifier_runs")) {
          throw new Error("ECONNRESET during publish");
        }
        return origQuery(sql, params);
      };
      const resPgErr = await acceptAndPublishRun(verifyRoot, pg2.ds, {
        instance_id: "vi_s2_1", holder: "worker-a", op_id: "op_pgerr", generation: "9007199254740993",
        attempt_id: "att_1", report_path: rep2File, spec_sha256: SPEC_SHA, release_op_id: "op_rel_pgerr",
      }, ctx);
      expect(resPgErr.run_id).toBe("run_pub_pgerr");
      expect(resPgErr.publish_state).toBe("pending");
      expect(resPgErr.publish_error).toContain("ECONNRESET");
      expect(resPgErr.released).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  });
});
