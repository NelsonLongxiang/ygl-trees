/**
 * #205 S3 (Slice 2): Keep-set plan persistence & irreversible byte reclamation.
 *
 * Protocol (#205 S3):
 *  1. Verify caller's `--plan-sha` matches the live computed `plan.plan_sha256`
 *     (zero writes/deletes on drift).
 *  2. Persist the keep-set plan atomically under `$YGL_HOME/verify/retention-plans/`
 *     and verify on-disk integrity BEFORE modifying DB or deleting any byte.
 *  3. Mark pruned `verifier_runs` rows as SHA pointers (`publish_state='reclaimed'`,
 *     distinct from S2's `evidence_unavailable`) and audit in DB BEFORE deleting bytes
 *     (crash-safe: DB never falsely claims `ready`).
 *  4. Delete `reports/<run_id>.json` and ONLY unshared content-addressed blobs in
 *     `reclaimable_digests` (never touching any digest in `shared_digests_protected`).
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DataSource } from "typeorm";
import { blobPath } from "./blob-store";
import { IRREVERSIBLE_SHA_NOTE, type RetentionPlan } from "../../../research/pipeline/src/verifier-lifecycle";
import { markRunsReclaimedToSha, VerifierLifecycleError } from "../../../research/pipeline/src/verifier-lifecycle-apply";

const SAFE_RUN_ID = /^[A-Za-z0-9_-]{1,128}$/;

export interface PersistPlanResult {
  plan_sha256: string;
  plan_path: string;
  bytes: number;
}

export interface RetentionApplyResult {
  read_only: false;
  plan_sha256: string;
  plan_path: string;
  irreversible_note: string;
  pruned_runs: string[];
  updated_db_runs: number;
  deleted_reports: string[];
  deleted_blobs: string[];
  protected_shared_digests: string[];
}

/**
 * Atomically persist an approved retention keep-set plan to `$YGL_HOME/verify/retention-plans/`
 * and verify the written JSON parses back with the exact `plan_sha256`.
 */
export function persistRetentionPlan(verifyRoot: string, plan: RetentionPlan): PersistPlanResult {
  const plansDir = join(verifyRoot, "retention-plans");
  mkdirSync(plansDir, { recursive: true });
  const dest = join(plansDir, `plan-${plan.plan_sha256.slice(0, 16)}.json`);
  const payload = JSON.stringify({ ...plan, persisted_at: new Date().toISOString() }, null, 2) + "\n";
  const tmp = join(plansDir, `.plan-${randomBytes(4).toString("hex")}.tmp`);
  writeFileSync(tmp, payload, "utf8");
  try {
    renameSync(tmp, dest);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw e;
  }
  const verify = JSON.parse(readFileSync(dest, "utf8"));
  if (verify?.plan_sha256 !== plan.plan_sha256) {
    throw new VerifierLifecycleError(1, "plan_mismatch", "persisted retention plan failed integrity verification");
  }
  return { plan_sha256: plan.plan_sha256, plan_path: dest, bytes: Buffer.byteLength(payload, "utf8") };
}

/**
 * Execute retention reclamation strictly against a matching, persisted keep-set plan.
 */
export async function applyVerifierRetention(
  verifyRoot: string,
  ds: DataSource,
  plan: RetentionPlan,
  opts: { expected_plan_sha256: string; actor?: string }
): Promise<RetentionApplyResult> {
  const expected = (opts.expected_plan_sha256 || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expected) || expected !== plan.plan_sha256) {
    throw new VerifierLifecycleError(
      2,
      "plan_mismatch",
      `retention plan_sha256 mismatch (expected ${expected || "(empty)"}, live ${plan.plan_sha256}); re-run verify instance retention to inspect the current plan`,
      { expected_plan_sha256: expected, live_plan_sha256: plan.plan_sha256 }
    );
  }

  // 1. Persist keep-set plan FIRST before touching DB or deleting any byte.
  const persisted = persistRetentionPlan(verifyRoot, plan);

  const prunedEntries = plan.instances.flatMap((i) => i.runs.filter((r) => r.action === "prune_to_sha_pointer"));
  const prunedRunIds = prunedEntries.map((r) => r.run_id);

  // 2. Mark pruned runs as SHA pointers in DB + audit BEFORE deleting bytes (crash-safe).
  const dbRes = await markRunsReclaimedToSha(ds, {
    plan_sha256: plan.plan_sha256,
    plan_path: persisted.plan_path,
    pruned_run_ids: prunedRunIds,
    reclaimable_digests: plan.reclaimable_digests,
    shared_digests_protected: plan.shared_digests_protected,
    actor: (opts.actor || "operator").trim() || "operator",
  });

  // 3. Delete local reports/<run_id>.json and ONLY unshared blobs in reclaimable_digests.
  const protectedSet = new Set(plan.shared_digests_protected);
  const reclaimSet = new Set(plan.reclaimable_digests);
  const deletedReports: string[] = [];
  const deletedBlobs: string[] = [];
  const seenBlobs = new Set<string>();

  for (const r of prunedEntries) {
    if (SAFE_RUN_ID.test(r.run_id)) {
      const reportFile = join(verifyRoot, "reports", `${r.run_id}.json`);
      if (existsSync(reportFile)) {
        unlinkSync(reportFile);
        deletedReports.push(reportFile);
      }
    }
    for (const digest of r.reclaimable_digests) {
      if (seenBlobs.has(digest) || protectedSet.has(digest) || !reclaimSet.has(digest)) continue;
      seenBlobs.add(digest);
      const hex = digest.replace(/^sha256:/, "");
      if (!/^[0-9a-f]{64}$/.test(hex)) continue;
      const bp = blobPath(verifyRoot, hex);
      if (existsSync(bp)) {
        unlinkSync(bp);
        deletedBlobs.push(digest);
      }
    }
  }

  return {
    read_only: false,
    plan_sha256: plan.plan_sha256,
    plan_path: persisted.plan_path,
    irreversible_note: IRREVERSIBLE_SHA_NOTE,
    pruned_runs: prunedRunIds,
    updated_db_runs: dbRes.updated_runs,
    deleted_reports: deletedReports,
    deleted_blobs: deletedBlobs.sort(),
    protected_shared_digests: [...plan.shared_digests_protected],
  };
}
