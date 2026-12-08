/**
 * #205 S3 (Slice 1): Read-only verifier registry lifecycle patrol, owner quota audit,
 * and deterministic retention keep-set planner.
 *
 * Implements docs/reviews/verifier-scale-plan.md §§5, 7, 8 (D3) as a strictly read-only
 * planning slice (zero DB mutations, zero filesystem deletes, zero schema changes):
 *  - D3 defaults: draft TTL 7d, stale SLA 3x schedule interval (fallback 7d),
 *    orphan grace 7d, retention K=20 newest runs, owner active quota 50.
 *  - Patrol detects: expired_draft, missing_owner, owner_gone, no_runs_over_sla,
 *    run_overdue_sla, stale_past_grace, and per-owner active quota violations
 *    (excluding draft/retired/archived instances per §9).
 *  - Keep-set planner preserves: recent (newest K), flip (both sides of every verdict
 *    transition), release (pinned release runs + instance last_run_id),
 *    pending_recovery (publish_state in pending/evidence_unavailable or lease
 *    terminal_run_id), and cross-instance shared_ref digest protection before marking
 *    any digest reclaimable.
 */
import { createHash } from "node:crypto";

export const S3_D3_DEFAULTS = {
  draft_ttl_days: 7,
  sla_multiplier: 3,
  default_stale_days: 7,
  orphan_grace_days: 7,
  keep_last: 20,
  owner_active_quota: 50,
} as const;

export const IRREVERSIBLE_SHA_NOTE =
  "reducing runs to sha pointers deletes report/archive bytes; sha digests cannot reconstruct deleted bytes";

const DAY_MS = 86_400_000;
const MIN_MS = 60_000;
const EVERY_RE = /^every:([1-9]\d{0,5})m$/;

export type PatrolReason =
  | "expired_draft"
  | "missing_owner"
  | "owner_gone"
  | "no_runs_over_sla"
  | "run_overdue_sla"
  | "stale_past_grace";

export type RetentionKeepReason = "recent" | "flip" | "release" | "pending_recovery";

export interface LifecycleInstanceRow {
  id: string;
  kind: string;
  scope: string;
  pack: string;
  pack_version: string;
  owner: string;
  schedule: string;
  state: string;
  created: string;
  updated: string;
  last_run_id: string | null;
  last_verdict: string | null;
  last_judged_at: string | null;
}

export interface LifecycleRunRow {
  id: string;
  instance_id: string;
  verdict: string;
  judged_at: string;
  target_sha: string;
  payload_sha256: string;
  archive_sha256: string;
  created: string;
  mode: string;
  publish_state: string;
  evidence_ref: string;
}

export interface LifecycleLeaseRow {
  instance_id: string;
  holder: string | null;
  expires_at: string | null;
  terminal_run_id: string | null;
}

export interface PatrolOptions {
  now?: string;
  draft_ttl_days?: number;
  sla_multiplier?: number;
  default_stale_days?: number;
  orphan_grace_days?: number;
  owner_active_quota?: number;
  active_owners?: Iterable<string>;
  scope?: string;
  owner?: string;
  /** #440: the pack registry rows. Given → the plan names active instances on an unregistered or retired pack. */
  packs?: Array<{ name: string; version: string; state: string }>;
}

export interface UnregisteredActive {
  instance_id: string;
  pack: string;
  pack_version: string;
  scope: string;
  owner: string;
  pack_status: "not_registered" | "retired";
}

export interface PatrolFinding {
  instance_id: string;
  pack: string;
  pack_version: string;
  scope: string;
  owner: string;
  current_state: string;
  recommended_state: "stale" | "orphaned" | "archived";
  reason: PatrolReason;
  active_lease_live: boolean;
  blocked_by_lease: boolean;
  age_ms: number;
  threshold_ms: number;
  last_judged_at: string | null;
}

export interface OwnerQuotaAudit {
  owner: string;
  active_count: number;
  limit: number;
  exceeded: boolean;
  excess: number;
  instance_ids: string[];
  oldest_excess_ids: string[];
}

export interface PatrolPlan {
  read_only: true;
  evaluated_at: string;
  policy: {
    draft_ttl_days: number;
    sla_multiplier: number;
    default_stale_days: number;
    orphan_grace_days: number;
    owner_active_quota: number;
    active_owners_checked: boolean;
  };
  summary: {
    instances_total: number;
    by_state: Record<string, number>;
    findings_total: number;
    by_reason: Record<PatrolReason, number>;
    quota_exceeded_owners: number;
    unregistered_active?: number;
  };
  findings: PatrolFinding[];
  owner_quotas: OwnerQuotaAudit[];
  /** Report only (never a state transition). Absent when the pack registry was not read. */
  unregistered_active?: UnregisteredActive[];
}

export interface RetentionOptions {
  keep_last?: number;
  release_run_ids?: Iterable<string>;
  instance_id?: string;
  scope?: string;
}

export interface RetentionRunEntry {
  run_id: string;
  instance_id: string;
  verdict: string;
  judged_at: string;
  action: "keep" | "prune_to_sha_pointer" | "reclaimed";
  reasons: RetentionKeepReason[];
  publish_state: string;
  evidence_ref: string;
  payload_sha256: string;
  archive_sha256: string;
  shared_digests_protected: string[];
  reclaimable_digests: string[];
}

export interface RetentionInstancePlan {
  instance_id: string;
  pack: string;
  scope: string;
  state: string;
  total_runs: number;
  keep_count: number;
  prune_count: number;
  reclaimed_count: number;
  runs: RetentionRunEntry[];
}

export interface RetentionPlan {
  read_only: true;
  plan_sha256: string;
  irreversible_note: string;
  policy: {
    keep_last: number;
    release_run_ids: string[];
  };
  summary: {
    instances_planned: number;
    runs_total: number;
    keep_total: number;
    prune_total: number;
    reclaimed_total: number;
    shared_digests_protected_total: number;
    reclaimable_digests_total: number;
  };
  reclaimable_digests: string[];
  shared_digests_protected: string[];
  instances: RetentionInstancePlan[];
}

const parseMs = (iso: string | null | undefined): number | null => {
  if (!iso || typeof iso !== "string") return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
};

/** Schedule SLA window in ms: 3x `every:<N>m`, else fallback `default_stale_days`. */
export function scheduleSlaMs(schedule: string, slaMultiplier: number, defaultStaleDays: number): number {
  const m = EVERY_RE.exec((schedule || "").trim());
  if (m) return Number(m[1]) * MIN_MS * slaMultiplier;
  return defaultStaleDays * DAY_MS;
}

function normalizeDigest(raw: string | null | undefined): string {
  const s = (raw || "").trim().toLowerCase().replace(/^sha256:/, "");
  return /^[0-9a-f]{64}$/.test(s) ? `sha256:${s}` : "";
}

function runDigests(r: LifecycleRunRow): string[] {
  const out = new Set<string>();
  for (const raw of [r.evidence_ref, r.payload_sha256, r.archive_sha256]) {
    const d = normalizeDigest(raw);
    if (d) out.add(d);
  }
  return [...out].sort();
}

function canonicalSha256(val: unknown): string {
  const canon = (v: any): string => {
    if (v === null || typeof v !== "object") return JSON.stringify(v);
    if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(",")}}`;
  };
  return createHash("sha256").update(canon(val), "utf8").digest("hex");
}

function compareRunsDesc(a: LifecycleRunRow, b: LifecycleRunRow): number {
  const ta = parseMs(a.judged_at) ?? 0;
  const tb = parseMs(b.judged_at) ?? 0;
  if (tb !== ta) return tb - ta;
  return b.id.localeCompare(a.id);
}

/**
 * Pure read-only lifecycle patrol & owner quota audit.
 */
export function planVerifierLifecyclePatrol(
  instances: LifecycleInstanceRow[],
  leases: LifecycleLeaseRow[],
  opts: PatrolOptions = {}
): PatrolPlan {
  const nowIso = opts.now ?? new Date().toISOString();
  const nowMs = parseMs(nowIso);
  if (nowMs === null) throw new Error(`invalid now timestamp: ${nowIso}`);

  const draftTtlDays = opts.draft_ttl_days ?? S3_D3_DEFAULTS.draft_ttl_days;
  const slaMultiplier = opts.sla_multiplier ?? S3_D3_DEFAULTS.sla_multiplier;
  const defaultStaleDays = opts.default_stale_days ?? S3_D3_DEFAULTS.default_stale_days;
  const orphanGraceDays = opts.orphan_grace_days ?? S3_D3_DEFAULTS.orphan_grace_days;
  const ownerQuota = opts.owner_active_quota ?? S3_D3_DEFAULTS.owner_active_quota;
  const activeOwners = opts.active_owners ? new Set([...opts.active_owners].map((s) => s.trim()).filter(Boolean)) : null;

  const draftTtlMs = draftTtlDays * DAY_MS;
  const orphanGraceMs = orphanGraceDays * DAY_MS;

  const leaseByInst = new Map<string, LifecycleLeaseRow>();
  for (const l of leases) leaseByInst.set(l.instance_id, l);

  const byState: Record<string, number> = {};
  const byReason: Record<PatrolReason, number> = {
    expired_draft: 0,
    missing_owner: 0,
    owner_gone: 0,
    no_runs_over_sla: 0,
    run_overdue_sla: 0,
    stale_past_grace: 0,
  };
  const findings: PatrolFinding[] = [];
  const activeByOwner = new Map<string, LifecycleInstanceRow[]>();

  const scopeFilter = opts.scope?.trim() || null;
  const ownerFilter = opts.owner?.trim() || null;

  const sortedInsts = [...instances].sort((a, b) => a.id.localeCompare(b.id));
  // Compute global per-owner active counts across ALL instances so scope filters never undercount quota.
  for (const inst of sortedInsts) {
    if (inst.state === "active") {
      const ownerKey = (inst.owner || "").trim() || "(unassigned)";
      const bucket = activeByOwner.get(ownerKey) ?? [];
      bucket.push(inst);
      activeByOwner.set(ownerKey, bucket);
    }
  }

  const scopedInsts = sortedInsts.filter((inst) => {
    if (scopeFilter && inst.scope !== scopeFilter) return false;
    if (ownerFilter && (inst.owner || "").trim() !== ownerFilter) return false;
    return true;
  });

  for (const inst of scopedInsts) {
    byState[inst.state] = (byState[inst.state] ?? 0) + 1;

    if (inst.state === "retired" || inst.state === "archived") continue;

    const lease = leaseByInst.get(inst.id);
    const leaseExpMs = parseMs(lease?.expires_at);
    const activeLeaseLive = Boolean(lease?.holder && leaseExpMs !== null && leaseExpMs > nowMs);
    const createdMs = parseMs(inst.created) ?? nowMs;
    const updatedMs = parseMs(inst.updated) ?? createdMs;
    const owner = (inst.owner || "").trim();

    const pushFinding = (recommended_state: PatrolFinding["recommended_state"], reason: PatrolReason, age_ms: number, threshold_ms: number) => {
      byReason[reason]++;
      findings.push({
        instance_id: inst.id,
        pack: inst.pack,
        pack_version: inst.pack_version,
        scope: inst.scope,
        owner,
        current_state: inst.state,
        recommended_state,
        reason,
        active_lease_live: activeLeaseLive,
        blocked_by_lease: activeLeaseLive && recommended_state === "archived",
        age_ms,
        threshold_ms,
        last_judged_at: inst.last_judged_at,
      });
    };

    if (inst.state === "draft") {
      const age = nowMs - createdMs;
      if (age > draftTtlMs) pushFinding("archived", "expired_draft", age, draftTtlMs);
      continue;
    }

    if (inst.state === "stale") {
      const staleAge = nowMs - updatedMs;
      if (staleAge > orphanGraceMs) {
        const reason: PatrolReason = !owner ? "missing_owner" : activeOwners && !activeOwners.has(owner) ? "owner_gone" : "stale_past_grace";
        pushFinding("orphaned", reason, staleAge, orphanGraceMs);
      }
      continue;
    }

    if (inst.state === "active" || inst.state === "graduated") {
      if (!owner) {
        pushFinding("stale", "missing_owner", nowMs - createdMs, 0);
        continue;
      }
      if (activeOwners && !activeOwners.has(owner)) {
        pushFinding("stale", "owner_gone", nowMs - updatedMs, 0);
        continue;
      }
      const slaMs = scheduleSlaMs(inst.schedule, slaMultiplier, defaultStaleDays);
      const lastMs = parseMs(inst.last_judged_at);
      if (lastMs === null) {
        const age = nowMs - createdMs;
        if (age > slaMs) pushFinding("stale", "no_runs_over_sla", age, slaMs);
      } else {
        const elapsed = nowMs - lastMs;
        if (elapsed > slaMs) pushFinding("stale", "run_overdue_sla", elapsed, slaMs);
      }
    }
  }

  const ownerQuotas: OwnerQuotaAudit[] = [...activeByOwner.entries()]
    .filter(([owner]) => !ownerFilter || owner === ownerFilter)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([owner, rows]) => {
      const oldestFirst = [...rows].sort((a, b) => {
        const ca = parseMs(a.created) ?? 0;
        const cb = parseMs(b.created) ?? 0;
        return ca !== cb ? ca - cb : a.id.localeCompare(b.id);
      });
      const ids = oldestFirst.map((r) => r.id);
      const excess = Math.max(0, ids.length - ownerQuota);
      return {
        owner,
        active_count: ids.length,
        limit: ownerQuota,
        exceeded: excess > 0,
        excess,
        instance_ids: ids,
        oldest_excess_ids: excess > 0 ? ids.slice(0, excess) : [],
      };
    });

  // #440 (#205 S4): legacy-repo rows are the S1 bridge, not registry packs (S5 retires them).
  let unregisteredActive: UnregisteredActive[] | undefined;
  if (opts.packs) {
    const stateByRef = new Map(opts.packs.map((p) => [`${p.name}@${p.version}`, p.state]));
    unregisteredActive = [];
    for (const inst of scopedInsts) {
      if (inst.state !== "active" || inst.kind !== "pack") continue;
      const packState = stateByRef.get(`${inst.pack}@${inst.pack_version}`);
      if (packState === "active") continue;
      unregisteredActive.push({
        instance_id: inst.id, pack: inst.pack, pack_version: inst.pack_version, scope: inst.scope,
        owner: (inst.owner || "").trim(), pack_status: packState === undefined ? "not_registered" : "retired",
      });
    }
  }

  return {
    read_only: true,
    evaluated_at: nowIso,
    policy: {
      draft_ttl_days: draftTtlDays,
      sla_multiplier: slaMultiplier,
      default_stale_days: defaultStaleDays,
      orphan_grace_days: orphanGraceDays,
      owner_active_quota: ownerQuota,
      active_owners_checked: activeOwners !== null,
    },
    summary: {
      instances_total: scopedInsts.length,
      by_state: byState,
      findings_total: findings.length,
      by_reason: byReason,
      quota_exceeded_owners: ownerQuotas.filter((q) => q.exceeded).length,
      ...(unregisteredActive ? { unregistered_active: unregisteredActive.length } : {}),
    },
    findings,
    owner_quotas: ownerQuotas,
    ...(unregisteredActive ? { unregistered_active: unregisteredActive } : {}),
  };
}

/**
 * Pure read-only retention keep-set planner.
 * Always computes cross-instance shared-digest protection across ALL registry runs before
 * filtering output to a single instance or scope, so shared blobs are never falsely marked reclaimable.
 */
export function planVerifierRetention(
  instances: LifecycleInstanceRow[],
  runs: LifecycleRunRow[],
  leases: LifecycleLeaseRow[],
  opts: RetentionOptions = {}
): RetentionPlan {
  const keepLast = opts.keep_last ?? S3_D3_DEFAULTS.keep_last;
  const releaseSet = new Set([...(opts.release_run_ids ?? [])].map((s) => s.trim()).filter(Boolean));

  const leaseByInst = new Map<string, LifecycleLeaseRow>();
  for (const l of leases) leaseByInst.set(l.instance_id, l);

  const runsByInst = new Map<string, LifecycleRunRow[]>();
  for (const r of runs) {
    const arr = runsByInst.get(r.instance_id) ?? [];
    arr.push(r);
    runsByInst.set(r.instance_id, arr);
  }

  // Pass 1: classify every run across ALL instances to build the global protected-digest set.
  const allInsts = [...instances].sort((a, b) => a.id.localeCompare(b.id));
  const reasonsByRunId = new Map<string, RetentionKeepReason[]>();
  const sortedRunsByInst = new Map<string, LifecycleRunRow[]>();
  const globalKeptDigests = new Set<string>();

  for (const inst of allInsts) {
    const instRuns = [...(runsByInst.get(inst.id) ?? [])].sort(compareRunsDesc);
    sortedRunsByInst.set(inst.id, instRuns);
    const lease = leaseByInst.get(inst.id);
    const flipIndexes = new Set<number>();
    for (let i = 0; i < instRuns.length - 1; i++) {
      if (instRuns[i].verdict !== instRuns[i + 1].verdict) {
        flipIndexes.add(i);
        flipIndexes.add(i + 1);
      }
    }

    for (let i = 0; i < instRuns.length; i++) {
      const r = instRuns[i];
      // Already intentionally reclaimed to a SHA pointer: bytes are gone; never keep, never mark pending_recovery, never protect digests.
      if (r.publish_state === "reclaimed") {
        reasonsByRunId.set(r.id, []);
        continue;
      }
      const reasons: RetentionKeepReason[] = [];
      if (i < keepLast) reasons.push("recent");
      if (flipIndexes.has(i)) reasons.push("flip");
      if (releaseSet.has(r.id) || (inst.last_run_id !== null && r.id === inst.last_run_id)) reasons.push("release");
      if (
        r.publish_state === "pending" ||
        r.publish_state === "evidence_unavailable" ||
        (lease?.terminal_run_id && lease.terminal_run_id === r.id)
      ) {
        reasons.push("pending_recovery");
      }
      reasonsByRunId.set(r.id, reasons);
      if (reasons.length > 0) {
        for (const d of runDigests(r)) globalKeptDigests.add(d);
      }
    }
  }

  // Pass 2: project filtered instances & compute per-run shared-ref vs reclaimable digests.
  const filteredInsts = allInsts.filter((inst) => {
    if (opts.instance_id && inst.id !== opts.instance_id) return false;
    if (opts.scope && inst.scope !== opts.scope) return false;
    return true;
  });

  const planInstances: RetentionInstancePlan[] = [];
  const reclaimableAll = new Set<string>();
  const sharedProtectedAll = new Set<string>();
  let runsTotal = 0;
  let keepTotal = 0;
  let pruneTotal = 0;
  let reclaimedTotal = 0;

  for (const inst of filteredInsts) {
    const instRuns = sortedRunsByInst.get(inst.id) ?? [];
    const entries: RetentionRunEntry[] = [];
    let keepCount = 0;
    let pruneCount = 0;
    let reclaimedCount = 0;

    for (const r of instRuns) {
      if (r.publish_state === "reclaimed") {
        reclaimedCount++;
        entries.push({
          run_id: r.id,
          instance_id: inst.id,
          verdict: r.verdict,
          judged_at: r.judged_at,
          action: "reclaimed",
          reasons: [],
          publish_state: "reclaimed",
          evidence_ref: r.evidence_ref || "",
          payload_sha256: r.payload_sha256 || "",
          archive_sha256: r.archive_sha256 || "",
          shared_digests_protected: [],
          reclaimable_digests: [],
        });
        continue;
      }

      const reasons = reasonsByRunId.get(r.id) ?? [];
      const keep = reasons.length > 0;
      const digests = runDigests(r);
      const sharedProtected = keep ? [] : digests.filter((d) => globalKeptDigests.has(d));
      const reclaimable = keep ? [] : digests.filter((d) => !globalKeptDigests.has(d));
      for (const d of sharedProtected) sharedProtectedAll.add(d);
      for (const d of reclaimable) reclaimableAll.add(d);

      if (keep) keepCount++;
      else pruneCount++;

      entries.push({
        run_id: r.id,
        instance_id: inst.id,
        verdict: r.verdict,
        judged_at: r.judged_at,
        action: keep ? "keep" : "prune_to_sha_pointer",
        reasons,
        publish_state: r.publish_state || "ready",
        evidence_ref: r.evidence_ref || "",
        payload_sha256: r.payload_sha256 || "",
        archive_sha256: r.archive_sha256 || "",
        shared_digests_protected: sharedProtected,
        reclaimable_digests: reclaimable,
      });
    }

    runsTotal += instRuns.length;
    keepTotal += keepCount;
    pruneTotal += pruneCount;
    reclaimedTotal += reclaimedCount;
    planInstances.push({
      instance_id: inst.id,
      pack: inst.pack,
      scope: inst.scope,
      state: inst.state,
      total_runs: instRuns.length,
      keep_count: keepCount,
      prune_count: pruneCount,
      reclaimed_count: reclaimedCount,
      runs: entries,
    });
  }

  const reclaimableList = [...reclaimableAll].sort();
  const sharedProtectedList = [...sharedProtectedAll].sort();
  const policy = { keep_last: keepLast, release_run_ids: [...releaseSet].sort() };
  const planSha = canonicalSha256({
    policy,
    reclaimable_digests: reclaimableList,
    shared_digests_protected: sharedProtectedList,
    instances: planInstances.map((i) => ({
      instance_id: i.instance_id,
      runs: i.runs.map((r) => ({
        run_id: r.run_id,
        action: r.action,
        reasons: r.reasons,
        shared_digests_protected: r.shared_digests_protected,
        reclaimable_digests: r.reclaimable_digests,
      })),
    })),
  });

  return {
    read_only: true,
    plan_sha256: planSha,
    irreversible_note: IRREVERSIBLE_SHA_NOTE,
    policy,
    summary: {
      instances_planned: planInstances.length,
      runs_total: runsTotal,
      keep_total: keepTotal,
      prune_total: pruneTotal,
      reclaimed_total: reclaimedTotal,
      shared_digests_protected_total: sharedProtectedList.length,
      reclaimable_digests_total: reclaimableList.length,
    },
    reclaimable_digests: reclaimableList,
    shared_digests_protected: sharedProtectedList,
    instances: planInstances,
  };
}

// ---------------------------------------------------------------- #205 S5 Slice 3: cutover-check

export interface CutoverInstanceRow {
  id: string;
  kind: string;
  scope: string;
  pack: string;
  pack_version: string;
  target: string;
  owner: string;
  state: string;
  created: string;
}

export interface CutoverRunRow {
  id: string;
  instance_id: string;
  verdict: string;
  judged_at: string;
  target_sha: string;
  created: string;
  publish_state?: string;
}

export type CutoverParity =
  | "verdict_mismatch"
  | "unbound"
  | "target_sha_mismatch"
  | "awaiting_pack_run"
  | "awaiting_legacy_run"
  | "matched";

export interface CutoverRunSummary {
  id: string;
  verdict: string;
  target_sha: string;
  judged_at: string;
}

export interface CutoverItem {
  legacy_id: string;
  pack: string;
  scope: string;
  owner: string;
  state: string;
  target: string;
  parity: CutoverParity;
  legacy_run: CutoverRunSummary | null;
  matched_pack_id: string | null;
  matched_pack_ref: string | null;
  pack_run: CutoverRunSummary | null;
  candidate_pack_ids: string[];
}

export interface CutoverReport {
  read_only: true;
  ready: boolean;
  filters: { owner: string | null; scope: string | null };
  active_legacy_count: number;
  open_legacy_count: number;
  retired_legacy_count: number;
  total_legacy_count: number;
  active_pack_count: number;
  total_pack_count: number;
  summary: Record<CutoverParity, number>;
  items: CutoverItem[];
}

const CUTOVER_CLOSED = new Set(["retired", "archived"]);
const PARITY_ORDER: Record<CutoverParity, number> = {
  verdict_mismatch: 0,
  unbound: 1,
  target_sha_mismatch: 2,
  awaiting_pack_run: 3,
  awaiting_legacy_run: 4,
  matched: 5,
};

function isConfirmedRun(r: CutoverRunRow): boolean {
  const s = (r.publish_state ?? "").trim();
  return s === "" || s === "ready" || s === "published" || s === "reclaimed";
}

function summarizeRun(r: CutoverRunRow | null): CutoverRunSummary | null {
  return r ? { id: r.id, verdict: r.verdict, target_sha: r.target_sha, judged_at: r.judged_at } : null;
}

/**
 * #205 S5 Slice 3: pure read-only dual-run parity & cutover readiness evaluator.
 *
 * Indexes ALL live `pack` instances by canonical `target` (so a global pack or another owner's
 * registered replacement is never hidden by `--scope`/`--owner` filters on the legacy inventory),
 * ignores unconfirmed `pending`/`evidence_unavailable` runs, and reports whether `open_legacy_count === 0`.
 */
export function evaluateCutoverReadiness(
  instances: CutoverInstanceRow[],
  runs: CutoverRunRow[],
  opts: { owner?: string; scope?: string } = {}
): CutoverReport {
  const ownerFilter = opts.owner?.trim() || null;
  const scopeFilter = opts.scope?.trim() || null;

  // Latest confirmed run per instance (judged_at DESC, created DESC, id DESC).
  const latestByInst = new Map<string, CutoverRunRow>();
  for (const r of runs) {
    if (!isConfirmedRun(r)) continue;
    const prev = latestByInst.get(r.instance_id);
    if (!prev || compareRunsDesc(r as LifecycleRunRow, prev as LifecycleRunRow) < 0) {
      latestByInst.set(r.instance_id, r);
    }
  }

  const allPacks = instances.filter((i) => i.kind === "pack");
  const livePacksByTarget = new Map<string, CutoverInstanceRow[]>();
  for (const p of allPacks) {
    if (CUTOVER_CLOSED.has(p.state)) continue;
    const t = (p.target || "").trim();
    if (!t) continue;
    const list = livePacksByTarget.get(t) ?? [];
    list.push(p);
    livePacksByTarget.set(t, list);
  }
  for (const list of livePacksByTarget.values()) list.sort((a, b) => a.id.localeCompare(b.id));

  const scopedLegacy = instances.filter((i) => {
    if (i.kind !== "legacy-repo") return false;
    if (ownerFilter && i.owner !== ownerFilter) return false;
    if (scopeFilter && i.scope !== scopeFilter) return false;
    return true;
  });

  const scopedPacks = allPacks.filter((i) => {
    if (ownerFilter && i.owner !== ownerFilter) return false;
    if (scopeFilter && i.scope !== scopeFilter) return false;
    return true;
  });

  const summary: Record<CutoverParity, number> = {
    verdict_mismatch: 0,
    unbound: 0,
    target_sha_mismatch: 0,
    awaiting_pack_run: 0,
    awaiting_legacy_run: 0,
    matched: 0,
  };

  let activeLegacy = 0;
  let openLegacy = 0;
  let retiredLegacy = 0;
  const items: CutoverItem[] = [];

  for (const leg of scopedLegacy) {
    if (CUTOVER_CLOSED.has(leg.state)) {
      retiredLegacy++;
      continue;
    }
    openLegacy++;
    if (leg.state === "active") activeLegacy++;

    const target = (leg.target || "").trim();
    const candidates = target ? (livePacksByTarget.get(target) ?? []) : [];
    const legRun = latestByInst.get(leg.id) ?? null;

    let parity: CutoverParity = "unbound";
    let bestPack: CutoverInstanceRow | null = null;
    let bestPackRun: CutoverRunRow | null = null;

    if (candidates.length === 0) {
      parity = "unbound";
    } else if (!legRun) {
      parity = "awaiting_legacy_run";
      bestPack = candidates[0];
      bestPackRun = latestByInst.get(bestPack.id) ?? null;
    } else {
      // Pick the best replacement candidate: matched > verdict_mismatch > target_sha_mismatch > awaiting_pack_run (id ASC tie-break).
      const rank: Record<CutoverParity, number> = {
        matched: 0,
        verdict_mismatch: 1,
        target_sha_mismatch: 2,
        awaiting_pack_run: 3,
        awaiting_legacy_run: 4,
        unbound: 5,
      };
      let bestRank = 99;
      for (const cand of candidates) {
        const cRun = latestByInst.get(cand.id) ?? null;
        let cParity: CutoverParity;
        if (!cRun) {
          cParity = "awaiting_pack_run";
        } else if (legRun.target_sha && cRun.target_sha && legRun.target_sha === cRun.target_sha) {
          cParity = legRun.verdict === cRun.verdict ? "matched" : "verdict_mismatch";
        } else {
          cParity = "target_sha_mismatch";
        }
        if (rank[cParity] < bestRank) {
          bestRank = rank[cParity];
          parity = cParity;
          bestPack = cand;
          bestPackRun = cRun;
        }
      }
    }

    summary[parity]++;
    items.push({
      legacy_id: leg.id,
      pack: leg.pack,
      scope: leg.scope,
      owner: leg.owner,
      state: leg.state,
      target,
      parity,
      legacy_run: summarizeRun(legRun),
      matched_pack_id: bestPack?.id ?? null,
      matched_pack_ref: bestPack ? `${bestPack.pack}@${bestPack.pack_version}` : null,
      pack_run: summarizeRun(bestPackRun),
      candidate_pack_ids: candidates.map((c) => c.id),
    });
  }

  items.sort((a, b) => PARITY_ORDER[a.parity] - PARITY_ORDER[b.parity] || a.legacy_id.localeCompare(b.legacy_id));

  return {
    read_only: true,
    ready: openLegacy === 0,
    filters: { owner: ownerFilter, scope: scopeFilter },
    active_legacy_count: activeLegacy,
    open_legacy_count: openLegacy,
    retired_legacy_count: retiredLegacy,
    total_legacy_count: scopedLegacy.length,
    active_pack_count: scopedPacks.filter((p) => p.state === "active" || p.state === "graduated").length,
    total_pack_count: scopedPacks.length,
    summary,
    items,
  };
}

// ---------------------------------------------------------------- #205 S5 Slice 4: registry fleet aggregation

export type FleetStatus = "fail" | "orphaned" | "stale" | "missing_run" | "pass";
export type FleetVerdict = "PASS" | "FAIL" | "EMPTY";

export interface FleetItem {
  id: string;
  kind: string;
  pack: string;
  pack_version: string;
  scope: string;
  target: string;
  owner: string;
  state: string;
  fleet_status: FleetStatus;
  latest_run: CutoverRunSummary | null;
}

export interface FleetScopeRollup {
  scope: string;
  verdict: FleetVerdict;
  evaluated: number;
  pass: number;
  fail: number;
  missing_run: number;
  stale: number;
  orphaned: number;
  pack_count: number;
  legacy_count: number;
}

export interface FleetReport {
  read_only: true;
  verdict: FleetVerdict;
  registry_only: boolean;
  filters: { owner: string | null; scope: string | null; kind: string | null };
  pack_active_count: number;
  legacy_active_count: number;
  counts: {
    total: number;
    evaluated: number;
    pass: number;
    fail: number;
    missing_run: number;
    stale: number;
    orphaned: number;
    draft_excluded: number;
    retired_excluded: number;
    unconfirmed_runs_skipped: number;
  };
  by_scope: FleetScopeRollup[];
  items: FleetItem[];
}

const FLEET_STATUS_ORDER: Record<FleetStatus, number> = {
  fail: 0,
  orphaned: 1,
  stale: 2,
  missing_run: 3,
  pass: 4,
};

/**
 * #205 S5 Slice 4: pure read-only registry-backed fleet M-criteria aggregation
 * (`docs/reviews/verifier-scale-plan.md` §0.3 & §7 S5).
 *
 * Excludes `retired`/`archived` and `draft` instances (reported transparently in counts),
 * skips unconfirmed S2 runs (`pending`/`evidence_unavailable`), and classifies every
 * live instance (`active`/`graduated`/`stale`/`orphaned`) with strict priority:
 * `fail` > `orphaned` > `stale` > `missing_run` > `pass`.
 */
export function evaluateVerifierFleet(
  instances: CutoverInstanceRow[],
  runs: CutoverRunRow[],
  opts: { owner?: string; scope?: string; kind?: string } = {}
): FleetReport {
  const ownerFilter = opts.owner?.trim() || null;
  const scopeFilter = opts.scope?.trim() || null;
  const kindFilter = opts.kind?.trim() || null;

  const filtered = instances.filter((i) => {
    if (ownerFilter && i.owner !== ownerFilter) return false;
    if (scopeFilter && i.scope !== scopeFilter) return false;
    if (kindFilter && i.kind !== kindFilter) return false;
    return true;
  });

  const filteredIds = new Set(filtered.map((i) => i.id));
  const latestByInst = new Map<string, CutoverRunRow>();
  let unconfirmedSkipped = 0;
  for (const r of runs) {
    if (!filteredIds.has(r.instance_id)) continue;
    if (!isConfirmedRun(r)) {
      unconfirmedSkipped++;
      continue;
    }
    const prev = latestByInst.get(r.instance_id);
    if (!prev || compareRunsDesc(r as LifecycleRunRow, prev as LifecycleRunRow) < 0) {
      latestByInst.set(r.instance_id, r);
    }
  }

  let draftExcluded = 0;
  let retiredExcluded = 0;
  let packActive = 0;
  let legacyActive = 0;
  const countsByStatus: Record<FleetStatus, number> = {
    fail: 0,
    orphaned: 0,
    stale: 0,
    missing_run: 0,
    pass: 0,
  };
  const scopeMap = new Map<string, FleetScopeRollup>();
  const items: FleetItem[] = [];

  for (const inst of filtered) {
    if (CUTOVER_CLOSED.has(inst.state)) {
      retiredExcluded++;
      continue;
    }
    if (inst.state === "draft") {
      draftExcluded++;
      continue;
    }

    if (inst.kind === "legacy-repo") legacyActive++;
    else packActive++;

    const latest = latestByInst.get(inst.id) ?? null;
    let status: FleetStatus;
    if (latest && latest.verdict !== "PASS") {
      status = "fail";
    } else if (inst.state === "orphaned") {
      status = "orphaned";
    } else if (inst.state === "stale") {
      status = "stale";
    } else if (!latest) {
      status = "missing_run";
    } else {
      status = "pass";
    }

    countsByStatus[status]++;
    items.push({
      id: inst.id,
      kind: inst.kind,
      pack: inst.pack,
      pack_version: inst.pack_version,
      scope: inst.scope,
      target: (inst.target || "").trim(),
      owner: inst.owner,
      state: inst.state,
      fleet_status: status,
      latest_run: summarizeRun(latest),
    });

    let sc = scopeMap.get(inst.scope);
    if (!sc) {
      sc = {
        scope: inst.scope,
        verdict: "PASS",
        evaluated: 0,
        pass: 0,
        fail: 0,
        missing_run: 0,
        stale: 0,
        orphaned: 0,
        pack_count: 0,
        legacy_count: 0,
      };
      scopeMap.set(inst.scope, sc);
    }
    sc.evaluated++;
    sc[status]++;
    if (inst.kind === "legacy-repo") sc.legacy_count++;
    else sc.pack_count++;
  }

  const byScope = [...scopeMap.values()]
    .map((sc) => ({
      ...sc,
      verdict: (sc.evaluated === 0
        ? "EMPTY"
        : sc.fail === 0 && sc.missing_run === 0 && sc.stale === 0 && sc.orphaned === 0
          ? "PASS"
          : "FAIL") as FleetVerdict,
    }))
    .sort((a, b) => a.scope.localeCompare(b.scope));

  items.sort(
    (a, b) =>
      FLEET_STATUS_ORDER[a.fleet_status] - FLEET_STATUS_ORDER[b.fleet_status] ||
      a.scope.localeCompare(b.scope) ||
      a.id.localeCompare(b.id)
  );

  const evaluated = items.length;
  const verdict: FleetVerdict =
    evaluated === 0
      ? "EMPTY"
      : countsByStatus.fail === 0 &&
          countsByStatus.missing_run === 0 &&
          countsByStatus.stale === 0 &&
          countsByStatus.orphaned === 0
        ? "PASS"
        : "FAIL";

  return {
    read_only: true,
    verdict,
    registry_only: evaluated > 0 && legacyActive === 0,
    filters: { owner: ownerFilter, scope: scopeFilter, kind: kindFilter },
    pack_active_count: packActive,
    legacy_active_count: legacyActive,
    counts: {
      total: filtered.length,
      evaluated,
      pass: countsByStatus.pass,
      fail: countsByStatus.fail,
      missing_run: countsByStatus.missing_run,
      stale: countsByStatus.stale,
      orphaned: countsByStatus.orphaned,
      draft_excluded: draftExcluded,
      retired_excluded: retiredExcluded,
      unconfirmed_runs_skipped: unconfirmedSkipped,
    },
    by_scope: byScope,
    items,
  };
}
