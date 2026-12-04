/**
 * #205 S2 (first slice): Central PostgreSQL verifier lease fencing and operation receipts.
 *
 * Implements the transactional lease protocol defined in docs/reviews/verifier-s2-lease-plan.md:
 *   - D1: Central PG is the sole write authority for S2 leases (SQLite is refused fail-closed, rc=2).
 *   - Unified lock order: lock verifier_instances row FOR UPDATE, then lock/upsert verifier_leases,
 *     then write verifier_op_receipts + events audit in ONE transaction.
 *   - Linearization clock: ONE materialized PG clock_timestamp() sampled AFTER locks are acquired;
 *     expires_at <= t_decision is expired (never client clock, never transaction_timestamp/now()).
 *   - Monotonic BigInt generation: never reset, never deleted on release/retire; decimal-string
 *     encoded across JS/JSON boundaries with explicit overflow refusal (no wraparound, no Number rounding).
 *   - Lost-ACK reconciliation: mutating ops require op_id; active same-op replay returns the original
 *     receipt with duplicate:true without extending expiry or appending audit; expired/superseded
 *     write replay is refused as stale_acquisition/inactive; read-only receipt lookup returns
 *     historical:true and live authority:boolean without mutating anything.
 */
import { createHash, randomBytes } from "node:crypto";
import type { DataSource, EntityManager } from "typeorm";
import { ormDialect } from "../../../core/database/src/orm";
import { logEvent, runTx } from "./writes";

export const MIN_LEASE_TTL_SECONDS = 1;
export const MAX_LEASE_TTL_SECONDS = 3600;
export const DEFAULT_LEASE_TTL_SECONDS = 60;
/** PostgreSQL signed 64-bit bigint upper bound (2^63 - 1). */
export const MAX_PG_BIGINT = 9223372036854775807n;

export type VerifierLeaseReason =
  | "unauthorized"
  | "invalid"
  | "conflict"
  | "inactive"
  | "busy"
  | "stale_acquisition"
  | "not_found"
  | "process_error";

export class VerifierLeaseError extends Error {
  readonly rc: 1 | 2;
  readonly reason: VerifierLeaseReason;
  constructor(rc: 1 | 2, reason: VerifierLeaseReason, message: string) {
    super(message);
    this.name = "VerifierLeaseError";
    this.rc = rc;
    this.reason = reason;
  }
}

export interface LeaseTestHooks {
  afterLocks?: () => Promise<void>;
  afterLeaseWrite?: () => Promise<void>;
  afterReceiptWrite?: () => Promise<void>;
  afterAuditWrite?: () => Promise<void>;
}

export interface LeaseClaimInput {
  instance_id: string;
  holder: string;
  op_id: string;
  ttl_seconds?: number;
  attempt_id?: string;
}

export interface LeaseRenewInput {
  instance_id: string;
  holder: string;
  generation: string | bigint;
  op_id: string;
  ttl_seconds?: number;
  registry_id?: string;
  registry_incarnation?: string;
  incarnation?: string;
}

export interface LeaseReleaseInput {
  instance_id: string;
  holder: string;
  generation: string | bigint;
  op_id: string;
  registry_id?: string;
  registry_incarnation?: string;
  incarnation?: string;
}

export interface LeaseReceiptLookupInput {
  op_id: string;
  holder: string;
}

export interface LeaseReceiptPayload {
  registry_id: string;
  registry_incarnation: string;
  instance_id: string;
  incarnation: string;
  binding_rev: number;
  holder: string;
  generation: string;
  attempt_id: string | null;
  expires_at: string | null;
  claimed_at: string | null;
  op_id: string;
  ttl_seconds?: number;
  released_generation?: string;
  released_at?: string;
}

/** Deterministic JSON serialization for request hashing (sorted object keys). */
function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
  const keys = Object.keys(v as Record<string, unknown>).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson((v as Record<string, unknown>)[k])).join(",") + "}";
}

export function canonicalRequestHash(payload: Record<string, unknown>): string {
  return createHash("sha256").update(canonicalJson(payload), "utf8").digest("hex");
}

const TOKEN_RE = /^[A-Za-z0-9._:@/-]{1,128}$/;

export function validateToken(raw: unknown, field: string): string {
  if (typeof raw !== "string") throw new VerifierLeaseError(2, "invalid", `${field} is required`);
  const s = raw.trim();
  if (!s || !TOKEN_RE.test(s)) {
    throw new VerifierLeaseError(2, "invalid", `${field} must match [A-Za-z0-9._:@/-]{1,128}`);
  }
  return s;
}

export function validateTtlSeconds(raw: unknown): number {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_LEASE_TTL_SECONDS;
  if (typeof raw === "boolean") throw new VerifierLeaseError(2, "invalid", "--ttl must be an integer number of seconds");
  const str = String(raw).trim();
  if (!/^-?\d+$/.test(str)) {
    throw new VerifierLeaseError(2, "invalid", `--ttl must be a finite integer in ${MIN_LEASE_TTL_SECONDS}..${MAX_LEASE_TTL_SECONDS}, got: ${str}`);
  }
  const n = Number(str);
  if (!Number.isSafeInteger(n) || n < MIN_LEASE_TTL_SECONDS || n > MAX_LEASE_TTL_SECONDS) {
    throw new VerifierLeaseError(2, "invalid", `--ttl must be between ${MIN_LEASE_TTL_SECONDS} and ${MAX_LEASE_TTL_SECONDS} seconds, got: ${str}`);
  }
  return n;
}

/** Parse a non-negative PG bigint generation strictly without passing through JS Number. */
export function parseGeneration(raw: unknown, field = "generation"): bigint {
  if (typeof raw === "bigint") {
    if (raw < 1n || raw > MAX_PG_BIGINT) throw new VerifierLeaseError(2, "invalid", `${field} must be in 1..${MAX_PG_BIGINT.toString()}`);
    return raw;
  }
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 1) {
      throw new VerifierLeaseError(2, "invalid", `${field} must be passed as a positive decimal string (BigInt-safe)`);
    }
    return BigInt(raw);
  }
  if (typeof raw !== "string") throw new VerifierLeaseError(2, "invalid", `${field} is required`);
  const s = raw.trim();
  if (!/^[1-9]\d*$/.test(s)) throw new VerifierLeaseError(2, "invalid", `${field} must be a positive decimal integer string, got: ${s}`);
  const b = BigInt(s);
  if (b > MAX_PG_BIGINT) throw new VerifierLeaseError(2, "invalid", `${field} exceeds PG bigint upper bound (${MAX_PG_BIGINT.toString()})`);
  return b;
}

export function nextGeneration(current: bigint): bigint {
  if (current < 0n) throw new VerifierLeaseError(2, "conflict", "invalid negative lease generation");
  if (current >= MAX_PG_BIGINT) {
    throw new VerifierLeaseError(2, "conflict", `lease generation reached PG bigint upper bound (${MAX_PG_BIGINT.toString()}); refusing wraparound`);
  }
  return current + 1n;
}

function requirePgDialect(ds: DataSource): void {
  if (ormDialect(ds) !== "postgres") {
    throw new VerifierLeaseError(2, "invalid", "verify lease requires central PG (YGL_DB_URL) — SQLite does not grant S2 leases (#205 D1)");
  }
}

/** TypeORM PG EntityManager.query() returns `[rows, affectedCount]` for UPDATE...RETURNING
 *  and `rows` for INSERT...RETURNING / SELECT; normalize both forms safely. */
function pgReturnedRows<T = any>(res: unknown): T[] {
  if (!Array.isArray(res)) return [];
  if (res.length === 2 && Array.isArray(res[0]) && typeof res[1] === "number") return res[0] as T[];
  return res as T[];
}

function redactPgError(err: any): VerifierLeaseError {
  if (err instanceof VerifierLeaseError) return err;
  const code = String(err?.code || err?.driverError?.code || "");
  if (code === "23505") {
    return new VerifierLeaseError(2, "conflict", "operation or lease uniqueness conflict — inspect existing receipt before retrying");
  }
  if (code === "55P03" || code === "40P01" || code === "57014" || code === "40001") {
    return new VerifierLeaseError(1, "process_error", `PG transaction/lock error (${code}) — retry with the same op_id after checking receipt`);
  }
  const raw = String(err?.message || err || "PG lease error").replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, "postgres://[redacted]");
  return new VerifierLeaseError(1, "process_error", raw);
}

/** Ensure stable registry identity keys exist in `meta` inside an open PG transaction. */
export async function ensureRegistryIdentityPg(mgr: EntityManager): Promise<{ registry_id: string; registry_incarnation: string }> {
  await mgr.query(
    `INSERT INTO meta(key, value) VALUES('verifier.registry_id', $1) ON CONFLICT (key) DO NOTHING`,
    [`reg_${randomBytes(12).toString("hex")}`]
  );
  await mgr.query(
    `INSERT INTO meta(key, value) VALUES('verifier.registry_incarnation', $1) ON CONFLICT (key) DO NOTHING`,
    [`rinc_${randomBytes(12).toString("hex")}`]
  );
  const rows = (await mgr.query(
    `SELECT key, value FROM meta WHERE key IN ('verifier.registry_id', 'verifier.registry_incarnation')`
  )) as Array<{ key: string; value: string }>;
  const map = new Map(rows.map((r) => [r.key, r.value]));
  return {
    registry_id: map.get("verifier.registry_id") || "",
    registry_incarnation: map.get("verifier.registry_incarnation") || "",
  };
}

/**
 * C9 controlled recovery helper: rotate the registry incarnation and invalidate all live leases
 * across the registry in a deterministic instance_id lock order, preserving generation high-water marks.
 */
export async function rotateRegistryIncarnation(
  ds: DataSource,
  reason: string
): Promise<{ registry_id: string; previous_incarnation: string; registry_incarnation: string; invalidated: number }> {
  requirePgDialect(ds);
  const note = String(reason || "").trim();
  if (!note) throw new VerifierLeaseError(2, "invalid", "rotation reason is required");
  try {
    return await runTx(ds, async (mgr) => {
      const before = await ensureRegistryIdentityPg(mgr);
      const nextInc = `rinc_${randomBytes(12).toString("hex")}`;
      // Deterministic lock order across all lease rows to avoid deadlocks with single-instance ops.
      const locked = (await mgr.query(
        `SELECT l.instance_id, l.generation::text AS generation
         FROM verifier_leases l
         JOIN verifier_instances i ON i.id = l.instance_id
         ORDER BY i.id ASC
         FOR UPDATE OF i, l`
      )) as Array<{ instance_id: string; generation: string }>;
      for (const r of locked) nextGeneration(BigInt(r.generation));
      await mgr.query(
        `UPDATE meta SET value = $1 WHERE key = 'verifier.registry_incarnation'`,
        [nextInc]
      );
      let invalidated = 0;
      if (locked.length) {
        const res = pgReturnedRows<{ instance_id: string }>(
          await mgr.query(
            `WITH decision AS MATERIALIZED (SELECT clock_timestamp() AS t)
             UPDATE verifier_leases
             SET generation = generation + 1,
                 holder = NULL,
                 attempt_id = NULL,
                 expires_at = NULL,
                 claimed_at = NULL,
                 claim_op_id = NULL,
                 updated = to_char((SELECT t FROM decision) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
             RETURNING instance_id`
          )
        );
        invalidated = res.length;
      }
      await logEvent(mgr, "verifier.registry.rotate", "verifier_registry", before.registry_id, {
        previous_incarnation: before.registry_incarnation,
        registry_incarnation: nextInc,
        invalidated,
        reason: note,
      });
      return {
        registry_id: before.registry_id,
        previous_incarnation: before.registry_incarnation,
        registry_incarnation: nextInc,
        invalidated,
      };
    });
  } catch (e) {
    throw redactPgError(e);
  }
}

async function checkLiveAuthority(
  mgr: EntityManager,
  reg: { registry_id: string; registry_incarnation: string },
  saved: LeaseReceiptPayload,
  holder: string
): Promise<{ live: boolean; instance_state: string | null }> {
  const instRows = (await mgr.query(
    `SELECT id, state, incarnation FROM verifier_instances WHERE id = $1 FOR UPDATE`,
    [saved.instance_id]
  )) as Array<{ id: string; state: string; incarnation: string }>;
  const inst = instRows[0];
  if (!inst) return { live: false, instance_state: null };
  const leaseRows = (await mgr.query(
    `SELECT instance_id, generation::text AS generation, holder, terminal_run_id,
            (expires_at IS NOT NULL AND expires_at::timestamptz > clock_timestamp()) AS is_live
     FROM verifier_leases
     WHERE instance_id = $1
     FOR UPDATE`,
    [saved.instance_id]
  )) as Array<{ instance_id: string; generation: string; holder: string | null; terminal_run_id: string | null; is_live: boolean }>;
  const lease = leaseRows[0];
  const live = Boolean(
    inst.state === "active" &&
      reg.registry_id === saved.registry_id &&
      reg.registry_incarnation === saved.registry_incarnation &&
      inst.incarnation === saved.incarnation &&
      lease &&
      lease.holder === holder &&
      lease.generation === String(saved.generation) &&
      lease.terminal_run_id === null &&
      lease.is_live === true
  );
  return { live, instance_state: inst.state };
}

/**
 * Claim a lease on an active verifier instance in Central PG.
 * Single-statement conditional upsert using PG clock_timestamp() after acquiring the instance row lock.
 */
export async function verifierLeaseClaim(
  ds: DataSource,
  input: LeaseClaimInput,
  hooks?: LeaseTestHooks
): Promise<LeaseReceiptPayload & { duplicate: boolean }> {
  requirePgDialect(ds);
  const instanceId = validateToken(input.instance_id, "instance_id");
  const holder = validateToken(input.holder, "holder");
  const opId = validateToken(input.op_id, "op_id");
  const ttlSeconds = validateTtlSeconds(input.ttl_seconds);
  const attemptId = input.attempt_id !== undefined ? validateToken(input.attempt_id, "attempt_id") : `att_${opId}`;
  const reqHash = canonicalRequestHash({ kind: "claim", instance_id: instanceId, holder, ttl_seconds: ttlSeconds, attempt_id: attemptId });

  try {
    return await runTx(ds, async (mgr) => {
      const reg = await ensureRegistryIdentityPg(mgr);

      // 1. Check durable operation receipt for idempotent replay or conflict.
      const priorRows = (await mgr.query(
        `SELECT op_id, instance_id, kind, actor, request_sha256, generation::text AS generation, outcome, result_json
         FROM verifier_op_receipts WHERE op_id = $1`,
        [opId]
      )) as Array<{ op_id: string; instance_id: string; kind: string; actor: string; request_sha256: string; generation: string; outcome: string; result_json: string }>;
      if (priorRows.length) {
        const prior = priorRows[0];
        if (prior.kind !== "claim" || prior.instance_id !== instanceId || prior.actor !== holder || prior.request_sha256 !== reqHash) {
          throw new VerifierLeaseError(2, "conflict", `op_id ${opId} already exists with different parameters or actor`);
        }
        const saved = JSON.parse(prior.result_json) as LeaseReceiptPayload;
        const auth = await checkLiveAuthority(mgr, reg, saved, holder);
        if (auth.live) return { ...saved, duplicate: true };
        throw new VerifierLeaseError(
          2,
          auth.instance_state !== "active" ? "inactive" : "stale_acquisition",
          `claim op_id ${opId} is no longer active; use verify lease receipt for read-only history`
        );
      }

      // 2. Lock instance row first (unified lock order).
      const instRows = (await mgr.query(
        `SELECT id, state, incarnation, binding_rev FROM verifier_instances WHERE id = $1 FOR UPDATE`,
        [instanceId]
      )) as Array<{ id: string; state: string; incarnation: string; binding_rev: number }>;
      const inst = instRows[0];
      if (!inst) throw new VerifierLeaseError(2, "inactive", `verifier instance not found: ${instanceId}`);
      if (inst.state !== "active") {
        throw new VerifierLeaseError(2, "inactive", `verifier instance ${instanceId} is ${inst.state} (only active instances can be claimed)`);
      }

      // 3. Lock existing lease row (if present) and verify bigint headroom.
      const existingLease = (await mgr.query(
        `SELECT instance_id, generation::text AS generation FROM verifier_leases WHERE instance_id = $1 FOR UPDATE`,
        [instanceId]
      )) as Array<{ instance_id: string; generation: string }>;
      if (existingLease.length) nextGeneration(BigInt(existingLease[0].generation));

      if (hooks?.afterLocks) await hooks.afterLocks();

      // 4. Single conditional upsert using ONE materialized PG clock_timestamp() after lock acquisition.
      const claimedRows = pgReturnedRows<{
        instance_id: string;
        generation: string;
        holder: string;
        attempt_id: string;
        expires_at: string;
        claimed_at: string;
        claim_op_id: string;
        terminal_run_id: string | null;
        updated: string;
      }>(
        await mgr.query(
          `WITH decision AS MATERIALIZED (
             SELECT clock_timestamp() AS t
           )
           INSERT INTO verifier_leases (
             instance_id, generation, holder, attempt_id, expires_at, claimed_at, claim_op_id, terminal_run_id, updated
           )
           SELECT
             $1, 1::bigint, $2, $3,
             to_char((t + ($4 * interval '1 second')) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
             to_char(t AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
             $5, NULL,
             to_char(t AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
           FROM decision
           ON CONFLICT (instance_id) DO UPDATE SET
             generation = verifier_leases.generation + 1,
             holder = EXCLUDED.holder,
             attempt_id = EXCLUDED.attempt_id,
             expires_at = EXCLUDED.expires_at,
             claimed_at = EXCLUDED.claimed_at,
             claim_op_id = EXCLUDED.claim_op_id,
             terminal_run_id = NULL,
             updated = EXCLUDED.updated
           WHERE verifier_leases.holder IS NULL
              OR verifier_leases.expires_at IS NULL
              OR verifier_leases.expires_at::timestamptz <= (SELECT t FROM decision)
              OR verifier_leases.terminal_run_id IS NOT NULL
           RETURNING instance_id, generation::text AS generation, holder, attempt_id, expires_at, claimed_at, claim_op_id, terminal_run_id, updated`,
          [instanceId, holder, attemptId, ttlSeconds, opId]
        )
      );
      if (!claimedRows.length) {
        throw new VerifierLeaseError(2, "busy", `verifier instance ${instanceId} already holds an active lease`);
      }
      if (hooks?.afterLeaseWrite) await hooks.afterLeaseWrite();

      const lease = claimedRows[0];
      const receipt: LeaseReceiptPayload = {
        registry_id: reg.registry_id,
        registry_incarnation: reg.registry_incarnation,
        instance_id: inst.id,
        incarnation: inst.incarnation,
        binding_rev: Number(inst.binding_rev),
        holder: lease.holder,
        generation: lease.generation,
        attempt_id: lease.attempt_id,
        expires_at: lease.expires_at,
        claimed_at: lease.claimed_at,
        op_id: opId,
        ttl_seconds: ttlSeconds,
      };

      await mgr.query(
        `INSERT INTO verifier_op_receipts (op_id, instance_id, kind, actor, request_sha256, generation, outcome, result_json, created)
         VALUES ($1, $2, 'claim', $3, $4, $5::bigint, 'accepted', $6, $7)`,
        [opId, inst.id, holder, reqHash, lease.generation, JSON.stringify(receipt), lease.updated]
      );
      if (hooks?.afterReceiptWrite) await hooks.afterReceiptWrite();

      await logEvent(mgr, "verifier.lease.claim", "verifier_instance", inst.id, {
        op_id: opId,
        holder,
        generation: lease.generation,
        attempt_id: lease.attempt_id,
        expires_at: lease.expires_at,
      });
      if (hooks?.afterAuditWrite) await hooks.afterAuditWrite();

      return { ...receipt, duplicate: false };
    });
  } catch (e) {
    throw redactPgError(e);
  }
}

/**
 * Renew an active lease in Central PG without changing its generation.
 * Never revives expired/released/superseded generations; replaying the same op_id never slides expiry.
 */
export async function verifierLeaseRenew(
  ds: DataSource,
  input: LeaseRenewInput,
  hooks?: LeaseTestHooks
): Promise<LeaseReceiptPayload & { duplicate: boolean }> {
  requirePgDialect(ds);
  const instanceId = validateToken(input.instance_id, "instance_id");
  const holder = validateToken(input.holder, "holder");
  const generation = parseGeneration(input.generation, "generation");
  const genStr = generation.toString();
  const opId = validateToken(input.op_id, "op_id");
  const ttlSeconds = validateTtlSeconds(input.ttl_seconds);
  const reqHash = canonicalRequestHash({
    kind: "renew",
    instance_id: instanceId,
    holder,
    generation: genStr,
    ttl_seconds: ttlSeconds,
    registry_id: input.registry_id ?? null,
    registry_incarnation: input.registry_incarnation ?? null,
    incarnation: input.incarnation ?? null,
  });

  try {
    return await runTx(ds, async (mgr) => {
      const reg = await ensureRegistryIdentityPg(mgr);

      const priorRows = (await mgr.query(
        `SELECT op_id, instance_id, kind, actor, request_sha256, generation::text AS generation, outcome, result_json
         FROM verifier_op_receipts WHERE op_id = $1`,
        [opId]
      )) as Array<{ op_id: string; instance_id: string; kind: string; actor: string; request_sha256: string; generation: string; outcome: string; result_json: string }>;
      if (priorRows.length) {
        const prior = priorRows[0];
        if (prior.kind !== "renew" || prior.instance_id !== instanceId || prior.actor !== holder || prior.request_sha256 !== reqHash) {
          throw new VerifierLeaseError(2, "conflict", `op_id ${opId} already exists with different parameters or actor`);
        }
        const saved = JSON.parse(prior.result_json) as LeaseReceiptPayload;
        const auth = await checkLiveAuthority(mgr, reg, saved, holder);
        if (auth.live) return { ...saved, duplicate: true };
        throw new VerifierLeaseError(
          2,
          auth.instance_state !== "active" ? "inactive" : "stale_acquisition",
          `renew op_id ${opId} is no longer active; use verify lease receipt for read-only history`
        );
      }

      if (input.registry_id && input.registry_id !== reg.registry_id) {
        throw new VerifierLeaseError(2, "stale_acquisition", "registry_id mismatch (stale acquisition)");
      }
      if (input.registry_incarnation && input.registry_incarnation !== reg.registry_incarnation) {
        throw new VerifierLeaseError(2, "stale_acquisition", "registry_incarnation mismatch (stale acquisition)");
      }

      const instRows = (await mgr.query(
        `SELECT id, state, incarnation, binding_rev FROM verifier_instances WHERE id = $1 FOR UPDATE`,
        [instanceId]
      )) as Array<{ id: string; state: string; incarnation: string; binding_rev: number }>;
      const inst = instRows[0];
      if (!inst) throw new VerifierLeaseError(2, "inactive", `verifier instance not found: ${instanceId}`);
      if (inst.state !== "active") {
        throw new VerifierLeaseError(2, "inactive", `verifier instance ${instanceId} is ${inst.state}`);
      }
      if (input.incarnation && input.incarnation !== inst.incarnation) {
        throw new VerifierLeaseError(2, "stale_acquisition", "instance incarnation mismatch (stale acquisition)");
      }

      await mgr.query(`SELECT instance_id FROM verifier_leases WHERE instance_id = $1 FOR UPDATE`, [instanceId]);
      if (hooks?.afterLocks) await hooks.afterLocks();

      const updatedRows = pgReturnedRows<{
        instance_id: string;
        generation: string;
        holder: string;
        attempt_id: string | null;
        expires_at: string;
        claimed_at: string | null;
        updated: string;
      }>(
        await mgr.query(
          `WITH decision AS MATERIALIZED (
             SELECT clock_timestamp() AS t
           )
           UPDATE verifier_leases
           SET expires_at = to_char(
                 GREATEST(expires_at::timestamptz, (SELECT t FROM decision) + ($4 * interval '1 second')) AT TIME ZONE 'UTC',
                 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
               ),
               updated = to_char((SELECT t FROM decision) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
           WHERE instance_id = $1
             AND holder = $2
             AND generation = $3::bigint
             AND terminal_run_id IS NULL
             AND expires_at IS NOT NULL
             AND expires_at::timestamptz > (SELECT t FROM decision)
           RETURNING instance_id, generation::text AS generation, holder, attempt_id, expires_at, claimed_at, updated`,
          [instanceId, holder, genStr, ttlSeconds]
        )
      );
      if (!updatedRows.length) {
        throw new VerifierLeaseError(2, "stale_acquisition", `cannot renew ${instanceId} generation ${genStr}: expired, superseded, or not held by ${holder}`);
      }
      if (hooks?.afterLeaseWrite) await hooks.afterLeaseWrite();

      const lease = updatedRows[0];
      const receipt: LeaseReceiptPayload = {
        registry_id: reg.registry_id,
        registry_incarnation: reg.registry_incarnation,
        instance_id: inst.id,
        incarnation: inst.incarnation,
        binding_rev: Number(inst.binding_rev),
        holder: lease.holder,
        generation: lease.generation,
        attempt_id: lease.attempt_id,
        expires_at: lease.expires_at,
        claimed_at: lease.claimed_at,
        op_id: opId,
        ttl_seconds: ttlSeconds,
      };

      await mgr.query(
        `INSERT INTO verifier_op_receipts (op_id, instance_id, kind, actor, request_sha256, generation, outcome, result_json, created)
         VALUES ($1, $2, 'renew', $3, $4, $5::bigint, 'accepted', $6, $7)`,
        [opId, inst.id, holder, reqHash, lease.generation, JSON.stringify(receipt), lease.updated]
      );
      if (hooks?.afterReceiptWrite) await hooks.afterReceiptWrite();

      await logEvent(mgr, "verifier.lease.renew", "verifier_instance", inst.id, {
        op_id: opId,
        holder,
        generation: lease.generation,
        expires_at: lease.expires_at,
      });
      if (hooks?.afterAuditWrite) await hooks.afterAuditWrite();

      return { ...receipt, duplicate: false };
    });
  } catch (e) {
    throw redactPgError(e);
  }
}

/**
 * Release an exact (instance_id, holder, generation) lease in Central PG.
 * Clears holder/expiry and increments generation; NEVER deletes the lease row; never affects successor generations.
 */
export async function verifierLeaseRelease(
  ds: DataSource,
  input: LeaseReleaseInput,
  hooks?: LeaseTestHooks
): Promise<LeaseReceiptPayload & { duplicate: boolean }> {
  requirePgDialect(ds);
  const instanceId = validateToken(input.instance_id, "instance_id");
  const holder = validateToken(input.holder, "holder");
  const generation = parseGeneration(input.generation, "generation");
  const genStr = generation.toString();
  const opId = validateToken(input.op_id, "op_id");
  const reqHash = canonicalRequestHash({
    kind: "release",
    instance_id: instanceId,
    holder,
    generation: genStr,
    registry_id: input.registry_id ?? null,
    registry_incarnation: input.registry_incarnation ?? null,
    incarnation: input.incarnation ?? null,
  });

  try {
    return await runTx(ds, async (mgr) => {
      const reg = await ensureRegistryIdentityPg(mgr);

      const priorRows = (await mgr.query(
        `SELECT op_id, instance_id, kind, actor, request_sha256, generation::text AS generation, outcome, result_json
         FROM verifier_op_receipts WHERE op_id = $1`,
        [opId]
      )) as Array<{ op_id: string; instance_id: string; kind: string; actor: string; request_sha256: string; generation: string; outcome: string; result_json: string }>;
      if (priorRows.length) {
        const prior = priorRows[0];
        if (prior.kind !== "release" || prior.instance_id !== instanceId || prior.actor !== holder || prior.request_sha256 !== reqHash) {
          throw new VerifierLeaseError(2, "conflict", `op_id ${opId} already exists with different parameters or actor`);
        }
        // Per verifier-s2-lease-plan.md §4: once released, authority is revoked — do not bump generation again;
        // callers reconcile the original release receipt via read-only `verify lease receipt`.
        throw new VerifierLeaseError(
          2,
          "stale_acquisition",
          `release op_id ${opId} already committed and authority is revoked; use verify lease receipt for read-only history`
        );
      }

      if (input.registry_id && input.registry_id !== reg.registry_id) {
        throw new VerifierLeaseError(2, "stale_acquisition", "registry_id mismatch (stale acquisition)");
      }
      if (input.registry_incarnation && input.registry_incarnation !== reg.registry_incarnation) {
        throw new VerifierLeaseError(2, "stale_acquisition", "registry_incarnation mismatch (stale acquisition)");
      }

      const instRows = (await mgr.query(
        `SELECT id, state, incarnation, binding_rev FROM verifier_instances WHERE id = $1 FOR UPDATE`,
        [instanceId]
      )) as Array<{ id: string; state: string; incarnation: string; binding_rev: number }>;
      const inst = instRows[0];
      if (!inst) throw new VerifierLeaseError(2, "inactive", `verifier instance not found: ${instanceId}`);
      if (inst.state === "retired") {
        throw new VerifierLeaseError(2, "inactive", `verifier instance ${instanceId} is retired`);
      }
      if (input.incarnation && input.incarnation !== inst.incarnation) {
        throw new VerifierLeaseError(2, "stale_acquisition", "instance incarnation mismatch (stale acquisition)");
      }

      const curRows = (await mgr.query(
        `SELECT instance_id, generation::text AS generation, holder FROM verifier_leases WHERE instance_id = $1 FOR UPDATE`,
        [instanceId]
      )) as Array<{ instance_id: string; generation: string; holder: string | null }>;
      if (!curRows.length || curRows[0].holder !== holder || curRows[0].generation !== genStr) {
        throw new VerifierLeaseError(2, "stale_acquisition", `cannot release ${instanceId} generation ${genStr}: not currently held by ${holder}`);
      }
      nextGeneration(BigInt(curRows[0].generation));
      if (hooks?.afterLocks) await hooks.afterLocks();

      const updatedRows = pgReturnedRows<{ instance_id: string; generation: string; updated: string }>(
        await mgr.query(
          `WITH decision AS MATERIALIZED (
             SELECT clock_timestamp() AS t
           )
           UPDATE verifier_leases
           SET generation = generation + 1,
               holder = NULL,
               attempt_id = NULL,
               expires_at = NULL,
               claimed_at = NULL,
               claim_op_id = NULL,
               updated = to_char((SELECT t FROM decision) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
           WHERE instance_id = $1
             AND holder = $2
             AND generation = $3::bigint
           RETURNING instance_id, generation::text AS generation, updated`,
          [instanceId, holder, genStr]
        )
      );
      if (!updatedRows.length) {
        throw new VerifierLeaseError(2, "stale_acquisition", `cannot release ${instanceId} generation ${genStr}: stale acquisition`);
      }
      if (hooks?.afterLeaseWrite) await hooks.afterLeaseWrite();

      const released = updatedRows[0];
      const receipt: LeaseReceiptPayload = {
        registry_id: reg.registry_id,
        registry_incarnation: reg.registry_incarnation,
        instance_id: inst.id,
        incarnation: inst.incarnation,
        binding_rev: Number(inst.binding_rev),
        holder,
        generation: released.generation,
        released_generation: genStr,
        attempt_id: null,
        expires_at: null,
        claimed_at: null,
        released_at: released.updated,
        op_id: opId,
      };

      await mgr.query(
        `INSERT INTO verifier_op_receipts (op_id, instance_id, kind, actor, request_sha256, generation, outcome, result_json, created)
         VALUES ($1, $2, 'release', $3, $4, $5::bigint, 'accepted', $6, $7)`,
        [opId, inst.id, holder, reqHash, released.generation, JSON.stringify(receipt), released.updated]
      );
      if (hooks?.afterReceiptWrite) await hooks.afterReceiptWrite();

      await logEvent(mgr, "verifier.lease.release", "verifier_instance", inst.id, {
        op_id: opId,
        holder,
        released_generation: genStr,
        next_generation: released.generation,
      });
      if (hooks?.afterAuditWrite) await hooks.afterAuditWrite();

      return { ...receipt, duplicate: false };
    });
  } catch (e) {
    throw redactPgError(e);
  }
}

/**
 * Strictly read-only historical receipt lookup for lost-ACK reconciliation (verifier-s2-lease-plan.md §6).
 * Never mutates leases, never extends expiry, never appends audit events, and refuses mismatched actors.
 */
export async function verifierLeaseReceiptLookup(
  ds: DataSource,
  input: LeaseReceiptLookupInput
): Promise<LeaseReceiptPayload & { kind: string; outcome: string; created: string; historical: true; authority: boolean }> {
  requirePgDialect(ds);
  const opId = validateToken(input.op_id, "op_id");
  const holder = validateToken(input.holder, "holder");

  try {
    const rows = (await ds.query(
      `SELECT op_id, instance_id, kind, actor, request_sha256, generation::text AS generation, outcome, result_json, created
       FROM verifier_op_receipts WHERE op_id = $1`,
      [opId]
    )) as Array<{
      op_id: string;
      instance_id: string;
      kind: string;
      actor: string;
      request_sha256: string;
      generation: string;
      outcome: string;
      result_json: string;
      created: string;
    }>;
    if (!rows.length) throw new VerifierLeaseError(1, "not_found", `operation receipt not found: ${opId}`);
    const row = rows[0];
    if (row.actor !== holder) {
      throw new VerifierLeaseError(2, "unauthorized", `operation receipt ${opId} does not belong to holder ${holder}`);
    }
    const saved = JSON.parse(row.result_json) as LeaseReceiptPayload;

    const metaRows = (await ds.query(
      `SELECT key, value FROM meta WHERE key IN ('verifier.registry_id', 'verifier.registry_incarnation')`
    )) as Array<{ key: string; value: string }>;
    const meta = new Map(metaRows.map((m) => [m.key, m.value]));
    const instRows = (await ds.query(
      `SELECT id, state, incarnation FROM verifier_instances WHERE id = $1`,
      [row.instance_id]
    )) as Array<{ id: string; state: string; incarnation: string }>;
    const leaseRows = (await ds.query(
      `SELECT instance_id, generation::text AS generation, holder, terminal_run_id,
              (expires_at IS NOT NULL AND expires_at::timestamptz > clock_timestamp()) AS is_live
       FROM verifier_leases WHERE instance_id = $1`,
      [row.instance_id]
    )) as Array<{ instance_id: string; generation: string; holder: string | null; terminal_run_id: string | null; is_live: boolean }>;

    const inst = instRows[0];
    const lease = leaseRows[0];
    const authority = Boolean(
      (row.kind === "claim" || row.kind === "renew") &&
        inst?.state === "active" &&
        meta.get("verifier.registry_id") === saved.registry_id &&
        meta.get("verifier.registry_incarnation") === saved.registry_incarnation &&
        inst.incarnation === saved.incarnation &&
        lease &&
        lease.holder === holder &&
        lease.generation === String(saved.generation) &&
        lease.terminal_run_id === null &&
        lease.is_live === true
    );

    return {
      ...saved,
      op_id: row.op_id,
      kind: row.kind,
      outcome: row.outcome,
      created: row.created,
      historical: true,
      authority,
    };
  } catch (e) {
    throw redactPgError(e);
  }
}
