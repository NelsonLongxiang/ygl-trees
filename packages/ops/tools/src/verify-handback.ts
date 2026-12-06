/**
 * #205 S2 (Slice 2): Lock-free evidence staging, pure report validation,
 * and idempotent post-commit publish / recovery for leased verifier runs.
 *
 * Protocol (docs/reviews/verifier-s2-lease-plan.md §§5–7):
 *  1. stageAndValidateReport: read caller file ONCE into memory, stage into the
 *     content-addressed immutable blob store (`$YGL_HOME/verify/blobs/`), re-read
 *     and verify SHA-256 on disk, then run `validateReportArtifact` with ZERO writes
 *     to `reports/` or `specs/`. Caller mutating/deleting the input path afterward
 *     cannot alter committed bytes (C7).
 *  2. commit: `verifierRunAccept` atomically seals `verifier_leases.terminal_run_id`,
 *     inserts `verifier_runs` (`mode='s2'`, `publish_state='pending'`), receipt & audit.
 *  3. publishAcceptedRun: idempotently materializes `$YGL_HOME/verify/reports/<run_id>.json`
 *     from the immutable staged blob and transitions `publish_state` to `ready`.
 *     - Missing/corrupt staged blob → marks `evidence_unavailable` without writing fake nav.
 *     - Navigation write failure → keeps PG run intact as `pending`, never claims `ready`.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DataSource } from "typeorm";
import type { VerifyReport } from "../../../verify/core/src/contract";
import { payloadHash } from "../../../verify/core/src/engine";
import { blobPath, hasBlob, putBlob } from "./blob-store";
import { validateReportArtifact, type ReportValidationContext, type ReportValidationResult } from "./verify-report-validate";
import { VerifierLeaseError, verifierLeaseRelease } from "../../../research/pipeline/src/verifier-leases";
import type { VerifierPackKeyTable } from "../../../research/pipeline/src/verifier-packs";
import {
  S2_VERDICTS,
  validateSafeRunId,
  validateSha256Hex,
  verifierRunAccept,
  verifierRunPublish,
  verifierRunPublishRead,
  type HandbackTestHooks,
  type PublishState,
  type VerifierRunAcceptInput,
  type VerifierRunAcceptReceipt,
} from "../../../research/pipeline/src/verifier-handback";

const shaHex = (buf: Buffer): string => createHash("sha256").update(buf).digest("hex");

export interface StagedEvidence {
  report: VerifyReport;
  validation: ReportValidationResult;
  run_id: string;
  spec_id: string;
  spec_version: number;
  spec_sha256: string;
  verdict: string;
  judged_at: string;
  engine_version: string;
  target_sha: string;
  payload_sha256: string;
  archive_sha256: string;
  evidence_ref: string;
  evidence_sha256: string;
}

export interface StageOptions {
  spec_sha256?: string;
  target_sha?: string;
  archive_path?: string;
}

export interface PublishHooks {
  beforeWriteReport?: (dest: string) => void;
}

export interface HandbackResult extends VerifierRunAcceptReceipt {
  duplicate: boolean;
  report_path?: string;
  publish_error?: string;
  released?: boolean;
  released_generation?: string;
  cleanup_pending?: boolean;
  cleanup_error?: string;
}

/**
 * Stage report (and optional archive) into immutable content-addressed blobs and run
 * pure verification BEFORE acquiring any PG instance/lease lock (zero `reports/` writes).
 */
export function stageAndValidateReport(
  verifyRoot: string,
  reportPath: string,
  validationCtx: ReportValidationContext,
  opts: StageOptions = {}
): StagedEvidence {
  let rawBytes: Buffer;
  try {
    rawBytes = readFileSync(reportPath);
  } catch (e: any) {
    throw new VerifierLeaseError(2, "invalid_evidence", `cannot read report: ${e?.message || e}`);
  }
  const staged = putBlob(verifyRoot, rawBytes, "report.json", "application/json");
  const immutablePath = blobPath(verifyRoot, staged.sha256);
  const frozenBytes = readFileSync(immutablePath);
  if (shaHex(frozenBytes) !== staged.sha256) {
    throw new VerifierLeaseError(1, "process_error", "staged report blob failed integrity check");
  }

  let report: VerifyReport;
  try {
    report = JSON.parse(frozenBytes.toString("utf8")) as VerifyReport;
  } catch (e: any) {
    throw new VerifierLeaseError(2, "invalid_evidence", `report is not valid JSON: ${e?.message || e}`);
  }

  const validation = validateReportArtifact(report, validationCtx);
  if (!validation.ok) {
    throw new VerifierLeaseError(2, "invalid_evidence", `report validation failed: ${validation.problems.join("; ")}`);
  }
  if (!report.run_id || !report.spec_id) {
    throw new VerifierLeaseError(2, "invalid_evidence", "report must declare both run_id and spec_id for S2 hand-back");
  }
  const runId = validateSafeRunId(report.run_id, "run_id");
  const specId = validateSafeRunId(report.spec_id, "spec_id");
  if (!S2_VERDICTS.has(String(report.overall || ""))) {
    throw new VerifierLeaseError(2, "invalid_evidence", `invalid report overall verdict: ${String(report.overall)}`);
  }
  const judgedAt = String(report.finished || "").trim();
  if (!judgedAt || Number.isNaN(Date.parse(judgedAt))) {
    throw new VerifierLeaseError(2, "invalid_evidence", "report finished timestamp missing or invalid");
  }
  const specVersion = Number(report.verifier?.spec_version);
  if (!Number.isSafeInteger(specVersion) || specVersion < 0) {
    throw new VerifierLeaseError(2, "invalid_evidence", "report verifier.spec_version missing or invalid");
  }
  const engineVersion = String(report.verifier?.engine_version || "").trim();
  if (!engineVersion) {
    throw new VerifierLeaseError(2, "invalid_evidence", "report verifier.engine_version missing");
  }

  const specSha = validateSha256Hex(opts.spec_sha256, "spec_sha256");
  const reportTargetSha = String(report.data_source?.sha256 || "").trim();
  const requestedTargetSha = opts.target_sha !== undefined ? String(opts.target_sha).trim() : "";
  if (requestedTargetSha && reportTargetSha && requestedTargetSha !== reportTargetSha) {
    throw new VerifierLeaseError(2, "invalid_evidence", `target_sha mismatch: caller ${requestedTargetSha} ≠ report data_source.sha256 ${reportTargetSha}`);
  }
  const targetSha = requestedTargetSha || reportTargetSha;

  let archiveSha = "";
  if (opts.archive_path) {
    let archiveBytes: Buffer;
    try {
      archiveBytes = readFileSync(opts.archive_path);
    } catch (e: any) {
      throw new VerifierLeaseError(2, "invalid_evidence", `cannot read archive: ${e?.message || e}`);
    }
    const stagedArchive = putBlob(verifyRoot, archiveBytes, "archive.zip", "application/zip");
    const frozenArchive = readFileSync(blobPath(verifyRoot, stagedArchive.sha256));
    if (shaHex(frozenArchive) !== stagedArchive.sha256) {
      throw new VerifierLeaseError(1, "process_error", "staged archive blob failed integrity check");
    }
    archiveSha = stagedArchive.sha256;
  }

  return {
    report,
    validation,
    run_id: runId,
    spec_id: specId,
    spec_version: specVersion,
    spec_sha256: specSha,
    verdict: report.overall,
    judged_at: judgedAt,
    engine_version: engineVersion,
    target_sha: targetSha,
    payload_sha256: validation.payload_sha256,
    archive_sha256: archiveSha,
    evidence_ref: `sha256:${staged.sha256}`,
    evidence_sha256: staged.sha256,
  };
}

/**
 * Post-commit idempotent publish (Design §7):
 * Reads committed evidence solely from its immutable content-addressed blob (`evidence_ref`),
 * re-verifies SHA-256 and report `payloadHash`, writes `reports/<run_id>.json` atomically,
 * and transitions PG `publish_state` to `ready`.
 */
export async function publishAcceptedRun(
  verifyRoot: string,
  ds: DataSource,
  input: { instance_id: string; run_id: string; evidence_ref?: string; actor: string },
  hooks?: PublishHooks
): Promise<{ instance_id: string; run_id: string; publish_state: PublishState; report_path?: string; publish_error?: string; changed: boolean }> {
  // Authoritative PG check FIRST: never write reports/ for an unknown run, non-S2 run, or mismatched evidence_ref.
  const committed = await verifierRunPublishRead(ds, {
    instance_id: input.instance_id,
    run_id: input.run_id,
    evidence_ref: input.evidence_ref,
  });
  const { instance_id: instanceId, run_id: runId, evidence_ref: evidenceRef } = committed;
  const sha = evidenceRef.slice("sha256:".length);

  const markUnavailable = async (reason: string, errMsg = reason) => {
    const res = await verifierRunPublish(ds, { instance_id: instanceId, run_id: runId, state: "evidence_unavailable", actor: input.actor, reason });
    return { instance_id: instanceId, run_id: runId, publish_state: res.publish_state, publish_error: errMsg, changed: res.changed };
  };

  if (!hasBlob(verifyRoot, sha)) return markUnavailable("staged evidence blob missing");

  let bytes: Buffer;
  try {
    bytes = readFileSync(blobPath(verifyRoot, sha));
  } catch (e: any) {
    return markUnavailable("staged evidence unreadable", String(e?.message || e));
  }
  if (shaHex(bytes) !== sha) return markUnavailable("staged evidence digest mismatch");

  try {
    const parsed = JSON.parse(bytes.toString("utf8")) as VerifyReport;
    if (!parsed.payload_sha256 || parsed.payload_sha256 !== payloadHash({ ...parsed, payload_sha256: undefined } as VerifyReport)) {
      return markUnavailable("staged report payload_sha256 invalid");
    }
  } catch (e: any) {
    return markUnavailable("staged report malformed JSON", String(e?.message || e));
  }

  const reportsDir = join(verifyRoot, "reports");
  const dest = join(reportsDir, `${runId}.json`);
  try {
    mkdirSync(reportsDir, { recursive: true });
    if (hooks?.beforeWriteReport) hooks.beforeWriteReport(dest);
    const tmp = join(reportsDir, `.${runId}.${randomBytes(4).toString("hex")}.tmp`);
    writeFileSync(tmp, bytes);
    try {
      renameSync(tmp, dest);
    } catch (e) {
      try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
      throw e;
    }
  } catch (e: any) {
    return { instance_id: instanceId, run_id: runId, publish_state: committed.publish_state, publish_error: String(e?.message || e), changed: false };
  }

  const res = await verifierRunPublish(ds, { instance_id: instanceId, run_id: runId, state: "ready", actor: input.actor });
  return { instance_id: instanceId, run_id: runId, publish_state: res.publish_state, report_path: dest, changed: res.changed };
}

/**
 * Full S2 Slice 2 hand-back orchestration:
 *  1. Stage & pure-validate outside PG locks.
 *  2. Atomic PG accept (`verifierRunAccept`).
 *  3. Post-commit idempotent publish (`publishAcceptedRun`).
 *  4. Optional post-commit conditional release (`verifierLeaseRelease`); release failure
 *     never rolls back the committed run and surfaces `cleanup_pending: true`.
 */
export async function acceptAndPublishRun(
  verifyRoot: string,
  ds: DataSource,
  input: {
    instance_id: string;
    holder: string;
    op_id: string;
    generation: string | bigint;
    attempt_id: string;
    report_path: string;
    spec_sha256: string;
    archive_path?: string;
    target_sha?: string;
    registry_id?: string;
    registry_incarnation?: string;
    incarnation?: string;
    binding_rev?: number;
    pack?: string;
    pack_version?: string;
    release_op_id?: string;
    require_registered_pack?: boolean;
    allow_unsigned_pack?: boolean;
    pack_key_table?: VerifierPackKeyTable | null;
    pack_canonical_manifest?: Buffer | string;
    expected_manifest_sha256?: string;
    expected_engine?: string;
  },
  validationCtx: ReportValidationContext,
  hooks?: { accept?: HandbackTestHooks; publish?: PublishHooks }
): Promise<HandbackResult> {
  const staged = stageAndValidateReport(verifyRoot, input.report_path, validationCtx, {
    spec_sha256: input.spec_sha256,
    target_sha: input.target_sha,
    archive_path: input.archive_path,
  });

  const acceptInput: VerifierRunAcceptInput = {
    instance_id: input.instance_id,
    run_id: staged.run_id,
    holder: input.holder,
    op_id: input.op_id,
    generation: input.generation,
    attempt_id: input.attempt_id,
    verdict: staged.verdict,
    judged_at: staged.judged_at,
    spec_id: staged.spec_id,
    spec_version: staged.spec_version,
    spec_sha256: staged.spec_sha256,
    payload_sha256: staged.payload_sha256,
    archive_sha256: staged.archive_sha256,
    target_sha: staged.target_sha,
    engine_version: staged.engine_version,
    evidence_ref: staged.evidence_ref,
    registry_id: input.registry_id,
    registry_incarnation: input.registry_incarnation,
    incarnation: input.incarnation,
    binding_rev: input.binding_rev,
    pack: input.pack,
    pack_version: input.pack_version,
    ...(input.require_registered_pack !== undefined ? { require_registered_pack: input.require_registered_pack } : {}),
    ...(input.allow_unsigned_pack !== undefined ? { allow_unsigned_pack: input.allow_unsigned_pack } : {}),
    ...(input.pack_key_table !== undefined ? { pack_key_table: input.pack_key_table } : {}),
    ...(input.pack_canonical_manifest !== undefined ? { pack_canonical_manifest: input.pack_canonical_manifest } : {}),
    ...(input.expected_manifest_sha256 !== undefined ? { expected_manifest_sha256: input.expected_manifest_sha256 } : {}),
    ...(input.expected_engine !== undefined ? { expected_engine: input.expected_engine } : {}),
  };

  const accepted = await verifierRunAccept(ds, acceptInput, hooks?.accept);
  let pub: { publish_state: PublishState; report_path?: string; publish_error?: string };
  try {
    pub = await publishAcceptedRun(
      verifyRoot,
      ds,
      { instance_id: accepted.instance_id, run_id: accepted.run_id, evidence_ref: accepted.evidence_ref, actor: input.holder },
      hooks?.publish
    );
  } catch (e: any) {
    pub = { publish_state: accepted.publish_state, publish_error: e?.message || String(e) };
  }

  const out: HandbackResult = {
    ...accepted,
    publish_state: pub.publish_state,
    ...(pub.report_path ? { report_path: pub.report_path } : {}),
    ...(pub.publish_error ? { publish_error: pub.publish_error } : {}),
  };

  if (input.release_op_id) {
    try {
      const rel = await verifierLeaseRelease(ds, {
        instance_id: accepted.instance_id,
        holder: input.holder,
        generation: accepted.generation,
        op_id: input.release_op_id,
        registry_id: accepted.registry_id,
        registry_incarnation: accepted.registry_incarnation,
        incarnation: accepted.incarnation,
      });
      out.released = true;
      out.released_generation = rel.released_generation;
    } catch (e: any) {
      out.released = false;
      out.cleanup_pending = true;
      out.cleanup_error = e?.message || String(e);
    }
  }

  return out;
}
