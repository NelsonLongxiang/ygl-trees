/**
 * #205 S3 (Slice 2) unit & CLI suite — approved lifecycle state transitions,
 * D3 owner active quota enforcement, patrol --apply, and persisted keep-set
 * irreversible byte reclamation.
 */
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DB } from "../../../core/database/src/db";
import { createWorkspaceOrm } from "../../../../apps/cli/src/workspace-orm";
import { blobPath, putBlob } from "../src/blob-store";
import { instancePreflight } from "../src/verify-instance";
import {
  applyVerifierLifecyclePatrol,
  verifierInstanceCreateWithQuota,
  verifierInstanceTransition,
} from "../../../research/pipeline/src/verifier-lifecycle-apply";
import { planVerifierLifecyclePatrol, planVerifierRetention } from "../../../research/pipeline/src/verifier-lifecycle";
import { applyVerifierRetention } from "../src/verify-lifecycle-fs";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");
const NOW = "2026-12-10T12:00:00Z";
const dHex = (ch: string) => ch.repeat(64);

describe("#205 S3 Slice 2 preflight & CLI usage guards", () => {
  it("validates state, patrol --apply, retention --persist/--apply/--plan-sha and create --quota with zero I/O", () => {
    expect(instancePreflight(["state", "vi_1"], { to: "active", reason: "promoted" })).toBeNull();
    expect(instancePreflight(["state", "vi_1"], { to: "active", reason: "reassigned", owner: "pool", quota: "10" })).toBeNull();
    expect(instancePreflight(["create"], { pack: "ygl-v-pr-gate@1.0.0", target: "git:o/r", owner: "alice", quota: "25" })).toBeNull();
    expect(instancePreflight(["patrol"], { apply: true, now: NOW })).toBeNull();
    expect(instancePreflight(["retention"], { persist: true })).toBeNull();
    expect(instancePreflight(["retention"], { apply: true, "plan-sha": dHex("a") })).toBeNull();

    expect(instancePreflight(["state", "vi_1"], { to: "bogus", reason: "x" })).toMatch(/--to must be one of/);
    expect(instancePreflight(["state", "vi_1"], { to: "active" })).toMatch(/--reason/);
    expect(instancePreflight(["create"], { pack: "ygl-v-pr-gate@1.0.0", target: "git:o/r", owner: "alice", quota: "0" })).toMatch(/--quota/);
    expect(instancePreflight(["patrol"], { apply: "yes" })).toMatch(/--apply takes no value/);
    expect(instancePreflight(["retention"], { apply: true })).toMatch(/--plan-sha/);
    expect(instancePreflight(["retention"], { "plan-sha": dHex("a") })).toMatch(/only applies with --apply/);
    expect(instancePreflight(["retention"], { persist: true, apply: true, "plan-sha": dHex("a") })).toMatch(/mutually exclusive/);
  });

  it.skipIf(!existsSync(BIN))("bundled CLI refuses invalid S3 apply flags with rc 2 and creates zero files", () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const empty = mkdtempSync(join(ROOT, "tmp/s3-apply-pre-"));
    try {
      const env = { ...process.env, YGL_HOME: empty, YGL_DB_URL: "", YGL_PG_URL: "", YGL_NO_UPDATE_CHECK: "1" };
      const r1 = spawnSync(process.execPath, [BIN, "verify", "instance", "retention", "--apply", "--json"], { cwd: ROOT, encoding: "utf8", env });
      expect(r1.status).toBe(2);
      const r2 = spawnSync(process.execPath, [BIN, "verify", "instance", "state", "vi_1", "--to", "invalid", "--reason", "x", "--json"], { cwd: ROOT, encoding: "utf8", env });
      expect(r2.status).toBe(2);
      expect(readdirSync(empty)).toEqual([]);
    } finally { rmSync(empty, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  });
});

describe("#205 S3 Slice 2 state machine, live-lease archive guard & owner active quota", () => {
  it("enforces state transition matrix, idempotency, concurrency expected_state, and live-lease archive guard", async () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const dir = mkdtempSync(join(ROOT, "tmp/s3-sm-"));
    try {
      const file = join(dir, "w.db");
      const db = new DB(file);
      db.run(
        `INSERT INTO verifier_instances(id,identity_sha256,kind,pack,pack_version,binding,owner,schedule,state,note,created,updated,incarnation,binding_rev)
         VALUES
           ('vi_sm',?, 'pack','ygl-v-pr-gate','1.0.0','{"target":"git:o/r","rev":"main","params":{}}','alice','every:60m','draft','','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z','inc1',1),
           ('vi_leased',?, 'pack','ygl-v-pr-gate','1.0.0','{"target":"git:o/r2","rev":"main","params":{}}','alice','every:60m','draft','','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z','inc2',1)`,
        [dHex("1"), dHex("2")]
      );
      db.run(
        `INSERT INTO verifier_leases(instance_id,generation,holder,attempt_id,expires_at,claimed_at,claim_op_id,terminal_run_id,updated)
         VALUES('vi_leased',1,'node-a','att1','2026-12-10T13:00:00Z','2026-12-10T11:55:00Z','op1',NULL,'2026-12-10T11:55:00Z')`
      );
      db.close();

      const owner = createWorkspaceOrm({ dialect: "sqlite", file });
      try {
        const ds = await owner.getOrm(file);
        // Invalid transition draft → graduated refused (rc=2)
        await expect(verifierInstanceTransition(ds, { id: "vi_sm", to: "graduated", reason: "skip" }))
          .rejects.toMatchObject({ rc: 2, reason: "invalid_transition" });
        // Expected-state mismatch refused (rc=2)
        await expect(verifierInstanceTransition(ds, { id: "vi_sm", to: "active", reason: "promote", expected_state: "stale" }))
          .rejects.toMatchObject({ rc: 2, reason: "state_conflict" });

        // Valid full lifecycle path: draft → active → graduated → stale → orphaned → active (new owner) → retired → archived
        const t1 = await verifierInstanceTransition(ds, { id: "vi_sm", to: "active", reason: "promote" });
        expect(t1).toMatchObject({ previous_state: "draft", state: "active", changed: true, duplicate: false });
        // Same-state idempotent no-op
        const dup = await verifierInstanceTransition(ds, { id: "vi_sm", to: "active", reason: "promote" });
        expect(dup).toMatchObject({ state: "active", changed: false, duplicate: true });

        await verifierInstanceTransition(ds, { id: "vi_sm", to: "graduated", reason: "stable" });
        await verifierInstanceTransition(ds, { id: "vi_sm", to: "stale", reason: "overdue" });
        await verifierInstanceTransition(ds, { id: "vi_sm", to: "orphaned", reason: "grace_expired" });
        const reassigned = await verifierInstanceTransition(ds, { id: "vi_sm", to: "active", owner: "pool-a", reason: "reassigned" });
        expect(reassigned.row.owner).toBe("pool-a");
        expect(Number(reassigned.row.binding_rev)).toBe(2);
        await verifierInstanceTransition(ds, { id: "vi_sm", to: "retired", reason: "done" });
        await verifierInstanceTransition(ds, { id: "vi_sm", to: "archived", reason: "retention_done" });

        // Archived is terminal: zero outbound transitions
        await expect(verifierInstanceTransition(ds, { id: "vi_sm", to: "active", reason: "reopen" }))
          .rejects.toMatchObject({ rc: 2, reason: "invalid_transition" });

        // Live lease blocks draft → archived
        await expect(verifierInstanceTransition(ds, { id: "vi_leased", to: "archived", reason: "expired_draft", now: NOW }))
          .rejects.toMatchObject({ rc: 2, reason: "lease_active" });
        // Once lease expired (now > expires_at), archive succeeds
        const arch = await verifierInstanceTransition(ds, { id: "vi_leased", to: "archived", reason: "expired_draft", now: "2026-12-10T13:01:00Z" });
        expect(arch.state).toBe("archived");
      } finally { await owner.close(); }
    } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  });

  it("enforces owner active quota on create & draft→active promotion (rc=1 naming oldest active), exempts drafts & duplicates", async () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const dir = mkdtempSync(join(ROOT, "tmp/s3-quota-"));
    try {
      const file = join(dir, "w.db");
      const db = new DB(file); db.close();
      const owner = createWorkspaceOrm({ dialect: "sqlite", file });
      try {
        const ds = await owner.getOrm(file);
        const mk = (id: string, sha: string, state: string, ownerName = "alice") => ({
          id, identity_sha256: sha, kind: "pack", pack: "ygl-v-pr-gate", pack_version: "1.0.0",
          binding: `{"target":"git:o/${id}","rev":"main","params":{}}`, owner: ownerName, schedule: "every:60m", state,
        });

        await verifierInstanceCreateWithQuota(ds, mk("vi_1", dHex("1"), "active"), { owner_active_quota: 2 });
        await verifierInstanceCreateWithQuota(ds, mk("vi_2", dHex("2"), "active"), { owner_active_quota: 2 });

        // 3rd active instance refused with rc=1 naming oldest active instances
        await expect(verifierInstanceCreateWithQuota(ds, mk("vi_3", dHex("3"), "active"), { owner_active_quota: 2 }))
          .rejects.toMatchObject({ rc: 1, reason: "quota_exceeded", details: { owner: "alice", active_count: 2, limit: 2, retire_candidates: ["vi_1", "vi_2"] } });

        // Duplicate same-owner update of existing active instance is NOT blocked
        const dup = await verifierInstanceCreateWithQuota(ds, { ...mk("vi_1", dHex("1"), "active"), schedule: "every:30m" }, { owner_active_quota: 2 });
        expect(dup.dup).toBe(true);
        expect(dup.updated).toEqual(["schedule"]);

        // Draft creation is NEVER blocked by active quota (§9)
        const draft = await verifierInstanceCreateWithQuota(ds, mk("vi_draft", dHex("4"), "draft"), { owner_active_quota: 2 });
        expect(draft.row.state).toBe("draft");

        // Promoting draft → active while at quota IS blocked (rc=1)
        await expect(verifierInstanceTransition(ds, { id: "vi_draft", to: "active", reason: "promote", owner_active_quota: 2 }))
          .rejects.toMatchObject({ rc: 1, reason: "quota_exceeded" });

        // Retire vi_1 → active count drops to 1 → promoting vi_draft now succeeds!
        await verifierInstanceTransition(ds, { id: "vi_1", to: "retired", reason: "free_quota" });
        const promoted = await verifierInstanceTransition(ds, { id: "vi_draft", to: "active", reason: "promote", owner_active_quota: 2 });
        expect(promoted.state).toBe("active");

        // Reassigning another owner's active instance to at-quota alice IS blocked
        await verifierInstanceCreateWithQuota(ds, mk("vi_bob", dHex("5"), "active", "bob"), { owner_active_quota: 2 });
        await expect(verifierInstanceCreateWithQuota(ds, mk("vi_bob", dHex("5"), "active", "alice"), { owner_active_quota: 2 }))
          .rejects.toMatchObject({ rc: 1, reason: "quota_exceeded" });
      } finally { await owner.close(); }
    } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  });

  it("applyVerifierRetention enforces plan_sha256 match, persists plan before deletion, marks publish_state='reclaimed' (not pending_recovery on re-plan), deletes pruned reports, and protects shared digests", async () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const dir = mkdtempSync(join(ROOT, "tmp/s3-fs-unit-"));
    try {
      const verifyRoot = join(dir, "verify");
      mkdirSync(join(verifyRoot, "reports"), { recursive: true });
      const bKeep = putBlob(verifyRoot, Buffer.from('{"k":1}'), "r.json");
      const bUniq = putBlob(verifyRoot, Buffer.from('{"u":2}'), "r.json");
      const bShared = putBlob(verifyRoot, Buffer.from('{"s":3}'), "r.json");
      const bUnavail = putBlob(verifyRoot, Buffer.from('{"e":4}'), "r.json");
      writeFileSync(join(verifyRoot, "reports", "r_keep.json"), '{"k":1}');
      writeFileSync(join(verifyRoot, "reports", "r_uniq.json"), '{"u":2}');
      writeFileSync(join(verifyRoot, "reports", "r_sh.json"), '{"s":3}');
      writeFileSync(join(verifyRoot, "reports", "r_unavail.json"), '{"e":4}');

      const file = join(dir, "w.db");
      const db = new DB(file);
      db.run(
        `INSERT INTO verifier_instances(id,identity_sha256,kind,pack,pack_version,binding,owner,schedule,state,note,created,updated,incarnation,binding_rev)
         VALUES
           ('vi_1',?, 'pack','ygl-v-pr-gate','1.0.0','{"target":"git:o/r1","rev":"main","params":{}}','alice','every:60m','active','','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z','inc1',1),
           ('vi_2',?, 'pack','ygl-v-pr-gate','1.0.0','{"target":"git:o/r2","rev":"main","params":{}}','alice','every:60m','active','','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z','inc2',1)`,
        [dHex("a"), dHex("b")]
      );
      const insRun = `INSERT INTO verifier_runs(id,instance_id,verdict,judged_at,target_sha,payload_sha256,archive_sha256,executor,engine_version,created,mode,publish_state,evidence_ref) VALUES(?,?,?,?,?,?,'','n','0.130.0',?,'s2',?,?)`;
      db.run(insRun, ["r_keep", "vi_1", "PASS", "2026-12-10T10:03:00Z", dHex("1"), bKeep.sha256, "2026-12-10T10:03:00Z", "ready", `sha256:${bKeep.sha256}`]);
      db.run(insRun, ["r_uniq", "vi_1", "PASS", "2026-12-10T10:02:00Z", dHex("1"), bUniq.sha256, "2026-12-10T10:02:00Z", "ready", `sha256:${bUniq.sha256}`]);
      db.run(insRun, ["r_sh", "vi_1", "PASS", "2026-12-10T10:01:00Z", dHex("1"), bShared.sha256, "2026-12-10T10:01:00Z", "ready", `sha256:${bShared.sha256}`]);
      db.run(insRun, ["r_unavail", "vi_1", "PASS", "2026-12-10T10:00:00Z", dHex("1"), bUnavail.sha256, "2026-12-10T10:00:00Z", "evidence_unavailable", `sha256:${bUnavail.sha256}`]);
      db.run(insRun, ["r_other", "vi_2", "PASS", "2026-12-10T10:05:00Z", dHex("1"), bShared.sha256, "2026-12-10T10:05:00Z", "ready", `sha256:${bShared.sha256}`]);
      db.run(insRun, ["r_other_old", "vi_2", "PASS", "2026-12-10T10:04:00Z", dHex("1"), bUniq.sha256, "2026-12-10T10:04:00Z", "ready", `sha256:${bUniq.sha256}`]);
      db.close();

      const insts = [
        { id: "vi_1", kind: "pack", scope: "global", pack: "ygl-v-pr-gate", pack_version: "1.0.0", owner: "alice", schedule: "every:60m", state: "active", created: NOW, updated: NOW, last_run_id: "r_keep", last_verdict: "PASS", last_judged_at: "2026-12-10T10:03:00Z" },
        { id: "vi_2", kind: "pack", scope: "global", pack: "ygl-v-pr-gate", pack_version: "1.0.0", owner: "alice", schedule: "every:60m", state: "active", created: NOW, updated: NOW, last_run_id: "r_other", last_verdict: "PASS", last_judged_at: "2026-12-10T10:05:00Z" },
      ];
      const loadRuns = () => {
        const d = new DB(file);
        try { return d.all(`SELECT id,instance_id,verdict,judged_at,target_sha,payload_sha256,archive_sha256,created,mode,publish_state,evidence_ref FROM verifier_runs`) as any[]; }
        finally { d.close(); }
      };

      const plan1 = planVerifierRetention(insts, loadRuns(), [], { keep_last: 1, instance_id: "vi_1" });

      const owner = createWorkspaceOrm({ dialect: "sqlite", file });
      try {
        const ds = await owner.getOrm(file);
        await expect(applyVerifierRetention(verifyRoot, ds, plan1, { expected_plan_sha256: dHex("0") }))
          .rejects.toMatchObject({ rc: 2, reason: "plan_mismatch" });
        expect(existsSync(blobPath(verifyRoot, bUniq.sha256))).toBe(true);
        expect(existsSync(join(verifyRoot, "reports", "r_uniq.json"))).toBe(true);

        const res = await applyVerifierRetention(verifyRoot, ds, plan1, { expected_plan_sha256: plan1.plan_sha256 });
        expect(existsSync(res.plan_path)).toBe(true);
        expect(res.updated_db_runs).toBe(2);
        // Pruned reports & unshared blobs deleted (kills R5); kept & shared blobs preserved
        expect(existsSync(join(verifyRoot, "reports", "r_uniq.json"))).toBe(false);
        expect(existsSync(join(verifyRoot, "reports", "r_sh.json"))).toBe(false);
        expect(existsSync(join(verifyRoot, "reports", "r_keep.json"))).toBe(true);
        expect(existsSync(join(verifyRoot, "reports", "r_unavail.json"))).toBe(true);
        expect(existsSync(blobPath(verifyRoot, bUniq.sha256))).toBe(false);
        expect(existsSync(blobPath(verifyRoot, bShared.sha256))).toBe(true);
        expect(existsSync(blobPath(verifyRoot, bKeep.sha256))).toBe(true);
        expect(existsSync(blobPath(verifyRoot, bUnavail.sha256))).toBe(true);
      } finally { await owner.close(); }

      // Verify DB publish_state='reclaimed' + audit event written (kills R3)
      const dbCheck = new DB(file);
      try {
        const rows = dbCheck.all(`SELECT id,publish_state FROM verifier_runs`) as Array<{ id: string; publish_state: string }>;
        const stateById = new Map(rows.map((r) => [r.id, r.publish_state]));
        expect(stateById.get("r_uniq")).toBe("reclaimed");
        expect(stateById.get("r_sh")).toBe("reclaimed");
        expect(stateById.get("r_keep")).toBe("ready");
        expect(stateById.get("r_unavail")).toBe("evidence_unavailable");
        const auditRows = dbCheck.all(`SELECT kind FROM events WHERE kind='verifier.retention.apply'`);
        expect(auditRows.length).toBe(1);
      } finally { dbCheck.close(); }

      // Second planning pass from DB: reclaimed runs stay action='reclaimed' (NEVER flipped back to keep/pending_recovery),
      // evidence_unavailable stays keep (pending_recovery), and reclaimed r_uniq does NOT falsely protect bUniq on vi_2!
      const plan2 = planVerifierRetention(insts, loadRuns(), [], { keep_last: 1 });
      const vi1Plan = plan2.instances.find((i) => i.instance_id === "vi_1")!;
      const vi2Plan = plan2.instances.find((i) => i.instance_id === "vi_2")!;
      const byRun1 = new Map(vi1Plan.runs.map((r) => [r.run_id, r]));
      expect(byRun1.get("r_uniq")).toMatchObject({ action: "reclaimed", reasons: [], publish_state: "reclaimed" });
      expect(byRun1.get("r_sh")).toMatchObject({ action: "reclaimed", reasons: [], publish_state: "reclaimed" });
      expect(byRun1.get("r_keep")).toMatchObject({ action: "keep", reasons: ["recent", "release"] });
      expect(byRun1.get("r_unavail")).toMatchObject({ action: "keep", reasons: ["pending_recovery"] });
      expect(vi1Plan).toMatchObject({ keep_count: 2, prune_count: 0, reclaimed_count: 2 });
      // vi_2's pruned r_other_old shares bUniq with reclaimed r_uniq → MUST stay reclaimable, NOT protected!
      const rOtherOld = vi2Plan.runs.find((r) => r.run_id === "r_other_old")!;
      expect(rOtherOld.action).toBe("prune_to_sha_pointer");
      expect(rOtherOld.reclaimable_digests).toEqual([`sha256:${bUniq.sha256}`]);
      expect(rOtherOld.shared_digests_protected).toEqual([]);

      // Even if keep_last increases later (e.g. 10), already-reclaimed r_uniq cannot re-enter globalKeptDigests
      const planWide = planVerifierRetention(insts, loadRuns(), [], { keep_last: 10, instance_id: "vi_2" });
      expect(planWide.instances[0].runs.find((r) => r.run_id === "r_other_old")!.action).toBe("keep");
      const planWideSplit = planVerifierRetention(
        insts,
        [...loadRuns(), { id: "r_vi2_extra", instance_id: "vi_2", verdict: "PASS", judged_at: "2026-12-10T10:06:00Z", target_sha: dHex("1"), payload_sha256: bKeep.sha256, archive_sha256: "", created: NOW, mode: "s2", publish_state: "ready", evidence_ref: `sha256:${bKeep.sha256}` }],
        [],
        { keep_last: 2, instance_id: "vi_2" }
      );
      expect(planWideSplit.instances[0].runs.find((r) => r.run_id === "r_other_old")!.reclaimable_digests).toEqual([`sha256:${bUniq.sha256}`]);
    } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  });
});

describe("#205 S3 Slice 2 bundled CLI E2E — patrol --apply, create --quota, and persisted keep-set reclamation", () => {
  it.skipIf(!existsSync(BIN))("applies patrol transitions (skipping live-leased drafts) and rejects over-quota CLI create with rc 1", () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const home = mkdtempSync(join(ROOT, "tmp/s3-cli-patrol-"));
    try {
      const dbPath = join(home, "ygl-trees.db");
      const db = new DB(dbPath);
      db.run(
        `INSERT INTO verifier_instances(id,identity_sha256,kind,pack,pack_version,binding,owner,schedule,state,note,created,updated,incarnation,binding_rev)
         VALUES
           ('vi_exp_draft',?, 'pack','ygl-v-pr-gate','1.0.0','{"target":"git:o/r1","rev":"main","params":{}}','alice','every:60m','draft','','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z','inc1',1),
           ('vi_leased_draft',?, 'pack','ygl-v-pr-gate','1.0.0','{"target":"git:o/r2","rev":"main","params":{}}','alice','every:60m','draft','','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z','inc2',1),
           ('vi_norun',?, 'pack','ygl-v-pr-gate','1.0.0','{"target":"git:o/r3","rev":"main","params":{}}','alice','every:60m','active','','2026-12-10T08:00:00Z','2026-12-10T08:00:00Z','inc3',1),
           ('vi_gone',?, 'pack','ygl-v-pr-gate','1.0.0','{"target":"git:o/r4","rev":"main","params":{}}','ghost','every:60m','active','','2026-12-10T11:30:00Z','2026-12-10T11:30:00Z','inc4',1),
           ('vi_healthy',?, 'pack','ygl-v-pr-gate','1.0.0','{"target":"git:o/r5","rev":"main","params":{}}','alice','every:60m','active','','2026-12-10T11:30:00Z','2026-12-10T11:30:00Z','inc5',1)`,
        [dHex("1"), dHex("2"), dHex("3"), dHex("4"), dHex("5")]
      );
      db.run(
        `INSERT INTO verifier_leases(instance_id,generation,holder,attempt_id,expires_at,claimed_at,claim_op_id,terminal_run_id,updated)
         VALUES('vi_leased_draft',1,'node-a','att1','2026-12-10T13:00:00Z','2026-12-10T11:55:00Z','op1',NULL,'2026-12-10T11:55:00Z')`
      );
      db.close();

      const env = { ...process.env, YGL_HOME: home, YGL_DB_URL: "", YGL_PG_URL: "", YGL_NO_UPDATE_CHECK: "1" };
      const res = spawnSync(process.execPath, [BIN, "verify", "instance", "patrol", "--now", NOW, "--active-owner", "alice", "--apply", "--json"], { cwd: ROOT, encoding: "utf8", env });
      expect(res.status).toBe(0);
      const body = JSON.parse(res.stdout);
      expect(body.read_only).toBe(false);
      expect(body.applied).toEqual([
        { instance_id: "vi_exp_draft", from: "draft", to: "archived", reason: "expired_draft" },
        { instance_id: "vi_gone", from: "active", to: "stale", reason: "owner_gone" },
        { instance_id: "vi_norun", from: "active", to: "stale", reason: "no_runs_over_sla" },
      ]);
      expect(body.skipped).toEqual([
        { instance_id: "vi_leased_draft", from: "draft", recommended: "archived", reason: "expired_draft", skip_reason: "blocked_by_lease" },
      ]);

      // Now alice has 1 active instance (vi_healthy). Creating a 2nd with --quota 1 MUST fail rc=1 naming vi_healthy!
      const over = spawnSync(process.execPath, [BIN, "verify", "instance", "create", "--pack", "ygl-v-release-audit@1.0.0", "--target", "git:o/r6", "--owner", "alice", "--quota", "1", "--allow-unregistered", "--json"], { cwd: ROOT, encoding: "utf8", env });
      expect(over.status).toBe(1);
      const errJson = JSON.parse(over.stdout);
      expect(errJson.reason).toBe("quota_exceeded");
      expect(errJson.retire_candidates).toEqual(["vi_healthy"]);
    } finally { rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  });

  it.skipIf(!existsSync(BIN))("persists keep-set plan FIRST, rejects wrong --plan-sha, deletes only unshared reclaimed bytes, preserves shared/kept bytes & SHA pointers", () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const home = mkdtempSync(join(ROOT, "tmp/s3-cli-retain-"));
    try {
      const verifyRoot = join(home, "verify");
      mkdirSync(join(verifyRoot, "reports"), { recursive: true });

      const bKeep = putBlob(verifyRoot, Buffer.from('{"run":"keep"}'), "report.json");
      const bFlipA = putBlob(verifyRoot, Buffer.from('{"run":"flip-a"}'), "report.json");
      const bFlipB = putBlob(verifyRoot, Buffer.from('{"run":"flip-b"}'), "report.json");
      const bPending = putBlob(verifyRoot, Buffer.from('{"run":"pending"}'), "report.json");
      const bUnique = putBlob(verifyRoot, Buffer.from('{"run":"prune-unique"}'), "report.json");
      const bShared = putBlob(verifyRoot, Buffer.from('{"run":"shared-cross-inst"}'), "report.json");

      for (const [id, content] of [
        ["run_keep", '{"run":"keep"}'],
        ["run_flip_a", '{"run":"flip-a"}'],
        ["run_flip_b", '{"run":"flip-b"}'],
        ["run_pending", '{"run":"pending"}'],
        ["run_prune_u", '{"run":"prune-unique"}'],
        ["run_prune_s", '{"run":"shared-cross-inst"}'],
        ["run_other_keep", '{"run":"shared-cross-inst"}'],
      ] as const) {
        writeFileSync(join(verifyRoot, "reports", `${id}.json`), content);
      }

      const dbPath = join(home, "ygl-trees.db");
      const db = new DB(dbPath);
      db.run(
        `INSERT INTO verifier_instances(id,identity_sha256,kind,pack,pack_version,binding,owner,schedule,state,note,created,updated,incarnation,binding_rev)
         VALUES
           ('vi_1',?, 'pack','ygl-v-pr-gate','1.0.0','{"target":"git:o/r1","rev":"main","params":{}}','alice','every:60m','active','','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z','inc1',1),
           ('vi_2',?, 'pack','ygl-v-pr-gate','1.0.0','{"target":"git:o/r2","rev":"main","params":{}}','alice','every:60m','active','','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z','inc2',1)`,
        [dHex("a"), dHex("b")]
      );
      const insRun = `INSERT INTO verifier_runs(id,instance_id,verdict,judged_at,target_sha,payload_sha256,archive_sha256,executor,engine_version,created,mode,publish_state,evidence_ref) VALUES(?,?,?,?,?,?,'','node-a','0.130.0',?,'s2',?,?)`;
      db.run(insRun, ["run_keep", "vi_1", "PASS", "2026-12-10T10:06:00Z", dHex("1"), bKeep.sha256, "2026-12-10T10:06:00Z", "ready", `sha256:${bKeep.sha256}`]);
      db.run(insRun, ["run_prune_u", "vi_1", "PASS", "2026-12-10T10:05:00Z", dHex("1"), bUnique.sha256, "2026-12-10T10:05:00Z", "ready", `sha256:${bUnique.sha256}`]);
      db.run(insRun, ["run_flip_a", "vi_1", "PASS", "2026-12-10T10:04:00Z", dHex("1"), bFlipA.sha256, "2026-12-10T10:04:00Z", "ready", `sha256:${bFlipA.sha256}`]);
      db.run(insRun, ["run_flip_b", "vi_1", "FAIL", "2026-12-10T10:03:00Z", dHex("1"), bFlipB.sha256, "2026-12-10T10:03:00Z", "ready", `sha256:${bFlipB.sha256}`]);
      db.run(insRun, ["run_prune_s", "vi_1", "FAIL", "2026-12-10T10:02:00Z", dHex("1"), bShared.sha256, "2026-12-10T10:02:00Z", "ready", `sha256:${bShared.sha256}`]);
      db.run(insRun, ["run_pending", "vi_1", "FAIL", "2026-12-10T10:01:00Z", dHex("1"), bPending.sha256, "2026-12-10T10:01:00Z", "pending", `sha256:${bPending.sha256}`]);
      // vi_2 kept run shares bShared!
      db.run(insRun, ["run_other_keep", "vi_2", "PASS", "2026-12-10T11:00:00Z", dHex("1"), bShared.sha256, "2026-12-10T11:00:00Z", "ready", `sha256:${bShared.sha256}`]);
      db.close();

      const env = { ...process.env, YGL_HOME: home, YGL_DB_URL: "", YGL_PG_URL: "", YGL_NO_UPDATE_CHECK: "1" };

      // 1. Inspect plan & persist without deleting anything
      const pPersist = spawnSync(process.execPath, [BIN, "verify", "instance", "retention", "--instance", "vi_1", "--keep-last", "1", "--persist", "--json"], { cwd: ROOT, encoding: "utf8", env });
      expect(pPersist.status).toBe(0);
      const persisted = JSON.parse(pPersist.stdout);
      expect(existsSync(persisted.persisted_path)).toBe(true);
      expect(existsSync(blobPath(verifyRoot, bUnique.sha256))).toBe(true);

      // 2. Wrong --plan-sha refused (rc=2), ZERO bytes deleted
      const pWrong = spawnSync(process.execPath, [BIN, "verify", "instance", "retention", "--instance", "vi_1", "--keep-last", "1", "--apply", "--plan-sha", dHex("0"), "--json"], { cwd: ROOT, encoding: "utf8", env });
      expect(pWrong.status).toBe(2);
      expect(JSON.parse(pWrong.stdout).reason).toBe("plan_mismatch");
      expect(existsSync(blobPath(verifyRoot, bUnique.sha256))).toBe(true);

      // 3. Apply with exact --plan-sha
      const pApply = spawnSync(process.execPath, [BIN, "verify", "instance", "retention", "--instance", "vi_1", "--keep-last", "1", "--apply", "--plan-sha", persisted.plan_sha256, "--json"], { cwd: ROOT, encoding: "utf8", env });
      expect(pApply.status).toBe(0);
      const applied = JSON.parse(pApply.stdout);
      expect(applied.read_only).toBe(false);
      expect(applied.pruned_runs).toEqual(["run_prune_u", "run_prune_s"]);
      expect(applied.deleted_blobs).toEqual([`sha256:${bUnique.sha256}`]);
      expect(applied.protected_shared_digests).toEqual([`sha256:${bShared.sha256}`]);
      expect(existsSync(applied.plan_path)).toBe(true);
      expect(JSON.parse(readFileSync(applied.plan_path, "utf8")).plan_sha256).toBe(persisted.plan_sha256);

      // Deleted irreversibly: unshared pruned report & blob
      expect(existsSync(join(verifyRoot, "reports", "run_prune_u.json"))).toBe(false);
      expect(existsSync(join(verifyRoot, "reports", "run_prune_s.json"))).toBe(false);
      expect(existsSync(blobPath(verifyRoot, bUnique.sha256))).toBe(false);

      // Preserved: ALL kept reports/blobs AND cross-instance shared blob!
      expect(existsSync(join(verifyRoot, "reports", "run_keep.json"))).toBe(true);
      expect(existsSync(join(verifyRoot, "reports", "run_flip_a.json"))).toBe(true);
      expect(existsSync(join(verifyRoot, "reports", "run_flip_b.json"))).toBe(true);
      expect(existsSync(join(verifyRoot, "reports", "run_pending.json"))).toBe(true);
      expect(existsSync(blobPath(verifyRoot, bKeep.sha256))).toBe(true);
      expect(existsSync(blobPath(verifyRoot, bShared.sha256))).toBe(true);

      // DB verifier_runs rows preserved as SHA pointers with truthful publish_state
      const dbAfter = new DB(dbPath);
      try {
        const rows = dbAfter.all(`SELECT id,payload_sha256,evidence_ref,publish_state FROM verifier_runs ORDER BY id`) as Array<Record<string, any>>;
        const byId = new Map(rows.map((r) => [r.id, r]));
        expect(byId.get("run_prune_u")).toMatchObject({ payload_sha256: bUnique.sha256, evidence_ref: `sha256:${bUnique.sha256}`, publish_state: "reclaimed" });
        expect(byId.get("run_prune_s")).toMatchObject({ payload_sha256: bShared.sha256, evidence_ref: `sha256:${bShared.sha256}`, publish_state: "reclaimed" });
        expect(byId.get("run_keep")!.publish_state).toBe("ready");
        expect(byId.get("run_pending")!.publish_state).toBe("pending");
      } finally { dbAfter.close(); }

      // 4. Second CLI retention pass: reclaimed runs stay action='reclaimed', prune_total=0, keep_total unchanged
      const pReplan = spawnSync(process.execPath, [BIN, "verify", "instance", "retention", "--instance", "vi_1", "--keep-last", "1", "--json"], { cwd: ROOT, encoding: "utf8", env });
      expect(pReplan.status).toBe(0);
      const replan = JSON.parse(pReplan.stdout);
      expect(replan.summary).toMatchObject({ instances_planned: 1, runs_total: 6, keep_total: 4, prune_total: 0, reclaimed_total: 2 });
    } finally { rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  });
});
