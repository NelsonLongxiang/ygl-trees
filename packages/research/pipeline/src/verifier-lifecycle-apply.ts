/**
 * #205 S3 (Slice 2): Approved lifecycle state transitions, owner active quota enforcement,
 * patrol apply, and retention SHA-pointer reclamation accounting.
 *
 * Works transparently on both SQLite and Central PG without bumping Schema v17 or
 * touching writes.ts (#352) / verifier-leases.ts (#365).
 */
import { randomBytes } from "node:crypto";
import type { DataSource, EntityManager } from "typeorm";
import { logEvent, runTx } from "./writes";
import { IRREVERSIBLE_SHA_NOTE, S3_D3_DEFAULTS, type PatrolPlan } from "./verifier-lifecycle";

export const LIFECYCLE_STATES = ["draft", "active", "graduated", "stale", "orphaned", "retired", "archived"] as const;
export type LifecycleState = (typeof LIFECYCLE_STATES)[number];

/** docs/reviews/verifier-scale-plan.md §5 state transition matrix (`archived` is permanently terminal). */
export const VALID_STATE_TRANSITIONS: Record<LifecycleState, readonly LifecycleState[]> = {
  draft: ["active", "archived", "retired"],
  active: ["graduated", "stale", "retired"],
  graduated: ["active", "stale", "retired"],
  stale: ["active", "orphaned", "retired"],
  orphaned: ["active", "retired"],
  retired: ["archived"],
  archived: [],
};

export type LifecycleErrorReason =
  | "invalid"
  | "not_found"
  | "invalid_transition"
  | "state_conflict"
  | "lease_active"
  | "quota_exceeded"
  | "plan_mismatch";

export class VerifierLifecycleError extends Error {
  constructor(
    public readonly rc: number,
    public readonly reason: LifecycleErrorReason,
    message: string,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "VerifierLifecycleError";
  }
}

export interface VerifierInstanceCreateInput {
  id: string;
  identity_sha256: string;
  kind: string;
  pack: string;
  pack_version: string;
  binding: string;
  owner: string;
  schedule: string;
  state: string;
}

export interface VerifierTransitionInput {
  id: string;
  to: LifecycleState;
  reason: string;
  owner?: string;
  expected_state?: LifecycleState;
  now?: string;
  owner_active_quota?: number;
}

export interface VerifierTransitionResult {
  row: Record<string, any>;
  previous_state: string;
  state: LifecycleState;
  changed: boolean;
  duplicate: boolean;
}

export interface PatrolApplyResult {
  read_only: false;
  applied: Array<{ instance_id: string; from: string; to: LifecycleState; reason: string }>;
  skipped: Array<{ instance_id: string; from: string; recommended: string; reason: string; skip_reason: string }>;
  plan: PatrolPlan;
}

const isPgMgr = (mgr: EntityManager): boolean => mgr.connection.options.type === "postgres";

const q = (mgr: EntityManager, isPg: boolean, sql: string, params: any[] = []): Promise<any[]> => {
  let i = 0;
  return mgr.query(isPg ? sql.replace(/\?/g, () => `$${++i}`) : sql, params) as Promise<any[]>;
};

async function revokeLeasePg(mgr: EntityManager, instanceId: string, now: string): Promise<void> {
  await q(
    mgr,
    true,
    `UPDATE verifier_leases SET generation=generation+1,holder=NULL,attempt_id=NULL,expires_at=NULL,claimed_at=NULL,claim_op_id=NULL,terminal_run_id=NULL,updated=? WHERE instance_id=?`,
    [now, instanceId]
  );
}

async function hasLiveLease(mgr: EntityManager, isPg: boolean, instanceId: string, nowMs: number): Promise<boolean> {
  const rows = await q(
    mgr,
    isPg,
    `SELECT holder,expires_at FROM verifier_leases WHERE instance_id=?${isPg ? " FOR UPDATE" : ""}`,
    [instanceId]
  );
  const l = rows[0];
  if (!l || !l.holder || !l.expires_at) return false;
  const exp = Date.parse(String(l.expires_at));
  return Number.isFinite(exp) && exp > nowMs;
}

/**
 * Enforce D3 owner active quota inside the active write transaction.
 * Only `state='active'` rows count (§9); draft, retired, archived, etc. are excluded.
 * Refuses with rc=1 naming the oldest active instances to retire (§7).
 */
export async function assertOwnerActiveQuota(
  mgr: EntityManager,
  isPg: boolean,
  owner: string,
  limit: number,
  excludeInstanceId?: string
): Promise<void> {
  const activeRows = await q(
    mgr,
    isPg,
    `SELECT id,pack,pack_version,created FROM verifier_instances WHERE owner=? AND state='active' ORDER BY created ASC, id ASC${isPg ? " FOR UPDATE" : ""}`,
    [owner]
  );
  const counted = excludeInstanceId ? activeRows.filter((r) => r.id !== excludeInstanceId) : activeRows;
  if (counted.length >= limit) {
    const candidates = counted.slice(0, Math.min(5, counted.length)).map((r) => r.id);
    throw new VerifierLifecycleError(
      1,
      "quota_exceeded",
      `owner "${owner}" reached active verifier instance quota (${counted.length}/${limit}); retire old instances first (e.g. verify instance retire ${candidates[0]} --reason <why>; oldest active: ${candidates.join(", ")})`,
      { owner, active_count: counted.length, limit, retire_candidates: candidates }
    );
  }
}

/**
 * Create-or-reuse a verifier instance while enforcing D3 owner active quota atomically.
 * - Creating a `draft` instance is never blocked by quota (§9).
 * - Duplicate `identity_sha256` with unchanged owner is never blocked by quota.
 * - Creating a new `active` instance or reassigning an `active` instance to a new owner
 *   enforces the target owner's active quota (rc=1 naming oldest active instances).
 */
export async function verifierInstanceCreateWithQuota(
  ds: DataSource,
  o: VerifierInstanceCreateInput,
  opts: { owner_active_quota?: number } = {}
): Promise<{ row: Record<string, any>; dup: boolean; updated: string[] }> {
  const limit = opts.owner_active_quota ?? S3_D3_DEFAULTS.owner_active_quota;
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new VerifierLifecycleError(2, "invalid", "owner_active_quota must be a positive integer");
  }

  return runTx(ds, async (mgr) => {
    const isPg = isPgMgr(mgr);
    const selSql = `SELECT * FROM verifier_instances WHERE identity_sha256=?${isPg ? " FOR UPDATE" : ""}`;
    let ex = await q(mgr, isPg, selSql, [o.identity_sha256]);

    if (!ex.length) {
      if (o.state === "active") {
        await assertOwnerActiveQuota(mgr, isPg, o.owner, limit);
      }
      const now = new Date().toISOString();
      const incarnation = `inc_${randomBytes(12).toString("hex")}`;
      const params = [o.id, o.identity_sha256, o.kind, o.pack, o.pack_version, o.binding, o.owner, o.schedule || "manual", o.state, now, now, incarnation];
      const ins = await q(
        mgr,
        isPg,
        `INSERT INTO verifier_instances(id,identity_sha256,kind,pack,pack_version,binding,owner,schedule,state,note,created,updated,incarnation,binding_rev) VALUES(?,?,?,?,?,?,?,?,?,'',?,?,?,1)${isPg ? " ON CONFLICT (identity_sha256) DO NOTHING RETURNING *" : ""}`,
        params
      );
      if (!isPg || ins.length) {
        await logEvent(mgr, "verifier.instance.create", "verifier_instance", o.id, { pack: `${o.pack}@${o.pack_version}`, owner: o.owner, state: o.state });
        return { row: isPg ? ins[0] : (await q(mgr, isPg, `SELECT * FROM verifier_instances WHERE id=?`, [o.id]))[0], dup: false, updated: [] };
      }
      ex = await q(mgr, isPg, selSql, [o.identity_sha256]);
    }

    const row = ex[0];
    const updated: string[] = [];
    if (o.owner && o.owner !== row.owner) updated.push("owner");
    if (o.schedule && o.schedule !== row.schedule) updated.push("schedule");
    if (updated.length) {
      const ownerChanged = updated.includes("owner");
      if (ownerChanged && row.state === "active") {
        await assertOwnerActiveQuota(mgr, isPg, o.owner, limit, row.id);
      }
      const now = new Date().toISOString();
      await q(mgr, isPg, `UPDATE verifier_instances SET owner=?,schedule=?,updated=?,binding_rev=binding_rev+? WHERE id=?`, [
        ownerChanged ? o.owner : row.owner,
        updated.includes("schedule") ? o.schedule : row.schedule,
        now,
        ownerChanged ? 1 : 0,
        row.id,
      ]);
      if (isPg && ownerChanged) await revokeLeasePg(mgr, row.id, now);
      await logEvent(mgr, "verifier.instance.update", "verifier_instance", row.id, { fields: updated });
    }
    return { row: (await q(mgr, isPg, `SELECT * FROM verifier_instances WHERE id=?`, [row.id]))[0], dup: true, updated };
  });
}

/**
 * Execute a lifecycle transition inside an already-open transaction (`runTx`), so callers
 * such as `recordRunAndMaybeDegrade` can commit run writeback and instance degradation atomically.
 */
export async function verifierInstanceTransitionInTx(
  mgr: EntityManager,
  input: VerifierTransitionInput
): Promise<VerifierTransitionResult> {
  const target = input.to;
  if (!LIFECYCLE_STATES.includes(target)) {
    throw new VerifierLifecycleError(2, "invalid", `unknown lifecycle state: ${String(target)}`);
  }
  const reason = (input.reason || "").trim();
  if (!reason) throw new VerifierLifecycleError(2, "invalid", "transition reason is required");
  const limit = input.owner_active_quota ?? S3_D3_DEFAULTS.owner_active_quota;
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new VerifierLifecycleError(2, "invalid", "owner_active_quota must be a positive integer");
  }
  const nowIso = input.now ?? new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) throw new VerifierLifecycleError(2, "invalid", `invalid now timestamp: ${nowIso}`);

  const isPg = isPgMgr(mgr);
  const rows = await q(mgr, isPg, `SELECT * FROM verifier_instances WHERE id=?${isPg ? " FOR UPDATE" : ""}`, [input.id]);
  const row = rows[0];
  if (!row) throw new VerifierLifecycleError(1, "not_found", `verifier instance not found: ${input.id}`);

  const cur = row.state as LifecycleState;
  if (input.expected_state && cur !== input.expected_state) {
    throw new VerifierLifecycleError(2, "state_conflict", `instance ${input.id} state changed concurrently (expected ${input.expected_state}, actual ${cur})`);
  }
  const nextOwner = input.owner !== undefined ? input.owner.trim() : String(row.owner || "").trim();
  const ownerChanged = nextOwner !== String(row.owner || "").trim();

  if (cur === target && !ownerChanged) {
    return { row, previous_state: cur, state: target, changed: false, duplicate: true };
  }
  const allowed = VALID_STATE_TRANSITIONS[cur] ?? [];
  if (cur !== target && !allowed.includes(target)) {
    throw new VerifierLifecycleError(2, "invalid_transition", `cannot transition verifier instance ${input.id} from ${cur} to ${target} (allowed: ${allowed.join("|") || "none"})`);
  }
  if (target === "active") {
    if (!nextOwner) throw new VerifierLifecycleError(2, "invalid", `transition to active requires a non-empty owner`);
    await assertOwnerActiveQuota(mgr, isPg, nextOwner, limit, row.id);
  }
  if (target === "archived" && (await hasLiveLease(mgr, isPg, row.id, nowMs))) {
    throw new VerifierLifecycleError(2, "lease_active", `cannot archive instance ${input.id}: an active lease is currently held`);
  }

  const revBump = ownerChanged ? 1 : 0;
  await q(
    mgr,
    isPg,
    `UPDATE verifier_instances SET state=?,owner=?,note=?,updated=?,binding_rev=binding_rev+? WHERE id=?`,
    [target, nextOwner, reason, nowIso, revBump, row.id]
  );
  if (isPg && (target !== "active" && target !== "graduated" || ownerChanged)) {
    await revokeLeasePg(mgr, row.id, nowIso);
  }
  await logEvent(mgr, "verifier.instance.transition", "verifier_instance", row.id, {
    from: cur,
    to: target,
    reason,
    ...(ownerChanged ? { owner: nextOwner } : {}),
  });
  const updated = (await q(mgr, isPg, `SELECT * FROM verifier_instances WHERE id=?`, [row.id]))[0];
  return { row: updated, previous_state: cur, state: target, changed: true, duplicate: false };
}

/**
 * Transactional lifecycle state transition enforcing §5 matrix, live-lease protection on
 * archive, owner active quota when entering `active`, and PG lease revocation on deactivation.
 */
export async function verifierInstanceTransition(
  ds: DataSource,
  input: VerifierTransitionInput
): Promise<VerifierTransitionResult> {
  return runTx(ds, (mgr) => verifierInstanceTransitionInTx(mgr, input));
}

/**
 * Apply all approved findings from a PatrolPlan, skipping live-leased findings and
 * guarding against concurrent state changes.
 */
export async function applyVerifierLifecyclePatrol(
  ds: DataSource,
  plan: PatrolPlan,
  opts: { owner_active_quota?: number } = {}
): Promise<PatrolApplyResult> {
  const applied: PatrolApplyResult["applied"] = [];
  const skipped: PatrolApplyResult["skipped"] = [];

  for (const f of plan.findings) {
    if (f.blocked_by_lease) {
      skipped.push({ instance_id: f.instance_id, from: f.current_state, recommended: f.recommended_state, reason: f.reason, skip_reason: "blocked_by_lease" });
      continue;
    }
    try {
      const res = await verifierInstanceTransition(ds, {
        id: f.instance_id,
        to: f.recommended_state,
        reason: `patrol:${f.reason}`,
        expected_state: f.current_state as LifecycleState,
        now: plan.evaluated_at,
        owner_active_quota: opts.owner_active_quota,
      });
      if (res.changed) {
        applied.push({ instance_id: f.instance_id, from: f.current_state, to: f.recommended_state, reason: f.reason });
      }
    } catch (e: any) {
      if (e instanceof VerifierLifecycleError && (e.reason === "lease_active" || e.reason === "state_conflict")) {
        skipped.push({ instance_id: f.instance_id, from: f.current_state, recommended: f.recommended_state, reason: f.reason, skip_reason: e.reason });
      } else {
        throw e;
      }
    }
  }
  return { read_only: false, applied, skipped, plan };
}

/**
 * Record pruned runs as SHA pointers (`publish_state='reclaimed'`, distinct from S2's
 * `evidence_unavailable` awaiting recovery) and audit the persisted keep-set reclamation
 * plan inside one transaction.
 */
export async function markRunsReclaimedToSha(
  ds: DataSource,
  input: {
    plan_sha256: string;
    plan_path: string;
    pruned_run_ids: string[];
    reclaimable_digests: string[];
    shared_digests_protected: string[];
    actor: string;
  }
): Promise<{ updated_runs: number }> {
  return runTx(ds, async (mgr) => {
    const isPg = isPgMgr(mgr);
    let updatedRuns = 0;
    for (const runId of input.pruned_run_ids) {
      const rows = await q(mgr, isPg, `SELECT id,publish_state FROM verifier_runs WHERE id=?${isPg ? " FOR UPDATE" : ""}`, [runId]);
      if (!rows.length) continue;
      if (rows[0].publish_state !== "reclaimed") {
        await q(mgr, isPg, `UPDATE verifier_runs SET publish_state='reclaimed' WHERE id=?`, [runId]);
        updatedRuns++;
      }
    }
    await logEvent(mgr, "verifier.retention.apply", "verifier_retention", input.plan_sha256.slice(0, 16), {
      plan_sha256: input.plan_sha256,
      plan_path: input.plan_path,
      actor: input.actor,
      pruned_runs: input.pruned_run_ids.length,
      updated_runs: updatedRuns,
      reclaimable_digests: input.reclaimable_digests.length,
      shared_digests_protected: input.shared_digests_protected.length,
      irreversible_note: IRREVERSIBLE_SHA_NOTE,
    });
    return { updated_runs: updatedRuns };
  });
}
