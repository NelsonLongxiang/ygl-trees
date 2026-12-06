/**
 * #205 S3 (Slice 1) unit & CLI suite — read-only lifecycle patrol, owner active quota audit,
 * and deterministic retention keep-set planner (D3 policy, zero DB/filesystem writes).
 */
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { DB } from "../../../core/database/src/db";
import {
  IRREVERSIBLE_SHA_NOTE,
  planVerifierLifecyclePatrol,
  planVerifierRetention,
  S3_D3_DEFAULTS,
  scheduleSlaMs,
  type LifecycleInstanceRow,
  type LifecycleLeaseRow,
  type LifecycleRunRow,
} from "../../../research/pipeline/src/verifier-lifecycle";
import { instancePreflight } from "../src/verify-instance";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");

const dHex = (ch: string) => ch.repeat(64);
const NOW = "2026-12-10T12:00:00Z";

function makeInst(overrides: Partial<LifecycleInstanceRow> & { id: string }): LifecycleInstanceRow {
  return {
    kind: "pack",
    scope: "global",
    pack: "ygl-v-pr-gate",
    pack_version: "1.0.0",
    owner: "alice",
    schedule: "every:60m",
    state: "active",
    created: "2026-12-01T00:00:00Z",
    updated: "2026-12-01T00:00:00Z",
    last_run_id: null,
    last_verdict: null,
    last_judged_at: null,
    ...overrides,
  };
}

function makeRun(overrides: Partial<LifecycleRunRow> & { id: string; instance_id: string }): LifecycleRunRow {
  return {
    verdict: "PASS",
    judged_at: "2026-12-10T10:00:00Z",
    target_sha: dHex("1"),
    payload_sha256: dHex("2"),
    archive_sha256: "",
    created: "2026-12-10T10:00:00Z",
    mode: "s2",
    publish_state: "ready",
    evidence_ref: `sha256:${dHex("2")}`,
    ...overrides,
  };
}

describe("#205 S3 Slice 1 preflight & D3 defaults", () => {
  it("validates patrol & retention CLI preflight with zero I/O", () => {
    expect(instancePreflight(["patrol"], {})).toBeNull();
    expect(instancePreflight(["patrol"], { now: NOW, "draft-ttl-days": "7", "sla-multiplier": "3", "stale-days": "7", "orphan-grace-days": "7", quota: "50", "active-owner": ["alice", "bob"], scope: "global", owner: "alice" })).toBeNull();
    expect(instancePreflight(["retention"], {})).toBeNull();
    expect(instancePreflight(["retention"], { instance: "vi_1", "keep-last": "20", "release-run": ["run_1", "run_2"], scope: "global" })).toBeNull();

    // Invalid values refused
    expect(instancePreflight(["patrol"], { now: "2026-12-10" })).toMatch(/timezone|ISO/i);
    expect(instancePreflight(["patrol"], { quota: "0" })).toMatch(/--quota/);
    expect(instancePreflight(["patrol"], { "draft-ttl-days": "-1" })).toMatch(/--draft-ttl-days/);
    expect(instancePreflight(["patrol"], { "active-owner": "" })).toMatch(/--active-owner/);
    expect(instancePreflight(["retention"], { "keep-last": "0" })).toMatch(/--keep-last/);
    expect(instancePreflight(["retention"], { "release-run": "" })).toMatch(/--release-run/);
    // Stray cross-subcommand flags refused
    expect(instancePreflight(["patrol"], { "keep-last": "5" })).toMatch(/--keep-last does not apply/);
    expect(instancePreflight(["retention"], { quota: "5" })).toMatch(/--quota does not apply/);
    expect(instancePreflight(["list"], { quota: "5" })).toMatch(/--quota does not apply/);

    expect(S3_D3_DEFAULTS).toEqual({
      draft_ttl_days: 7,
      sla_multiplier: 3,
      default_stale_days: 7,
      orphan_grace_days: 7,
      keep_last: 20,
      owner_active_quota: 50,
    });
    expect(scheduleSlaMs("every:60m", 3, 7)).toBe(180 * 60_000);
    expect(scheduleSlaMs("manual", 3, 7)).toBe(7 * 86_400_000);
  });

  it.skipIf(!existsSync(BIN))("bundled CLI refuses invalid patrol/retention usage with rc 2 and creates zero files", () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const empty = mkdtempSync(join(ROOT, "tmp/s3-preflight-"));
    try {
      const env = { ...process.env, YGL_HOME: empty, YGL_DB_URL: "", YGL_PG_URL: "", YGL_NO_UPDATE_CHECK: "1" };
      const r1 = spawnSync(process.execPath, [BIN, "verify", "instance", "patrol", "--now", "not-iso", "--json"], { cwd: ROOT, encoding: "utf8", env });
      expect(r1.status).toBe(2);
      expect(JSON.parse(r1.stdout).error).toBeTruthy();
      const r2 = spawnSync(process.execPath, [BIN, "verify", "instance", "retention", "--keep-last", "0", "--json"], { cwd: ROOT, encoding: "utf8", env });
      expect(r2.status).toBe(2);
      expect(readdirSync(empty)).toEqual([]);
    } finally { rmSync(empty, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  });
});

describe("#205 S3 Slice 1 read-only lifecycle patrol & owner quota audit", () => {
  it("classifies expired draft, no-run SLA, overdue SLA, disappeared owner, stale grace, and live-lease guard cleanly", () => {
    const instances: LifecycleInstanceRow[] = [
      // Exact 7d boundary draft: NOT expired
      makeInst({ id: "vi_draft_exact", state: "draft", created: "2026-12-03T12:00:00Z" }),
      // 7d + 1s draft: expired_draft → archived
      makeInst({ id: "vi_draft_exp", state: "draft", created: "2026-12-03T11:59:59Z" }),
      // Expired draft with active live lease: flagged with blocked_by_lease=true
      makeInst({ id: "vi_draft_leased", state: "draft", created: "2026-12-01T00:00:00Z" }),
      // Active every:60m (SLA 180m), no runs, created 179m ago: healthy
      makeInst({ id: "vi_norun_ok", schedule: "every:60m", created: "2026-12-10T09:01:00Z" }),
      // Active every:60m (SLA 180m), no runs, created 181m ago: no_runs_over_sla → stale
      makeInst({ id: "vi_norun_late", schedule: "every:60m", created: "2026-12-10T08:59:00Z" }),
      // Active every:30m (SLA 90m), last run 89m ago: healthy
      makeInst({ id: "vi_run_ok", schedule: "every:30m", last_run_id: "run_1", last_judged_at: "2026-12-10T10:31:00Z" }),
      // Active every:30m (SLA 90m), last run 91m ago: run_overdue_sla → stale
      makeInst({ id: "vi_run_late", schedule: "every:30m", last_run_id: "run_2", last_judged_at: "2026-12-10T10:29:00Z" }),
      // Disappeared owner (not in active_owners): owner_gone → stale
      makeInst({ id: "vi_owner_gone", owner: "charlie", last_run_id: "run_3", last_judged_at: "2026-12-10T11:55:00Z" }),
      // Missing owner: missing_owner → stale
      makeInst({ id: "vi_owner_empty", owner: "", last_run_id: "run_4", last_judged_at: "2026-12-10T11:55:00Z" }),
      // Stale past 7d grace: stale_past_grace → orphaned
      makeInst({ id: "vi_stale_old", state: "stale", updated: "2026-12-03T11:59:59Z" }),
      // Retired instance: ignored
      makeInst({ id: "vi_retired", state: "retired", owner: "charlie", created: "2026-01-01T00:00:00Z" }),
    ];
    const leases: LifecycleLeaseRow[] = [
      { instance_id: "vi_draft_leased", holder: "node-a", expires_at: "2026-12-10T12:05:00Z", terminal_run_id: null },
    ];

    const plan = planVerifierLifecyclePatrol(instances, leases, {
      now: NOW,
      active_owners: ["alice", "bob"],
    });
    expect(plan.read_only).toBe(true);
    const byId = new Map(plan.findings.map((f) => [f.instance_id, f]));

    expect(byId.has("vi_draft_exact")).toBe(false);
    expect(byId.has("vi_norun_ok")).toBe(false);
    expect(byId.has("vi_run_ok")).toBe(false);
    expect(byId.has("vi_retired")).toBe(false);

    expect(byId.get("vi_draft_exp")).toMatchObject({ current_state: "draft", recommended_state: "archived", reason: "expired_draft", blocked_by_lease: false });
    expect(byId.get("vi_draft_leased")).toMatchObject({ recommended_state: "archived", reason: "expired_draft", active_lease_live: true, blocked_by_lease: true });
    expect(byId.get("vi_norun_late")).toMatchObject({ current_state: "active", recommended_state: "stale", reason: "no_runs_over_sla" });
    expect(byId.get("vi_run_late")).toMatchObject({ current_state: "active", recommended_state: "stale", reason: "run_overdue_sla" });
    expect(byId.get("vi_owner_gone")).toMatchObject({ current_state: "active", recommended_state: "stale", reason: "owner_gone" });
    expect(byId.get("vi_owner_empty")).toMatchObject({ current_state: "active", recommended_state: "stale", reason: "missing_owner" });
    expect(byId.get("vi_stale_old")).toMatchObject({ current_state: "stale", recommended_state: "orphaned", reason: "stale_past_grace" });
    expect(plan.summary.findings_total).toBe(7);
  });

  it("enforces owner active quota excluding drafts/retired and never undercounts under --scope filter", () => {
    const instances: LifecycleInstanceRow[] = [
      makeInst({ id: "vi_a1", owner: "alice", scope: "global", state: "active", created: "2026-12-01T00:00:00Z", last_judged_at: NOW }),
      makeInst({ id: "vi_a2", owner: "alice", scope: "alpha", state: "active", created: "2026-12-02T00:00:00Z", last_judged_at: NOW }),
      makeInst({ id: "vi_a3", owner: "alice", scope: "beta", state: "active", created: "2026-12-03T00:00:00Z", last_judged_at: NOW }),
      // Draft and retired MUST NOT count toward active quota (§9)
      makeInst({ id: "vi_a4_draft", owner: "alice", scope: "alpha", state: "draft", created: "2026-12-09T00:00:00Z" }),
      makeInst({ id: "vi_a5_ret", owner: "alice", scope: "alpha", state: "retired", created: "2026-12-01T00:00:00Z" }),
      makeInst({ id: "vi_b1", owner: "bob", scope: "alpha", state: "active", created: "2026-12-01T00:00:00Z", last_judged_at: NOW }),
      makeInst({ id: "vi_b2", owner: "bob", scope: "alpha", state: "active", created: "2026-12-02T00:00:00Z", last_judged_at: NOW }),
    ];

    const scoped = planVerifierLifecyclePatrol(instances, [], { now: NOW, owner_active_quota: 2, scope: "alpha" });
    const aliceQ = scoped.owner_quotas.find((q) => q.owner === "alice")!;
    const bobQ = scoped.owner_quotas.find((q) => q.owner === "bob")!;
    // Alice has 3 active globally (limit 2) → exceeded even under --scope alpha!
    expect(aliceQ).toMatchObject({ active_count: 3, limit: 2, exceeded: true, excess: 1, oldest_excess_ids: ["vi_a1"] });
    // Bob has exactly 2 (at limit, NOT exceeded)
    expect(bobQ).toMatchObject({ active_count: 2, limit: 2, exceeded: false, excess: 0, oldest_excess_ids: [] });
    expect(scoped.summary.quota_exceeded_owners).toBe(1);
  });
});

describe("#205 S3 Slice 1 deterministic retention keep-set planner", () => {
  it("preserves recent K, both sides of verdict flips, release/last_run_id, pending_recovery, and cross-instance shared_ref digests", () => {
    const sharedDigest = dHex("c");
    const uniquePruneDigest = dHex("d");
    const inst1 = makeInst({ id: "vi_1", scope: "alpha", last_run_id: "run_6" });
    const inst2 = makeInst({ id: "vi_2", scope: "beta", last_run_id: "run_other_1" });

    // Chronological newest→oldest for vi_1:
    // run_6 (PASS, recent + release/last_run_id)
    // run_5 (PASS, recent)
    // run_4 (PASS, prune candidate — uniquePruneDigest)
    // run_3 (PASS, flip with run_2!)
    // run_2 (FAIL, flip with run_3 + run_1!)
    // run_1 (PASS, flip with run_2!)
    // run_0 (PASS, prune candidate — shares sharedDigest with inst2's kept run!)
    // run_pending (PASS, publish_state=pending → pending_recovery!)
    // run_rel (PASS, explicitly pinned via --release-run → release!)
    // run_term (PASS, referenced by verifier_leases.terminal_run_id → pending_recovery!)
    const runs: LifecycleRunRow[] = [
      makeRun({ id: "run_6", instance_id: "vi_1", verdict: "PASS", judged_at: "2026-12-10T10:06:00Z", payload_sha256: dHex("6"), evidence_ref: `sha256:${dHex("6")}` }),
      makeRun({ id: "run_5", instance_id: "vi_1", verdict: "PASS", judged_at: "2026-12-10T10:05:00Z", payload_sha256: dHex("5"), evidence_ref: `sha256:${dHex("5")}` }),
      makeRun({ id: "run_4", instance_id: "vi_1", verdict: "PASS", judged_at: "2026-12-10T10:04:00Z", payload_sha256: uniquePruneDigest, evidence_ref: `sha256:${uniquePruneDigest}` }),
      makeRun({ id: "run_3", instance_id: "vi_1", verdict: "PASS", judged_at: "2026-12-10T10:03:00Z", payload_sha256: dHex("3"), evidence_ref: `sha256:${dHex("3")}` }),
      makeRun({ id: "run_2", instance_id: "vi_1", verdict: "FAIL", judged_at: "2026-12-10T10:02:00Z", payload_sha256: dHex("2"), evidence_ref: `sha256:${dHex("2")}` }),
      makeRun({ id: "run_1", instance_id: "vi_1", verdict: "PASS", judged_at: "2026-12-10T10:01:00Z", payload_sha256: dHex("1"), evidence_ref: `sha256:${dHex("1")}` }),
      makeRun({ id: "run_0", instance_id: "vi_1", verdict: "PASS", judged_at: "2026-12-10T10:00:00Z", payload_sha256: sharedDigest, evidence_ref: `sha256:${sharedDigest}` }),
      makeRun({ id: "run_pending", instance_id: "vi_1", verdict: "PASS", judged_at: "2026-12-10T09:59:00Z", publish_state: "pending", payload_sha256: dHex("7"), evidence_ref: `sha256:${dHex("7")}` }),
      makeRun({ id: "run_rel", instance_id: "vi_1", verdict: "PASS", judged_at: "2026-12-10T09:58:00Z", payload_sha256: dHex("8"), evidence_ref: `sha256:${dHex("8")}` }),
      makeRun({ id: "run_term", instance_id: "vi_1", verdict: "PASS", judged_at: "2026-12-10T09:57:00Z", payload_sha256: dHex("9"), evidence_ref: `sha256:${dHex("9")}` }),
      // inst2 kept run shares sharedDigest with vi_1's pruned run_0!
      makeRun({ id: "run_other_1", instance_id: "vi_2", verdict: "PASS", judged_at: "2026-12-10T11:00:00Z", payload_sha256: sharedDigest, evidence_ref: `sha256:${sharedDigest}` }),
    ];
    const leases: LifecycleLeaseRow[] = [
      { instance_id: "vi_1", holder: "node-a", expires_at: "2026-12-10T13:00:00Z", terminal_run_id: "run_term" },
    ];

    // Filter output to ONLY vi_1 — cross-instance sharedDigest from vi_2 MUST STILL be protected!
    const plan = planVerifierRetention([inst1, inst2], runs, leases, {
      keep_last: 2,
      release_run_ids: ["run_rel"],
      instance_id: "vi_1",
    });

    expect(plan.read_only).toBe(true);
    expect(plan.irreversible_note).toBe(IRREVERSIBLE_SHA_NOTE);
    expect(plan.instances).toHaveLength(1);
    const byRun = new Map(plan.instances[0].runs.map((r) => [r.run_id, r]));

    expect(byRun.get("run_6")).toMatchObject({ action: "keep", reasons: ["recent", "release"] });
    expect(byRun.get("run_5")).toMatchObject({ action: "keep", reasons: ["recent"] });
    expect(byRun.get("run_3")).toMatchObject({ action: "keep", reasons: ["flip"] });
    expect(byRun.get("run_2")).toMatchObject({ action: "keep", reasons: ["flip"] });
    expect(byRun.get("run_1")).toMatchObject({ action: "keep", reasons: ["flip"] });
    expect(byRun.get("run_pending")).toMatchObject({ action: "keep", reasons: ["pending_recovery"] });
    expect(byRun.get("run_rel")).toMatchObject({ action: "keep", reasons: ["release"] });
    expect(byRun.get("run_term")).toMatchObject({ action: "keep", reasons: ["pending_recovery"] });

    // Pruned run_4 has uniquePruneDigest → reclaimable
    expect(byRun.get("run_4")).toMatchObject({
      action: "prune_to_sha_pointer",
      reasons: [],
      shared_digests_protected: [],
      reclaimable_digests: [`sha256:${uniquePruneDigest}`],
    });
    // Pruned run_0 shares sharedDigest with kept vi_2/run_other_1 → protected, NOT reclaimable!
    expect(byRun.get("run_0")).toMatchObject({
      action: "prune_to_sha_pointer",
      reasons: [],
      shared_digests_protected: [`sha256:${sharedDigest}`],
      reclaimable_digests: [],
    });
    expect(plan.reclaimable_digests).toEqual([`sha256:${uniquePruneDigest}`]);
    expect(plan.shared_digests_protected).toEqual([`sha256:${sharedDigest}`]);

    // Deterministic plan_sha256 regardless of input row ordering
    const reversed = planVerifierRetention([inst2, inst1], [...runs].reverse(), leases, {
      keep_last: 2,
      release_run_ids: ["run_rel"],
      instance_id: "vi_1",
    });
    expect(reversed.plan_sha256).toBe(plan.plan_sha256);
  });
});

describe("#205 S3 Slice 1 bundled CLI E2E on real SQLite (read-only guarantee)", () => {
  it.skipIf(!existsSync(BIN))("runs verify instance patrol & retention on SQLite with zero DB writes", () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const home = mkdtempSync(join(ROOT, "tmp/s3-cli-e2e-"));
    try {
      const dbPath = join(home, "ygl-trees.db");
      const db = new DB(dbPath);
      const sharedSha = dHex("e");
      const pruneSha = dHex("f");
      db.run(
        `INSERT INTO verifier_instances(id,identity_sha256,kind,pack,pack_version,binding,owner,schedule,state,note,created,updated,incarnation,binding_rev)
         VALUES
           ('vi_d1',?, 'pack','ygl-v-pr-gate','1.0.0','{"target":"git:o/r","rev":"main","params":{}}','alice','every:60m','draft','','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z','inc1',1),
           ('vi_a1',?, 'pack','ygl-v-pr-gate','1.0.0','{"target":"git:o/r2","rev":"main","params":{}}','alice','every:60m','active','','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z','inc2',1),
           ('vi_a2',?, 'pack','ygl-v-release-audit','1.0.0','{"target":"git:o/r3","rev":"main","params":{}}','ghost','every:60m','active','','2026-12-10T11:30:00Z','2026-12-10T11:30:00Z','inc3',1)`,
        [dHex("a"), dHex("b"), dHex("c")]
      );
      db.run(
        `INSERT INTO verifier_runs(id,instance_id,verdict,judged_at,target_sha,payload_sha256,archive_sha256,executor,engine_version,created,mode,publish_state,evidence_ref)
         VALUES
           ('run_c', 'vi_a1','PASS','2026-12-10T11:30:00Z',?,?, '','node-a','0.130.0','2026-12-10T11:30:00Z','s2','ready',?),
           ('run_b', 'vi_a1','PASS','2026-12-10T10:30:00Z',?,?, '','node-a','0.130.0','2026-12-10T10:30:00Z','s2','ready',?),
           ('run_a', 'vi_a1','PASS','2026-12-10T09:30:00Z',?,?, '','node-a','0.130.0','2026-12-10T09:30:00Z','s2','ready',?),
           ('run_other','vi_a2','PASS','2026-12-10T11:45:00Z',?,?, '','node-a','0.130.0','2026-12-10T11:45:00Z','s2','ready',?)`,
        [dHex("1"), dHex("1"), `sha256:${dHex("1")}`, pruneSha, pruneSha, `sha256:${pruneSha}`, sharedSha, sharedSha, `sha256:${sharedSha}`, sharedSha, sharedSha, `sha256:${sharedSha}`]
      );
      const nonCmdEventsBefore = (db.get(`SELECT COUNT(*) AS n FROM events WHERE kind != 'cmd.run'`) as any).n;
      const statesBefore = db.all(`SELECT id,state,updated FROM verifier_instances ORDER BY id`);
      const runsBefore = db.all(`SELECT id,publish_state,verdict FROM verifier_runs ORDER BY id`);
      db.close();

      const env = { ...process.env, YGL_HOME: home, YGL_DB_URL: "", YGL_PG_URL: "", YGL_NO_UPDATE_CHECK: "1" };
      const p1 = spawnSync(process.execPath, [BIN, "verify", "instance", "patrol", "--now", NOW, "--active-owner", "alice", "--quota", "1", "--json"], { cwd: ROOT, encoding: "utf8", env });
      expect(p1.status).toBe(0);
      const patrolOut = JSON.parse(p1.stdout);
      expect(patrolOut.read_only).toBe(true);
      expect(patrolOut.findings.map((f: any) => [f.instance_id, f.reason, f.recommended_state])).toEqual([
        ["vi_a2", "owner_gone", "stale"],
        ["vi_d1", "expired_draft", "archived"],
      ]);

      const p2 = spawnSync(process.execPath, [BIN, "verify", "instance", "retention", "--instance", "vi_a1", "--keep-last", "1", "--json"], { cwd: ROOT, encoding: "utf8", env });
      expect(p2.status).toBe(0);
      const retOut = JSON.parse(p2.stdout);
      expect(retOut.read_only).toBe(true);
      expect(retOut.summary).toMatchObject({ instances_planned: 1, runs_total: 3, keep_total: 1, prune_total: 2, shared_digests_protected_total: 1, reclaimable_digests_total: 1 });
      expect(retOut.reclaimable_digests).toEqual([`sha256:${pruneSha}`]);
      expect(retOut.shared_digests_protected).toEqual([`sha256:${sharedSha}`]);

      // Human output smoke check
      const p3 = spawnSync(process.execPath, [BIN, "verify", "instance", "patrol", "--now", NOW], { cwd: ROOT, encoding: "utf8", env });
      expect(p3.status).toBe(0);
      expect(p3.stdout).toMatch(/read-only/);

      // Prove ZERO registry/domain mutations occurred (only cmd.run telemetry allowed; zero instance/run state changes)
      const dbAfter = new DB(dbPath);
      try {
        expect((dbAfter.get(`SELECT COUNT(*) AS n FROM events WHERE kind != 'cmd.run'`) as any).n).toBe(nonCmdEventsBefore);
        expect(dbAfter.all(`SELECT id,state,updated FROM verifier_instances ORDER BY id`)).toEqual(statesBefore);
        expect(dbAfter.all(`SELECT id,publish_state,verdict FROM verifier_runs ORDER BY id`)).toEqual(runsBefore);
      } finally { dbAfter.close(); }
    } finally { rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  });
});
