/**
 * #205 S2 / #438: `verify run --instance` — one lease acquisition around one run.
 * claim → execute (renewing between checks) → atomic hand-back with the full claim fence → publish → release.
 *
 * The lease is released when the outcome is known (execution failed, or the registry refused the
 * hand-back). It is NOT released when the commit outcome is unknown: the caller looks up the accept
 * receipt first, so a run that did commit is not redone blindly.
 */
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { DataSource } from "typeorm";
import { pgOrm } from "../../../core/database/src/orm-access";
import { lastFlagOf, type Env } from "../../../core/database/src/types";
import { C, emitJson, out, paint } from "../../../core/text/src/fmt";
import type { VerifyReport } from "../../../verify/core/src/contract";
import {
  redactPgError,
  validateToken,
  validateTtlSeconds,
  VerifierLeaseError,
  verifierLeaseClaim,
  verifierLeaseRelease,
  verifierLeaseRenew,
  type VerifierLeaseReason,
} from "../../../research/pipeline/src/verifier-leases";
import type { VerifierPackKeyTable } from "../../../research/pipeline/src/verifier-packs";
import { acceptAndPublishRun, type HandbackResult } from "./verify-handback";
import { packEnforcementUsage, resolveReportKeys } from "./verify-lease";
import { loadSigningKeyTable } from "./verify-pack";
import type { ReportValidationContext } from "./verify-report-validate";

/** Longest `--op-id` base: the suffixes (`.renew-N` is the longest) must stay within the 128-char token. */
export const MAX_RUN_OP_BASE = 100;

export interface RunLeaseInput {
  verifyRoot: string;
  instance_id: string;
  holder: string;
  /** Receipts are `<base>.claim` / `.renew-N` / `.accept` / `.release`. */
  op_base: string;
  ttl_seconds: number;
  spec_sha256: string;
  validation: ReportValidationContext;
  pack?: {
    require_registered_pack: true;
    allow_unsigned_pack: boolean;
    pack_key_table: VerifierPackKeyTable | null;
    expected_manifest_sha256?: string;
    expected_engine?: string;
  };
}

interface LeaseFacts {
  instance_id: string;
  generation: string;
  attempt_id: string;
  renewals: number;
  renew_error?: string;
}

export type RunLeaseResult =
  | (LeaseFacts & { accepted: true; report_file: string; handback: HandbackResult })
  | (LeaseFacts & {
      accepted: false;
      rc: number;
      reason: VerifierLeaseReason;
      error: string;
      /** Where the only local copy of the report is, when the checks produced one. */
      report_file?: string;
      lease_released: boolean;
      release_error?: string;
    });

/**
 * `execute` runs the checks and returns the path of the report it wrote OUTSIDE `reports/`. It calls
 * `keepAlive` between checks; that renews once a third of the TTL has passed, so a single check shorter
 * than two thirds of the TTL never loses the lease. A refused claim throws (nothing was executed).
 */
export async function runWithLease(ds: DataSource, input: RunLeaseInput, execute: (keepAlive: () => Promise<void>) => Promise<string>): Promise<RunLeaseResult> {
  const { instance_id, holder, op_base, ttl_seconds } = input;
  const claimedAt = Date.now(); // before the claim: the registry's expiry cannot be earlier than this + TTL
  const claim = await verifierLeaseClaim(ds, { instance_id, holder, op_id: `${op_base}.claim`, ttl_seconds });
  const fence = {
    registry_id: claim.registry_id,
    registry_incarnation: claim.registry_incarnation,
    incarnation: claim.incarnation,
  };
  const facts: LeaseFacts = { instance_id, generation: String(claim.generation), attempt_id: String(claim.attempt_id), renewals: 0 };

  // Renewal is driven by the execution, not by a timer: checkers are synchronous (SQLite, spawnSync), so a timer
  // would not fire during a run. A failed renewal is reported, not thrown — the hand-back's own fence decides.
  let seq = 0;
  let renewedAt = claimedAt;
  const keepAlive = async (): Promise<void> => {
    const now = Date.now();
    if (now - renewedAt < (ttl_seconds * 1000) / 3) return;
    seq += 1;
    try {
      await verifierLeaseRenew(ds, { instance_id, holder, generation: facts.generation, op_id: `${op_base}.renew-${seq}`, ttl_seconds, ...fence });
      facts.renewals += 1;
      renewedAt = now;
    } catch (e: any) {
      facts.renew_error = e?.message || String(e);
    }
  };

  const refused = async (e: unknown, reportFile: string | undefined, release: boolean): Promise<RunLeaseResult> => {
    const err = e instanceof VerifierLeaseError ? e : null;
    let released = false;
    let releaseError: string | undefined;
    if (release) {
      try {
        await verifierLeaseRelease(ds, { instance_id, holder, generation: facts.generation, op_id: `${op_base}.release`, ...fence });
        released = true;
      } catch (re: any) {
        releaseError = re?.message || String(re);
      }
    }
    return {
      ...facts,
      accepted: false,
      rc: err?.rc ?? 1,
      reason: err?.reason ?? "process_error",
      error: (e as any)?.message || String(e),
      ...(reportFile ? { report_file: reportFile } : {}),
      lease_released: released,
      ...(releaseError ? { release_error: releaseError } : {}),
    };
  };

  let reportFile: string;
  try {
    reportFile = await execute(keepAlive);
  } catch (e) {
    return refused(e, undefined, true);
  }

  try {
    const handback = await acceptAndPublishRun(input.verifyRoot, ds, {
      instance_id,
      holder,
      op_id: `${op_base}.accept`,
      generation: facts.generation,
      attempt_id: facts.attempt_id,
      report_path: reportFile,
      spec_sha256: input.spec_sha256,
      binding_rev: claim.binding_rev,
      release_op_id: `${op_base}.release`,
      ...fence,
      ...(input.pack ?? {}),
    }, input.validation);
    return { ...facts, accepted: true, report_file: reportFile, handback };
  } catch (e) {
    const err = e instanceof VerifierLeaseError ? e : redactPgError(e);
    return refused(err, reportFile, err.rc === 2);
  }
}

// ── CLI side ────────────────────────────────────────────────────────────────

const ONLY_WITH_INSTANCE = ["holder", "ttl", "op-id", "require-registered-pack", "allow-unsigned", "pack-keys", "expect-manifest", "expect-engine"];
export const RUN_INSTANCE_FLAGS = ["instance", ...ONLY_WITH_INSTANCE];
const USAGE_RUN_INSTANCE = "usage: verify run <spec-id> --db <snapshot.sqlite> --instance <instance-id> --holder <holder> [--ttl <seconds>] [--op-id <base>] [--require-registered-pack [--pack-keys <file>|--allow-unsigned] [--expect-manifest <sha256>] [--expect-engine <semver>]]";

/** I/O-free usage check for the lease flags of `verify run` (#175 ordering). null without --instance. */
export function runInstanceUsage(rest: string[], flags: Record<string, any>): string | null {
  if (flags.instance === undefined) {
    const stray = ONLY_WITH_INSTANCE.find((k) => flags[k] !== undefined);
    return stray ? `--${stray} only applies with --instance` : null;
  }
  if (!rest[0]) return `verify run --instance needs <spec-id> — ${USAGE_RUN_INSTANCE}`;
  if (!lastFlagOf(flags.db)) return `verify run --instance needs --db <snapshot.sqlite> — ${USAGE_RUN_INSTANCE}`;
  try {
    validateToken(flags.instance, "--instance");
    validateToken(flags.holder, "--holder");
    if (flags.ttl !== undefined) validateTtlSeconds(flags.ttl);
    if (flags["op-id"] !== undefined && validateToken(flags["op-id"], "--op-id").length > MAX_RUN_OP_BASE) {
      return `--op-id must be at most ${MAX_RUN_OP_BASE} chars (receipts append .claim/.renew-N/.accept/.release)`;
    }
  } catch (e: any) {
    return `${e?.message || e} — ${USAGE_RUN_INSTANCE}`;
  }
  return packEnforcementUsage(flags);
}

export interface JudgedRun {
  report: VerifyReport;
  /** Report file written by the run, outside `reports/`. */
  file: string;
  /** Extra JSON fields of the plain `verify run` output (provenance, submission scan). */
  extra: Record<string, unknown>;
}

export interface LeasedRunHooks {
  verifyRoot: string;
  /** sha256 of the exact spec.json bytes that are executed. */
  specSha: string;
  /** Run the checks, calling `keepAlive` between them, and write the report into `dir`. */
  execute: (dir: string, keepAlive: () => Promise<void>) => Promise<JudgedRun>;
  /** Archive a published report (`reports/<run_id>.json`); null when --no-archive. */
  archive: ((report: VerifyReport) => { path: string; archive_id: string }) | null;
  printVerdicts: (report: VerifyReport) => void;
}

/** `verify run --instance`: rc 0 accepted+published · rc 2 refused · rc 1 process error (see `next`). */
export async function runLeased(env: Env, args: any, hooks: LeasedRunHooks): Promise<number> {
  const { ctx } = env;
  const f = args.flags;
  const instanceId = String(f.instance).trim();
  const holder = String(f.holder).trim();
  const opBase = f["op-id"] !== undefined ? String(f["op-id"]).trim() : `run-${randomBytes(8).toString("hex")}`;
  const ttl = validateTtlSeconds(f.ttl);
  const requirePack = f["require-registered-pack"] === true;
  const fail = (message: string, rc: number, more: Record<string, unknown>): number => {
    if (ctx.json) emitJson(ctx, { error: message, accepted: false, ...more });
    else {
      out(ctx, paint(C.red, `  ✗ ${more.reason ? `[${more.reason}] ` : ""}${message}`, ctx.color));
      if (more.report_kept) out(ctx, paint(C.dim, `  report kept (not published): ${more.report_kept}`, ctx.color));
      if (more.next) out(ctx, paint(C.dim, `  next: ${more.next}`, ctx.color));
    }
    return rc;
  };

  let judged: JudgedRun | undefined;
  let result: RunLeaseResult;
  try {
    const packKeys = requirePack && typeof f["pack-keys"] === "string" ? loadSigningKeyTable(f["pack-keys"].trim()) : null;
    const ds = await pgOrm(env);
    result = await runWithLease(ds, {
      verifyRoot: hooks.verifyRoot,
      instance_id: instanceId,
      holder,
      op_base: opBase,
      ttl_seconds: ttl,
      spec_sha256: hooks.specSha,
      validation: {
        registrationsDir: join(hooks.verifyRoot, "registrations"),
        binariesDir: join(hooks.verifyRoot, "binaries"),
        resolveKeyTable: () => resolveReportKeys(hooks.verifyRoot),
      },
      ...(requirePack
        ? {
            pack: {
              require_registered_pack: true as const,
              allow_unsigned_pack: f["allow-unsigned"] === true,
              pack_key_table: packKeys,
              expected_manifest_sha256: typeof f["expect-manifest"] === "string" ? f["expect-manifest"].trim().toLowerCase() : undefined,
              expected_engine: typeof f["expect-engine"] === "string" ? f["expect-engine"].trim() : undefined,
            },
          }
        : {}),
    }, async (keepAlive) => {
      judged = await hooks.execute(join(hooks.verifyRoot, "handback"), keepAlive);
      return judged.file;
    });
  } catch (e: any) {
    // Nothing was executed: key table, connection or claim refusal.
    const err = redactPgError(e);
    return fail(err.message, err.rc, { reason: err.reason, instance_id: instanceId });
  }

  const lease = { instance_id: instanceId, generation: result.generation, attempt_id: result.attempt_id, op_id: opBase, renewals: result.renewals, ...(result.renew_error ? { renew_error: result.renew_error } : {}) };

  if (!result.accepted) {
    const next = result.rc !== 2 && result.report_file
      ? `the commit outcome is unknown — check before redoing: verify lease receipt ${opBase}.accept --holder ${holder} (the lease is kept until it expires)`
      : !result.lease_released
        ? `the lease was not released by this command; it expires by itself within ${ttl}s unless another holder already has it`
        : undefined;
    return fail(result.error, result.rc, {
      ...lease,
      reason: result.reason,
      lease_released: result.lease_released,
      ...(result.release_error ? { release_error: result.release_error } : {}),
      ...(result.report_file ? { report_kept: result.report_file } : {}),
      ...(next ? { next } : {}),
    });
  }

  const { report, extra } = judged!;
  const hb = result.handback;
  const published = hb.publish_state === "ready";
  if (published) {
    // The published copy comes from the immutable blob; the hand-back copy has served its purpose.
    try { rmSync(result.report_file, { force: true }); } catch { /* a leftover copy is harmless */ }
  }
  let archived: { path: string; archive_id: string } | undefined;
  let archiveError = "";
  if (published && hooks.archive) {
    try {
      archived = hooks.archive(report);
    } catch (e: any) {
      archiveError = e?.message || String(e);
    }
  }
  const next = !published
    ? `the run IS accepted; do not redo it — publish it: verify lease publish ${instanceId} ${report.run_id} --holder ${holder}`
    : archiveError
      ? `the run IS accepted and published; archive it: verify archive ${report.run_id}`
      : undefined;
  const payload = {
    accepted: true,
    run_id: report.run_id,
    spec_id: report.spec_id,
    spec_version: report.verifier.spec_version,
    overall: report.overall,
    summary: report.summary,
    ...lease,
    publish_state: hb.publish_state,
    ...(hb.report_path ? { report_path: hb.report_path } : {}),
    ...(published ? {} : { report_kept: result.report_file }),
    ...(hb.publish_error ? { publish_error: hb.publish_error } : {}),
    released: hb.released === true,
    ...(hb.cleanup_pending ? { cleanup_pending: true, cleanup_error: hb.cleanup_error } : {}),
    ...extra,
    archive: archived ?? null,
    ...(archiveError ? { archive_error: archiveError } : {}),
    ...(next ? { next } : {}),
  };
  if (ctx.json) emitJson(ctx, payload);
  else {
    hooks.printVerdicts(report);
    out(ctx, `  ${published ? "✓" : "…"} accepted: instance=${instanceId} gen=${result.generation} publish=${hb.publish_state}${hb.cleanup_pending ? " [cleanup_pending]" : ""}`);
    if (hb.report_path) out(ctx, paint(C.dim, `  report: ${hb.report_path}`, ctx.color));
    else out(ctx, paint(C.red, `  ✗ not published: ${hb.publish_error ?? hb.publish_state}; copy kept at ${result.report_file}`, ctx.color));
    if (archived) out(ctx, paint(C.dim, `  archive: ${archived.path}  (${archived.archive_id})`, ctx.color));
    else if (archiveError) out(ctx, paint(C.red, `  ✗ archive failed: ${archiveError}`, ctx.color));
    if (next) out(ctx, paint(C.dim, `  next: ${next}`, ctx.color));
  }
  return published && !archiveError ? 0 : 1;
}
