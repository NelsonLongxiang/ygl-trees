/**
 * #205 S2 (Slice 2): Central PostgreSQL transactional run hand-back & publish recovery.
 *
 * Implements S2 lease plan §§5–7 on top of Slice 1 (#349) without changing Schema v17:
 *  - Shared canonical lock order (verifier_instances → verifier_leases → verifier_runs).
 *  - Lock-after clock_timestamp() fencing (expires_at > t_decision; equal = expired).
 *  - Atomic terminal_run_id seal + verifier_runs insert (mode='s2', publish_state='pending')
 *    + verifier_op_receipts insert (kind='accept') + audit event in ONE PG transaction.
 *  - Single terminal run per acquisition (second terminal run on same generation → conflict).
 *  - No prior-first bypass on stale/retired writes (expired/retired replays refuse; historical
 *    lookup uses read-only verifierLeaseReceiptLookup).
 *  - Idempotent post-commit publish state transitions (pending/evidence_unavailable → ready;
 *    ready/pending → evidence_unavailable).
 */
import type { DataSource, EntityManager } from "typeorm";
import { logEvent, runTx } from "./writes";
import {
  canonicalRequestHash,
  ensureRegistryIdentityPg,
  LEASE_LIVE_SQL,
  parseGeneration,
  pgRows,
  RECEIPT_SQL,
  redactPgError,
  requirePg,
  UTC,
  validateToken,
  VerifierLeaseError,
} from "./verifier-leases";

import {
  VerifierPackError,
  verifierPackResolveIn,
  type VerifierPackKeyTable,
  type VerifierPackRecord,
} from "./verifier-packs";

export const S2_VERDICTS = new Set(["PASS", "FAIL", "NEEDS-MATERIAL", "ERROR"]);
export const S2_PUBLISH_STATES = new Set(["pending", "ready", "evidence_unavailable"]);
const SHA256_RE = /^[0-9a-f]{64}$/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const EVIDENCE_REF_RE = /^sha256:[0-9a-f]{64}$/;
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export type PublishState = "pending" | "ready" | "evidence_unavailable";

export interface HandbackTestHooks {
  afterLocks?: () => Promise<void>;
  beforeSeal?: (mgr: EntityManager) => Promise<void>;
  afterLeaseSeal?: () => Promise<void>;
  afterRunWrite?: () => Promise<void>;
  afterReceiptWrite?: () => Promise<void>;
  afterAuditWrite?: () => Promise<void>;
}

/**
 * Single authoritative conditional seal SQL (lock-after clock_timestamp() fencing,
 * strict expires_at > t_decision, attempt_id fence, and terminal_run_id IS NULL).
 * Exported so real-PG tests can verify exact boundary semantics on the same SQL string.
 */
export const SEAL_LEASE_SQL =
  `WITH d AS MATERIALIZED (SELECT clock_timestamp() t) ` +
  `UPDATE verifier_leases SET terminal_run_id=$4,updated=${UTC("SELECT t FROM d")} ` +
  `WHERE instance_id=$1 AND holder=$2 AND generation=$3::bigint AND attempt_id=$5 ` +
  `AND terminal_run_id IS NULL AND expires_at IS NOT NULL AND expires_at::timestamptz>(SELECT t FROM d) ` +
  `RETURNING generation::text AS generation,updated`;

export interface VerifierRunAcceptInput {
  instance_id: string;
  run_id: string;
  holder: string;
  op_id: string;
  generation: string | bigint;
  attempt_id: string;
  verdict: string;
  judged_at: string;
  spec_id: string;
  spec_version: number;
  spec_sha256: string;
  payload_sha256: string;
  archive_sha256?: string;
  target_sha?: string;
  engine_version: string;
  evidence_ref: string;
  registry_id?: string;
  registry_incarnation?: string;
  incarnation?: string;
  binding_rev?: number;
  pack?: string;
  pack_version?: string;
  /** #205 S4 Slice 5: enforce registered pack resolution + pinned spec match atomically in the accept tx. */
  require_registered_pack?: boolean;
  allow_unsigned_pack?: boolean;
  pack_key_table?: VerifierPackKeyTable | null;
  pack_canonical_manifest?: Buffer | string;
  expected_manifest_sha256?: string;
  expected_engine?: string;
}

export interface VerifierRunAcceptReceipt {
  registry_id: string;
  registry_incarnation: string;
  instance_id: string;
  incarnation: string;
  binding_rev: number;
  run_id: string;
  executor: string;
  generation: string;
  attempt_id: string;
  op_id: string;
  verdict: string;
  judged_at: string;
  target_sha: string;
  spec_id: string;
  spec_version: number;
  spec_sha256: string;
  payload_sha256: string;
  archive_sha256: string;
  engine_version: string;
  evidence_ref: string;
  publish_state: PublishState;
  tuple_sha256: string;
  created: string;
  mode: "s2";
  pack_id?: string;
  pack_manifest_sha256?: string;
}

export interface VerifierRunPublishInput {
  instance_id: string;
  run_id: string;
  state: "ready" | "evidence_unavailable";
  actor: string;
  reason?: string;
}

export interface VerifierRunPublishResult {
  instance_id: string;
  run_id: string;
  previous_state: PublishState;
  publish_state: PublishState;
  evidence_ref: string;
  changed: boolean;
}

type InstRow = { id: string; state: string; incarnation: string; binding_rev: number; pack: string; pack_version: string; kind?: string; binding?: string };
type LeaseRow = { generation: string; holder: string | null; attempt_id: string | null; terminal_run_id: string | null; is_live: boolean };

export function validateSha256Hex(raw: unknown, field: string, optional = false): string {
  const s = typeof raw === "string" ? raw.trim().toLowerCase().replace(/^sha256:/, "") : "";
  if (!s && optional) return "";
  if (!SHA256_RE.test(s)) throw new VerifierLeaseError(2, "invalid", `${field} must be 64 lowercase hex chars`);
  return s;
}

export function validateEvidenceRef(raw: unknown): string {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!EVIDENCE_REF_RE.test(s)) throw new VerifierLeaseError(2, "invalid_evidence", "evidence_ref must be sha256:<64 hex>");
  return s;
}

export function validateSafeRunId(raw: unknown, field: string): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!SAFE_ID_RE.test(s)) throw new VerifierLeaseError(2, "invalid", `${field} must match [A-Za-z0-9_-]{1,128}`);
  return s;
}

export function canonicalExecutionTupleHash(tuple: {
  registry_id: string;
  registry_incarnation: string;
  instance_id: string;
  incarnation: string;
  binding_rev: number;
  run_id: string;
  executor: string;
  generation: string;
  attempt_id: string;
  verdict: string;
  judged_at: string;
  target_sha: string;
  spec_id: string;
  spec_version: number;
  spec_sha256: string;
  payload_sha256: string;
  archive_sha256: string;
  engine_version: string;
  evidence_ref: string;
}): string {
  return canonicalRequestHash(tuple);
}

async function replayAcceptPrior(
  mgr: EntityManager,
  instanceId: string,
  holder: string,
  opId: string,
  reqHash: string,
  reg: { registry_id: string; registry_incarnation: string },
  lockedInst?: InstRow
): Promise<(VerifierRunAcceptReceipt & { duplicate: true }) | null> {
  const prior = ((await mgr.query(RECEIPT_SQL, [opId])) as any[])[0];
  if (!prior) return null;
  if (prior.kind !== "accept" || prior.instance_id !== instanceId || prior.actor !== holder || prior.request_sha256 !== reqHash) {
    throw new VerifierLeaseError(2, "conflict", `op_id ${opId} conflict`);
  }
  const saved = JSON.parse(prior.result_json) as VerifierRunAcceptReceipt;
  const inst = lockedInst ?? ((await mgr.query(`SELECT id,state,incarnation,binding_rev,pack,pack_version FROM verifier_instances WHERE id=$1 FOR UPDATE`, [saved.instance_id])) as InstRow[])[0];
  if (!inst || inst.state !== "active") {
    throw new VerifierLeaseError(2, "inactive", `accept op_id ${opId} instance inactive`);
  }
  const lease = ((await mgr.query(`${LEASE_LIVE_SQL} FOR UPDATE`, [saved.instance_id])) as LeaseRow[])[0];
  const live = Boolean(
    reg.registry_id === saved.registry_id &&
    reg.registry_incarnation === saved.registry_incarnation &&
    inst.incarnation === saved.incarnation &&
    Number(inst.binding_rev) === Number(saved.binding_rev) &&
    lease?.holder === holder &&
    lease.generation === String(saved.generation) &&
    lease.attempt_id === saved.attempt_id &&
    lease.terminal_run_id === saved.run_id &&
    lease.is_live === true
  );
  if (!live) {
    throw new VerifierLeaseError(2, "stale_acquisition", `accept op_id ${opId} lease no longer live; use read-only receipt lookup`);
  }
  return { ...saved, duplicate: true };
}

export async function verifierRunAccept(
  ds: DataSource,
  input: VerifierRunAcceptInput,
  hooks?: HandbackTestHooks
): Promise<VerifierRunAcceptReceipt & { duplicate: boolean }> {
  requirePg(ds);
  const instanceId = validateToken(input.instance_id, "instance_id");
  const runId = validateSafeRunId(input.run_id, "run_id");
  const holder = validateToken(input.holder, "holder");
  const opId = validateToken(input.op_id, "op_id");
  const genStr = parseGeneration(input.generation).toString();
  const attemptId = validateToken(input.attempt_id, "attempt_id");
  const verdict = typeof input.verdict === "string" ? input.verdict.trim() : "";
  if (!S2_VERDICTS.has(verdict)) throw new VerifierLeaseError(2, "invalid", `verdict must be PASS|FAIL|NEEDS-MATERIAL|ERROR`);
  const judgedAt = typeof input.judged_at === "string" ? input.judged_at.trim() : "";
  if (!judgedAt || Number.isNaN(Date.parse(judgedAt))) throw new VerifierLeaseError(2, "invalid", "judged_at must be a valid ISO timestamp");
  const specId = validateSafeRunId(input.spec_id, "spec_id");
  const specVersion = Number(input.spec_version);
  if (!Number.isSafeInteger(specVersion) || specVersion < 0) throw new VerifierLeaseError(2, "invalid", "spec_version must be a non-negative integer");
  const specSha = validateSha256Hex(input.spec_sha256, "spec_sha256");
  const payloadSha = validateSha256Hex(input.payload_sha256, "payload_sha256");
  const archiveSha = validateSha256Hex(input.archive_sha256, "archive_sha256", true);
  const targetSha = input.target_sha !== undefined && String(input.target_sha).trim() !== "" ? validateToken(input.target_sha, "target_sha") : "";
  const engineVersion = typeof input.engine_version === "string" && input.engine_version.trim() && input.engine_version.trim().length <= 64 ? input.engine_version.trim() : "";
  if (!engineVersion) throw new VerifierLeaseError(2, "invalid", "engine_version required");
  const evidenceRef = validateEvidenceRef(input.evidence_ref);
  if (input.binding_rev !== undefined && (!Number.isSafeInteger(input.binding_rev) || input.binding_rev < 1)) {
    throw new VerifierLeaseError(2, "invalid", "binding_rev must be a positive integer");
  }

  const requirePack = input.require_registered_pack === true;
  if (!requirePack) {
    if (
      input.allow_unsigned_pack === true ||
      input.pack_key_table !== undefined ||
      input.pack_canonical_manifest !== undefined ||
      input.expected_manifest_sha256 !== undefined ||
      input.expected_engine !== undefined
    ) {
      throw new VerifierLeaseError(2, "invalid", "pack enforcement options require require_registered_pack: true");
    }
  }
  const expectedManifest =
    requirePack && input.expected_manifest_sha256 !== undefined
      ? validateSha256Hex(input.expected_manifest_sha256, "expected_manifest_sha256")
      : "";
  const expectedEngine =
    requirePack && input.expected_engine !== undefined ? String(input.expected_engine).trim() : "";
  if (expectedEngine && !SEMVER_RE.test(expectedEngine)) {
    throw new VerifierLeaseError(2, "invalid", "expected_engine must be MAJOR.MINOR.PATCH");
  }

  const reqHash = canonicalRequestHash({
    kind: "accept",
    instance_id: instanceId,
    run_id: runId,
    holder,
    generation: genStr,
    attempt_id: attemptId,
    verdict,
    judged_at: judgedAt,
    spec_id: specId,
    spec_version: specVersion,
    spec_sha256: specSha,
    payload_sha256: payloadSha,
    archive_sha256: archiveSha,
    target_sha: targetSha,
    engine_version: engineVersion,
    evidence_ref: evidenceRef,
    registry_id: input.registry_id ?? null,
    registry_incarnation: input.registry_incarnation ?? null,
    incarnation: input.incarnation ?? null,
    binding_rev: input.binding_rev ?? null,
    pack: input.pack ?? null,
    pack_version: input.pack_version ?? null,
    ...(requirePack
      ? {
          require_registered_pack: true,
          allow_unsigned_pack: Boolean(input.allow_unsigned_pack),
          expected_manifest_sha256: expectedManifest || null,
          expected_engine: expectedEngine || null,
        }
      : {}),
  });

  try {
    return await runTx(ds, async (mgr) => {
      const reg = await ensureRegistryIdentityPg(mgr);
      // Priority 1: check op_id before instance lock (exact replay or conflict).
      const pre = await replayAcceptPrior(mgr, instanceId, holder, opId, reqHash, reg);
      if (pre) return pre;

      // Shared canonical lock order (§3 + S4): verifier_packs (FOR SHARE) → verifier_instances → verifier_leases → verifier_runs.
      // Acquire verifier_packs FOR SHARE before locking verifier_instances so concurrent verifierPackRetire +
      // verifierInstanceCreateBound + verifierRunAccept follow a strict total order (deadlock-free).
      if (requirePack) {
        const hint = ((await mgr.query(`SELECT id,pack,pack_version FROM verifier_instances WHERE id=$1`, [instanceId])) as Array<{ id: string; pack: string; pack_version: string }>)[0];
        if (hint && hint.pack && hint.pack_version) {
          await mgr.query(`SELECT id FROM verifier_packs WHERE name=$1 AND version=$2 FOR SHARE`, [hint.pack, hint.pack_version]);
        }
      }
      const inst = ((await mgr.query(
        requirePack
          ? `SELECT id,state,incarnation,binding_rev,pack,pack_version,kind,binding FROM verifier_instances WHERE id=$1 FOR UPDATE`
          : `SELECT id,state,incarnation,binding_rev,pack,pack_version FROM verifier_instances WHERE id=$1 FOR UPDATE`,
        [instanceId]
      )) as InstRow[])[0];
      const post = await replayAcceptPrior(mgr, instanceId, holder, opId, reqHash, reg, inst);
      if (post) return post;

      const lease = ((await mgr.query(`${LEASE_LIVE_SQL} FOR UPDATE`, [instanceId])) as LeaseRow[])[0];
      const existingRun = ((await mgr.query(`SELECT id,instance_id,tuple_sha256,op_id FROM verifier_runs WHERE id=$1 FOR UPDATE`, [runId])) as Array<{ id: string; instance_id: string; tuple_sha256: string; op_id: string }>)[0];
      if (hooks?.afterLocks) await hooks.afterLocks();

      // Exact §5 rejection priority: 1 conflict → 2 invalid_evidence → 3 inactive → 4 stale_acquisition.
      // Priority 1: global run_id conflict & single terminal run per acquisition.
      if (existingRun) {
        throw new VerifierLeaseError(2, "conflict", `run_id ${runId} already exists (${inst && existingRun.instance_id === inst.id ? "duplicate/conflicting tuple" : "different instance"})`);
      }
      if (lease && lease.holder === holder && lease.generation === genStr && lease.terminal_run_id !== null) {
        throw new VerifierLeaseError(2, "conflict", `acquisition gen ${genStr} already has terminal_run_id ${lease.terminal_run_id}`);
      }

      // Priority 2: pack / pack_version evidence binding mismatch & S4 registered pack + pinned spec enforcement.
      if (inst && input.pack !== undefined && input.pack !== inst.pack) {
        throw new VerifierLeaseError(2, "invalid_evidence", `pack mismatch: expected ${inst.pack}`);
      }
      if (inst && input.pack_version !== undefined && input.pack_version !== inst.pack_version) {
        throw new VerifierLeaseError(2, "invalid_evidence", `pack_version mismatch: expected ${inst.pack_version}`);
      }
      let verifiedPack: VerifierPackRecord | null = null;
      if (inst && requirePack) {
        if (inst.kind !== "pack") {
          throw new VerifierLeaseError(
            2,
            "invalid_evidence",
            `instance ${inst.id} has kind=${String(inst.kind ?? "")}; --require-registered-pack requires a pack instance`
          );
        }
        let target = "";
        try {
          const parsedBinding = JSON.parse(String(inst.binding || ""));
          if (!parsedBinding || typeof parsedBinding !== "object" || Array.isArray(parsedBinding) || typeof parsedBinding.target !== "string" || !parsedBinding.target.trim()) {
            throw new Error("missing target");
          }
          target = parsedBinding.target.trim();
        } catch {
          throw new VerifierLeaseError(2, "invalid_evidence", `instance ${inst.id} binding JSON missing valid target`);
        }
        try {
          verifiedPack = await verifierPackResolveIn(
            mgr,
            {
              name: inst.pack,
              version: inst.pack_version,
              target,
              expected_manifest_sha256: expectedManifest || undefined,
              expected_engine: expectedEngine || undefined,
              require_signed: input.allow_unsigned_pack !== true,
              key_table: input.pack_key_table ?? undefined,
              canonical_manifest: input.pack_canonical_manifest,
            },
            false
          );
        } catch (e) {
          if (e instanceof VerifierPackError) {
            throw new VerifierLeaseError(
              2,
              "invalid_evidence",
              `registered pack ${inst.pack}@${inst.pack_version} refused (${e.reason}): ${e.message}`
            );
          }
          throw e;
        }
        const exactSpec = verifiedPack.specs.find(
          (s) => s.spec_id === specId && s.spec_version === specVersion && s.sha256 === specSha
        );
        if (!exactSpec) {
          const sameIdVer = verifiedPack.specs.find(
            (s) => s.spec_id === specId && s.spec_version === specVersion
          );
          if (sameIdVer) {
            throw new VerifierLeaseError(
              2,
              "invalid_evidence",
              `registered pack ${inst.pack}@${inst.pack_version} spec ${specId}@v${specVersion} sha256 mismatch (report=${specSha.slice(0, 12)} != pinned=${sameIdVer.sha256.slice(0, 12)})`
            );
          }
          const sameId = verifiedPack.specs.find((s) => s.spec_id === specId);
          if (sameId) {
            throw new VerifierLeaseError(
              2,
              "invalid_evidence",
              `registered pack ${inst.pack}@${inst.pack_version} spec ${specId} version mismatch (report=v${specVersion} not pinned)`
            );
          }
          throw new VerifierLeaseError(
            2,
            "invalid_evidence",
            `spec ${specId}@v${specVersion} is not pinned in registered pack ${inst.pack}@${inst.pack_version}`
          );
        }
      }

      // Priority 3: instance active & binding_rev match.
      if (!inst || inst.state !== "active") {
        throw new VerifierLeaseError(2, "inactive", `verifier instance ${instanceId} unavailable`);
      }
      if (input.binding_rev !== undefined && Number(inst.binding_rev) !== input.binding_rev) {
        throw new VerifierLeaseError(2, "inactive", `binding_rev mismatch: current=${inst.binding_rev}`);
      }

      // Priority 4: authority identity fence (registry_id / registry_incarnation / incarnation).
      if (
        (input.registry_id && input.registry_id !== reg.registry_id) ||
        (input.registry_incarnation && input.registry_incarnation !== reg.registry_incarnation) ||
        (input.incarnation && input.incarnation !== inst.incarnation)
      ) {
        throw new VerifierLeaseError(2, "stale_acquisition", "authority identity mismatch");
      }

      const tupleSha = canonicalExecutionTupleHash({
        registry_id: reg.registry_id,
        registry_incarnation: reg.registry_incarnation,
        instance_id: inst.id,
        incarnation: inst.incarnation,
        binding_rev: Number(inst.binding_rev),
        run_id: runId,
        executor: holder,
        generation: genStr,
        attempt_id: attemptId,
        verdict,
        judged_at: judgedAt,
        target_sha: targetSha,
        spec_id: specId,
        spec_version: specVersion,
        spec_sha256: specSha,
        payload_sha256: payloadSha,
        archive_sha256: archiveSha,
        engine_version: engineVersion,
        evidence_ref: evidenceRef,
      });

      if (hooks?.beforeSeal) await hooks.beforeSeal(mgr);
      // Atomic conditional terminal seal at lock-after clock_timestamp().
      const sealed = pgRows<{ generation: string; updated: string }>(await mgr.query(
        SEAL_LEASE_SQL,
        [instanceId, holder, genStr, runId, attemptId]
      ))[0];
      if (!sealed) {
        throw new VerifierLeaseError(2, "stale_acquisition", `cannot accept run ${runId}: lease ${instanceId} gen ${genStr} stale or expired`);
      }
      if (hooks?.afterLeaseSeal) await hooks.afterLeaseSeal();

      const ts = sealed.updated;
      await mgr.query(
        `INSERT INTO verifier_runs(id,instance_id,verdict,judged_at,target_sha,payload_sha256,archive_sha256,executor,engine_version,created,mode,lease_generation,attempt_id,op_id,spec_id,spec_version,spec_sha256,evidence_ref,publish_state,tuple_sha256) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'s2',$11::bigint,$12,$13,$14,$15,$16,$17,'pending',$18)`,
        [runId, inst.id, verdict, judgedAt, targetSha, payloadSha, archiveSha, holder, engineVersion, ts, genStr, attemptId, opId, specId, specVersion, specSha, evidenceRef, tupleSha]
      );
      if (hooks?.afterRunWrite) await hooks.afterRunWrite();

      const receipt: VerifierRunAcceptReceipt = {
        registry_id: reg.registry_id,
        registry_incarnation: reg.registry_incarnation,
        instance_id: inst.id,
        incarnation: inst.incarnation,
        binding_rev: Number(inst.binding_rev),
        run_id: runId,
        executor: holder,
        generation: genStr,
        attempt_id: attemptId,
        op_id: opId,
        verdict,
        judged_at: judgedAt,
        target_sha: targetSha,
        spec_id: specId,
        spec_version: specVersion,
        spec_sha256: specSha,
        payload_sha256: payloadSha,
        archive_sha256: archiveSha,
        engine_version: engineVersion,
        evidence_ref: evidenceRef,
        publish_state: "pending",
        tuple_sha256: tupleSha,
        created: ts,
        mode: "s2",
        ...(verifiedPack ? { pack_id: verifiedPack.id, pack_manifest_sha256: verifiedPack.manifest_sha256 } : {}),
      };

      await mgr.query(
        `INSERT INTO verifier_op_receipts(op_id,instance_id,kind,actor,request_sha256,generation,outcome,result_json,created) VALUES($1,$2,'accept',$3,$4,$5::bigint,'accepted',$6,$7)`,
        [opId, inst.id, holder, reqHash, genStr, JSON.stringify(receipt), ts]
      );
      if (hooks?.afterReceiptWrite) await hooks.afterReceiptWrite();

      await logEvent(mgr, "verifier.run.accept", "verifier_instance", inst.id, {
        run_id: runId,
        op_id: opId,
        executor: holder,
        generation: genStr,
        attempt_id: attemptId,
        verdict,
        tuple_sha256: tupleSha,
        evidence_ref: evidenceRef,
        publish_state: "pending",
        ...(verifiedPack ? { pack_id: verifiedPack.id, pack_manifest_sha256: verifiedPack.manifest_sha256 } : {}),
      });
      if (hooks?.afterAuditWrite) await hooks.afterAuditWrite();

      return { ...receipt, duplicate: false };
    });
  } catch (e) {
    throw redactPgError(e);
  }
}

export async function verifierRunPublishRead(
  ds: DataSource,
  input: { instance_id: string; run_id: string; evidence_ref?: string }
): Promise<{ instance_id: string; run_id: string; publish_state: PublishState; evidence_ref: string }> {
  requirePg(ds);
  const instanceId = validateToken(input.instance_id, "instance_id");
  const runId = validateSafeRunId(input.run_id, "run_id");
  const expectedRef = input.evidence_ref !== undefined ? validateEvidenceRef(input.evidence_ref) : undefined;
  try {
    const row = ((await ds.query(
      `SELECT id,instance_id,mode,publish_state,evidence_ref FROM verifier_runs WHERE id=$1 AND instance_id=$2`,
      [runId, instanceId]
    )) as Array<{ id: string; instance_id: string; mode: string; publish_state: PublishState; evidence_ref: string }>)[0];
    if (!row) throw new VerifierLeaseError(1, "not_found", `verifier run not found: ${runId}`);
    if (row.mode !== "s2") throw new VerifierLeaseError(2, "conflict", `run ${runId} is not an S2 run (mode=${row.mode})`);
    const committedRef = validateEvidenceRef(row.evidence_ref);
    if (expectedRef && expectedRef !== committedRef) {
      throw new VerifierLeaseError(2, "conflict", `evidence_ref mismatch for run ${runId}`);
    }
    return { instance_id: instanceId, run_id: runId, publish_state: row.publish_state, evidence_ref: committedRef };
  } catch (e) {
    throw redactPgError(e);
  }
}

export async function verifierRunPublish(
  ds: DataSource,
  input: VerifierRunPublishInput
): Promise<VerifierRunPublishResult> {
  requirePg(ds);
  const instanceId = validateToken(input.instance_id, "instance_id");
  const runId = validateSafeRunId(input.run_id, "run_id");
  const actor = validateToken(input.actor, "actor");
  if (input.state !== "ready" && input.state !== "evidence_unavailable") {
    throw new VerifierLeaseError(2, "invalid", "publish state must be ready|evidence_unavailable");
  }

  try {
    return await runTx(ds, async (mgr) => {
      const row = ((await mgr.query(
        `SELECT id,instance_id,mode,publish_state,evidence_ref FROM verifier_runs WHERE id=$1 AND instance_id=$2 FOR UPDATE`,
        [runId, instanceId]
      )) as Array<{ id: string; instance_id: string; mode: string; publish_state: PublishState; evidence_ref: string }>)[0];
      if (!row) throw new VerifierLeaseError(1, "not_found", `verifier run not found: ${runId}`);
      if (row.mode !== "s2") throw new VerifierLeaseError(2, "conflict", `run ${runId} is not an S2 run (mode=${row.mode})`);
      if (row.publish_state === input.state) {
        return { instance_id: instanceId, run_id: runId, previous_state: row.publish_state, publish_state: row.publish_state, evidence_ref: row.evidence_ref, changed: false };
      }
      await mgr.query(`UPDATE verifier_runs SET publish_state=$1 WHERE id=$2 AND instance_id=$3`, [input.state, runId, instanceId]);
      await logEvent(mgr, "verifier.run.publish", "verifier_run", runId, {
        instance_id: instanceId,
        run_id: runId,
        actor,
        previous_state: row.publish_state,
        publish_state: input.state,
        evidence_ref: row.evidence_ref,
        ...(input.reason ? { reason: String(input.reason).slice(0, 200) } : {}),
      });
      return { instance_id: instanceId, run_id: runId, previous_state: row.publish_state, publish_state: input.state, evidence_ref: row.evidence_ref, changed: true };
    });
  } catch (e) {
    throw redactPgError(e);
  }
}
