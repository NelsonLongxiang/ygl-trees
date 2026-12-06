/**
 * #205 S2 (first slice): Central PostgreSQL verifier lease fencing and operation receipts.
 * D1: Central PG is the sole write authority for S2 leases (SQLite refused fail-closed, rc=2).
 */
import { createHash, randomBytes } from "node:crypto";
import type { DataSource, EntityManager } from "typeorm";
import { ormDialect } from "../../../core/database/src/orm";
import { logEvent, runTx } from "./writes";

export const MIN_LEASE_TTL_SECONDS = 1;
export const MAX_LEASE_TTL_SECONDS = 3600;
export const DEFAULT_LEASE_TTL_SECONDS = 60;
export const MAX_PG_BIGINT = 9223372036854775807n;

export type VerifierLeaseReason = "unauthorized" | "invalid" | "conflict" | "invalid_evidence" | "inactive" | "busy" | "stale_acquisition" | "not_found" | "process_error";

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

type RegId = { registry_id: string; registry_incarnation: string };
type InstRow = { id: string; state: string; incarnation: string; binding_rev: number };
type LeaseAuthRow = { generation: string; holder: string | null; terminal_run_id: string | null; is_live: boolean };

const TOKEN_RE = /^[A-Za-z0-9._:@/-]{1,128}$/;
export const UTC = (e: string) => `to_char((${e}) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
export const RECEIPT_SQL = `SELECT op_id,instance_id,kind,actor,request_sha256,generation::text AS generation,outcome,result_json,created FROM verifier_op_receipts WHERE op_id=$1`;
export const LEASE_LIVE_SQL = `SELECT instance_id,generation::text AS generation,holder,attempt_id,terminal_run_id,(expires_at IS NOT NULL AND expires_at::timestamptz>clock_timestamp()) AS is_live FROM verifier_leases WHERE instance_id=$1`;
const CLEAR_COLS = `generation=generation+1,holder=NULL,attempt_id=NULL,expires_at=NULL,claimed_at=NULL,claim_op_id=NULL,updated=${UTC("SELECT t FROM d")}`;

function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
  const o = v as Record<string, unknown>;
  return "{" + Object.keys(o).sort().map((k) => JSON.stringify(k) + ":" + canonicalJson(o[k])).join(",") + "}";
}

export const canonicalRequestHash = (p: Record<string, unknown>): string => createHash("sha256").update(canonicalJson(p), "utf8").digest("hex");

export function validateToken(raw: unknown, field: string): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s || !TOKEN_RE.test(s)) throw new VerifierLeaseError(2, "invalid", `${field} invalid`);
  return s;
}

export function validateTtlSeconds(raw: unknown): number {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_LEASE_TTL_SECONDS;
  const s = typeof raw === "boolean" ? "" : String(raw).trim();
  const n = /^-?\d+$/.test(s) ? Number(s) : NaN;
  if (!Number.isSafeInteger(n) || n < MIN_LEASE_TTL_SECONDS || n > MAX_LEASE_TTL_SECONDS) {
    throw new VerifierLeaseError(2, "invalid", `--ttl must be ${MIN_LEASE_TTL_SECONDS}..${MAX_LEASE_TTL_SECONDS}`);
  }
  return n;
}

export function parseGeneration(raw: unknown, field = "generation"): bigint {
  let b: bigint;
  if (typeof raw === "bigint") b = raw;
  else if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 1) throw new VerifierLeaseError(2, "invalid", `${field} invalid`);
    b = BigInt(raw);
  } else {
    const s = typeof raw === "string" ? raw.trim() : "";
    if (!/^[1-9]\d*$/.test(s)) throw new VerifierLeaseError(2, "invalid", `${field} invalid`);
    b = BigInt(s);
  }
  if (b < 1n || b > MAX_PG_BIGINT) throw new VerifierLeaseError(2, "invalid", `${field} out of range`);
  return b;
}

export function nextGeneration(cur: bigint): bigint {
  if (cur < 0n || cur >= MAX_PG_BIGINT) throw new VerifierLeaseError(2, "conflict", "lease generation at PG bigint upper bound");
  return cur + 1n;
}

export const requirePg = (ds: DataSource) => {
  if (ormDialect(ds) !== "postgres") throw new VerifierLeaseError(2, "invalid", "verify lease requires central PG (YGL_DB_URL; #205 D1)");
};

export const pgRows = <T = any>(r: unknown): T[] =>
  !Array.isArray(r) ? [] : r.length === 2 && Array.isArray(r[0]) && typeof r[1] === "number" ? (r[0] as T[]) : (r as T[]);

export function redactPgError(err: any): VerifierLeaseError {
  if (err instanceof VerifierLeaseError) return err;
  const code = String(err?.code || err?.driverError?.code || "");
  if (code === "23505") return new VerifierLeaseError(2, "conflict", "lease/receipt conflict");
  if (code === "55P03" || code === "40P01" || code === "57014" || code === "40001") {
    return new VerifierLeaseError(1, "process_error", `PG lock/tx error (${code})`);
  }
  return new VerifierLeaseError(1, "process_error", String(err?.message || err || "PG lease error").replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, "postgres://[redacted]"));
}

const isLive = (reg: RegId, inst: { state: string; incarnation: string } | undefined, lease: LeaseAuthRow | undefined, s: LeaseReceiptPayload, holder: string): boolean =>
  Boolean(inst?.state === "active" && reg.registry_id === s.registry_id && reg.registry_incarnation === s.registry_incarnation && inst.incarnation === s.incarnation && lease?.holder === holder && lease.generation === String(s.generation) && lease.terminal_run_id === null && lease.is_live === true);

const REG_SQL = `SELECT key,value FROM meta WHERE key IN ('verifier.registry_id','verifier.registry_incarnation')`;

export async function readRegistryMeta(q: { query(s: string, p?: any[]): Promise<any> }): Promise<RegId> {
  const m = new Map(((await q.query(REG_SQL)) as Array<{ key: string; value: string }>).map((r) => [r.key, r.value]));
  return { registry_id: m.get("verifier.registry_id") || "", registry_incarnation: m.get("verifier.registry_incarnation") || "" };
}

export async function ensureRegistryIdentityPg(mgr: EntityManager): Promise<RegId> {
  for (const [k, p] of [["verifier.registry_id", "reg_"], ["verifier.registry_incarnation", "rinc_"]] as const) {
    await mgr.query(`INSERT INTO meta(key,value) VALUES($1,$2) ON CONFLICT (key) DO NOTHING`, [k, p + randomBytes(12).toString("hex")]);
  }
  return readRegistryMeta(mgr);
}

async function replayPrior(
  mgr: EntityManager,
  kind: "claim" | "renew" | "release",
  instanceId: string,
  holder: string,
  opId: string,
  reqHash: string,
  reg: RegId,
  lockedInst?: InstRow
): Promise<(LeaseReceiptPayload & { duplicate: true }) | null> {
  const prior = ((await mgr.query(RECEIPT_SQL, [opId])) as any[])[0];
  if (!prior) return null;
  if (prior.kind !== kind || prior.instance_id !== instanceId || prior.actor !== holder || prior.request_sha256 !== reqHash) {
    throw new VerifierLeaseError(2, "conflict", `op_id ${opId} conflict`);
  }
  if (kind === "release") throw new VerifierLeaseError(2, "stale_acquisition", `release op_id ${opId} already committed`);
  const saved = JSON.parse(prior.result_json) as LeaseReceiptPayload;
  const inst = lockedInst ?? ((await mgr.query(`SELECT id,state,incarnation,binding_rev FROM verifier_instances WHERE id=$1 FOR UPDATE`, [saved.instance_id])) as InstRow[])[0];
  const lease = inst ? ((await mgr.query(`${LEASE_LIVE_SQL} FOR UPDATE`, [saved.instance_id])) as LeaseAuthRow[])[0] : undefined;
  if (isLive(reg, inst, lease, saved, holder)) return { ...saved, duplicate: true };
  throw new VerifierLeaseError(2, inst?.state !== "active" ? "inactive" : "stale_acquisition", `${kind} op_id ${opId} inactive or expired`);
}

async function runMutate(
  ds: DataSource,
  kind: "claim" | "renew" | "release",
  instanceId: string,
  holder: string,
  opId: string,
  reqHash: string,
  tokens: { registry_id?: string; registry_incarnation?: string; incarnation?: string } | null,
  hooks: LeaseTestHooks | undefined,
  exec: (mgr: EntityManager, reg: RegId, inst: InstRow) => Promise<{ gen: string; ts: string; fields: Omit<LeaseReceiptPayload, "registry_id" | "registry_incarnation" | "instance_id" | "incarnation" | "binding_rev">; audit: Record<string, unknown> }>
): Promise<LeaseReceiptPayload & { duplicate: boolean }> {
  try {
    return await runTx(ds, async (mgr) => {
      const reg = await ensureRegistryIdentityPg(mgr);
      const pre = await replayPrior(mgr, kind, instanceId, holder, opId, reqHash, reg);
      if (pre) return pre;

      const inst = ((await mgr.query(`SELECT id,state,incarnation,binding_rev FROM verifier_instances WHERE id=$1 FOR UPDATE`, [instanceId])) as InstRow[])[0];
      if (!inst || (kind === "release" ? inst.state === "retired" : inst.state !== "active")) {
        throw new VerifierLeaseError(2, "inactive", `verifier instance ${instanceId} unavailable`);
      }
      const post = await replayPrior(mgr, kind, instanceId, holder, opId, reqHash, reg, inst);
      if (post) return post;

      if (tokens && ((tokens.registry_id && tokens.registry_id !== reg.registry_id) ||
          (tokens.registry_incarnation && tokens.registry_incarnation !== reg.registry_incarnation) ||
          (tokens.incarnation && tokens.incarnation !== inst.incarnation))) {
        throw new VerifierLeaseError(2, "stale_acquisition", "authority identity mismatch");
      }

      const res = await exec(mgr, reg, inst);
      if (hooks?.afterLeaseWrite) await hooks.afterLeaseWrite();
      const receipt: LeaseReceiptPayload = {
        registry_id: reg.registry_id, registry_incarnation: reg.registry_incarnation,
        instance_id: inst.id, incarnation: inst.incarnation, binding_rev: Number(inst.binding_rev), ...res.fields,
      };
      await mgr.query(
        `INSERT INTO verifier_op_receipts(op_id,instance_id,kind,actor,request_sha256,generation,outcome,result_json,created) VALUES($1,$2,$3,$4,$5,$6::bigint,'accepted',$7,$8)`,
        [opId, inst.id, kind, holder, reqHash, res.gen, JSON.stringify(receipt), res.ts]
      );
      if (hooks?.afterReceiptWrite) await hooks.afterReceiptWrite();
      await logEvent(mgr, `verifier.lease.${kind}`, "verifier_instance", inst.id, res.audit);
      if (hooks?.afterAuditWrite) await hooks.afterAuditWrite();
      return { ...receipt, duplicate: false };
    });
  } catch (e) {
    throw redactPgError(e);
  }
}

export async function rotateRegistryIncarnation(
  ds: DataSource,
  reason: string
): Promise<{ registry_id: string; previous_incarnation: string; registry_incarnation: string; invalidated: number }> {
  requirePg(ds);
  const note = String(reason || "").trim();
  if (!note) throw new VerifierLeaseError(2, "invalid", "rotation reason required");
  try {
    return await runTx(ds, async (mgr) => {
      const before = await ensureRegistryIdentityPg(mgr);
      const nextInc = `rinc_${randomBytes(12).toString("hex")}`;
      const locked = (await mgr.query(`SELECT l.instance_id,l.generation::text AS generation FROM verifier_leases l JOIN verifier_instances i ON i.id=l.instance_id ORDER BY i.id ASC FOR UPDATE OF i,l`)) as Array<{ instance_id: string; generation: string }>;
      for (const r of locked) nextGeneration(BigInt(r.generation));
      await mgr.query(`UPDATE meta SET value=$1 WHERE key='verifier.registry_incarnation'`, [nextInc]);
      const invalidated = locked.length ? pgRows(await mgr.query(`WITH d AS MATERIALIZED (SELECT clock_timestamp() t) UPDATE verifier_leases SET ${CLEAR_COLS} RETURNING instance_id`)).length : 0;
      await logEvent(mgr, "verifier.registry.rotate", "verifier_registry", before.registry_id, { previous_incarnation: before.registry_incarnation, registry_incarnation: nextInc, invalidated, reason: note });
      return { registry_id: before.registry_id, previous_incarnation: before.registry_incarnation, registry_incarnation: nextInc, invalidated };
    });
  } catch (e) {
    throw redactPgError(e);
  }
}

export async function verifierLeaseClaim(ds: DataSource, input: LeaseClaimInput, hooks?: LeaseTestHooks): Promise<LeaseReceiptPayload & { duplicate: boolean }> {
  requirePg(ds);
  const id = validateToken(input.instance_id, "instance_id"), holder = validateToken(input.holder, "holder"), opId = validateToken(input.op_id, "op_id");
  const ttl = validateTtlSeconds(input.ttl_seconds);
  const attemptId = input.attempt_id !== undefined ? validateToken(input.attempt_id, "attempt_id") : `att_${opId}`;
  const reqHash = canonicalRequestHash({ kind: "claim", instance_id: id, holder, ttl_seconds: ttl, attempt_id: attemptId });
  return runMutate(ds, "claim", id, holder, opId, reqHash, null, hooks, async (mgr) => {
    const cur = (await mgr.query(`SELECT generation::text AS generation FROM verifier_leases WHERE instance_id=$1 FOR UPDATE`, [id])) as Array<{ generation: string }>;
    if (cur.length) nextGeneration(BigInt(cur[0].generation));
    if (hooks?.afterLocks) await hooks.afterLocks();
    const l = pgRows<any>(await mgr.query(
      `WITH d AS MATERIALIZED (SELECT clock_timestamp() t) INSERT INTO verifier_leases(instance_id,generation,holder,attempt_id,expires_at,claimed_at,claim_op_id,terminal_run_id,updated) SELECT $1,1::bigint,$2,$3,${UTC("t+($4*interval '1 second')")},${UTC("t")},$5,NULL,${UTC("t")} FROM d ON CONFLICT (instance_id) DO UPDATE SET generation=verifier_leases.generation+1,holder=EXCLUDED.holder,attempt_id=EXCLUDED.attempt_id,expires_at=EXCLUDED.expires_at,claimed_at=EXCLUDED.claimed_at,claim_op_id=EXCLUDED.claim_op_id,terminal_run_id=NULL,updated=EXCLUDED.updated WHERE verifier_leases.holder IS NULL OR verifier_leases.expires_at IS NULL OR verifier_leases.expires_at::timestamptz<=(SELECT t FROM d) OR verifier_leases.terminal_run_id IS NOT NULL RETURNING instance_id,generation::text AS generation,holder,attempt_id,expires_at,claimed_at,updated`,
      [id, holder, attemptId, ttl, opId]
    ))[0];
    if (!l) throw new VerifierLeaseError(2, "busy", `instance ${id} already leased`);
    return { gen: l.generation, ts: l.updated, fields: { holder: l.holder, generation: l.generation, attempt_id: l.attempt_id, expires_at: l.expires_at, claimed_at: l.claimed_at, op_id: opId, ttl_seconds: ttl }, audit: { op_id: opId, holder, generation: l.generation, attempt_id: l.attempt_id, expires_at: l.expires_at } };
  });
}

export async function verifierLeaseRenew(ds: DataSource, input: LeaseRenewInput, hooks?: LeaseTestHooks): Promise<LeaseReceiptPayload & { duplicate: boolean }> {
  requirePg(ds);
  const id = validateToken(input.instance_id, "instance_id"), holder = validateToken(input.holder, "holder"), genStr = parseGeneration(input.generation).toString(), opId = validateToken(input.op_id, "op_id"), ttl = validateTtlSeconds(input.ttl_seconds);
  const reqHash = canonicalRequestHash({ kind: "renew", instance_id: id, holder, generation: genStr, ttl_seconds: ttl, registry_id: input.registry_id ?? null, registry_incarnation: input.registry_incarnation ?? null, incarnation: input.incarnation ?? null });
  return runMutate(ds, "renew", id, holder, opId, reqHash, input, hooks, async (mgr) => {
    await mgr.query(`SELECT instance_id FROM verifier_leases WHERE instance_id=$1 FOR UPDATE`, [id]);
    if (hooks?.afterLocks) await hooks.afterLocks();
    const l = pgRows<any>(await mgr.query(
      `WITH d AS MATERIALIZED (SELECT clock_timestamp() t) UPDATE verifier_leases SET expires_at=${UTC("GREATEST(expires_at::timestamptz,(SELECT t FROM d)+($4*interval '1 second'))")},updated=${UTC("SELECT t FROM d")} WHERE instance_id=$1 AND holder=$2 AND generation=$3::bigint AND terminal_run_id IS NULL AND expires_at IS NOT NULL AND expires_at::timestamptz>(SELECT t FROM d) RETURNING instance_id,generation::text AS generation,holder,attempt_id,expires_at,claimed_at,updated`,
      [id, holder, genStr, ttl]
    ))[0];
    if (!l) throw new VerifierLeaseError(2, "stale_acquisition", `cannot renew ${id} gen ${genStr}`);
    return { gen: l.generation, ts: l.updated, fields: { holder: l.holder, generation: l.generation, attempt_id: l.attempt_id, expires_at: l.expires_at, claimed_at: l.claimed_at, op_id: opId, ttl_seconds: ttl }, audit: { op_id: opId, holder, generation: l.generation, expires_at: l.expires_at } };
  });
}

export async function verifierLeaseRelease(ds: DataSource, input: LeaseReleaseInput, hooks?: LeaseTestHooks): Promise<LeaseReceiptPayload & { duplicate: boolean }> {
  requirePg(ds);
  const id = validateToken(input.instance_id, "instance_id"), holder = validateToken(input.holder, "holder"), genStr = parseGeneration(input.generation).toString(), opId = validateToken(input.op_id, "op_id");
  const reqHash = canonicalRequestHash({ kind: "release", instance_id: id, holder, generation: genStr, registry_id: input.registry_id ?? null, registry_incarnation: input.registry_incarnation ?? null, incarnation: input.incarnation ?? null });
  return runMutate(ds, "release", id, holder, opId, reqHash, input, hooks, async (mgr) => {
    const cur = (await mgr.query(`SELECT generation::text AS generation,holder FROM verifier_leases WHERE instance_id=$1 FOR UPDATE`, [id])) as Array<{ generation: string; holder: string | null }>;
    if (!cur.length || cur[0].holder !== holder || cur[0].generation !== genStr) throw new VerifierLeaseError(2, "stale_acquisition", `cannot release ${id} gen ${genStr}`);
    nextGeneration(BigInt(cur[0].generation));
    if (hooks?.afterLocks) await hooks.afterLocks();
    const r = pgRows<{ generation: string; updated: string }>(await mgr.query(
      `WITH d AS MATERIALIZED (SELECT clock_timestamp() t) UPDATE verifier_leases SET ${CLEAR_COLS} WHERE instance_id=$1 AND holder=$2 AND generation=$3::bigint RETURNING generation::text AS generation,updated`,
      [id, holder, genStr]
    ))[0];
    if (!r) throw new VerifierLeaseError(2, "stale_acquisition", `cannot release ${id} gen ${genStr}`);
    return { gen: r.generation, ts: r.updated, fields: { holder, generation: r.generation, released_generation: genStr, attempt_id: null, expires_at: null, claimed_at: null, released_at: r.updated, op_id: opId }, audit: { op_id: opId, holder, released_generation: genStr, next_generation: r.generation } };
  });
}

export async function verifierLeaseReceiptLookup(
  ds: DataSource,
  input: LeaseReceiptLookupInput
): Promise<LeaseReceiptPayload & { kind: string; outcome: string; created: string; historical: true; authority: boolean }> {
  requirePg(ds);
  const opId = validateToken(input.op_id, "op_id"), holder = validateToken(input.holder, "holder");
  try {
    const row = ((await ds.query(RECEIPT_SQL, [opId])) as any[])[0];
    if (!row) throw new VerifierLeaseError(1, "not_found", `receipt not found: ${opId}`);
    if (row.actor !== holder) throw new VerifierLeaseError(2, "unauthorized", `receipt ${opId} unauthorized`);
    const saved = JSON.parse(row.result_json) as LeaseReceiptPayload;
    const reg = await readRegistryMeta(ds);
    const inst = ((await ds.query(`SELECT id,state,incarnation FROM verifier_instances WHERE id=$1`, [row.instance_id])) as any[])[0];
    const lease = ((await ds.query(LEASE_LIVE_SQL, [row.instance_id])) as LeaseAuthRow[])[0];
    const authority = (row.kind === "claim" || row.kind === "renew") && isLive(reg, inst, lease, saved, holder);
    return { ...saved, op_id: row.op_id, kind: row.kind, outcome: row.outcome, created: row.created, historical: true, authority };
  } catch (e) {
    throw redactPgError(e);
  }
}
