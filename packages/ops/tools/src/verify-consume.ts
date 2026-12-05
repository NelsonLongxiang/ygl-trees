/**
 * #310 Phase 1 downstream consumption binding verifier (implements ADR #310 Option A).
 *
 * Pure, read-only, zero-table, zero-watcher contract evaluator:
 * - Consumes independent `expected` target measurements plus outputs from existing read-only
 *   CLI JSON surfaces (`verify report <run_id> --json`, `verify trace <spec_id> --spec-version <N> --json`,
 *   `verify archive verify <file> --json`) and a trusted original run/archive receipt.
 * - Recomputes canonical `payload_sha256` via the engine's `payloadHash()`, enforces strict
 *   separation of all four digest domains (data_source.sha256 / payload_sha256 / archive_sha256 /
 *   zip_sha256), never treats caller-declared producer/as_of/subject as authenticated currency,
 *   and fails closed (`MATCHED_PASS` is the only verdict with `canAdvance: true`).
 * - Never writes task state, never calls `node unlock`, and never alters manual arbitration semantics.
 */
import type { MeasurementProducer, VerifyReport } from "../../../verify/core/src/contract";
import { payloadHash } from "../../../verify/core/src/engine";

export type ConsumeVerdict = "MATCHED_PASS" | "MISMATCH" | "UNKNOWN" | "NOT_PASS" | "INVALID";

export type ExpectedTargetKind = "sqlite-snapshot" | "material-only" | "file-surface" | "git-commit";

export interface ExpectedVerificationTarget {
  readonly targetKind: ExpectedTargetKind;
  readonly materialId: string;
  readonly specId: string;
  readonly specVersion: number;
  /** Independent SHA-256 of the exact frozen SQLite snapshot bytes (64 hex or `sha256:<64hex>`). */
  readonly dataSourceSha256?: string;
  /** Independent SHA-256 of the frozen material text/bundle. */
  readonly materialsSha256?: string;
  /** Allowed report contract versions (default: `["1.0", "1.1", "1.2"]`). */
  readonly allowedContractVersions?: readonly string[];
  /** Optional allowlist of verifier engine versions. */
  readonly allowedEngineVersions?: readonly string[];
  /** When true, requires signature + active non-revoked key verification (`signatureVerified: true`). */
  readonly requireSigned?: boolean;
  /** Explicit warning strings approved by consumer policy; unknown warnings never pass silently. */
  readonly allowedWarnings?: readonly string[];
  /** For `file-surface` targets: must be explicitly `true` to confirm input scan coverage is complete. */
  readonly fileSurfaceCoverageComplete?: boolean;
}

export interface TrustedRunReceipt {
  readonly run_id: string;
  /** Canonical manifest digest (`sha256:<64hex>`) recorded by the original trusted run/archive receipt. */
  readonly archive_sha256: string;
  /** Canonical report payload digest (`sha256:<64hex>`) captured alongside the trusted original run. */
  readonly report_payload_sha256: string;
  /** Optional exact zip byte SHA-256 recorded when the archive was created. */
  readonly zip_sha256?: string;
  /** Optional measured zip byte SHA-256 of the exact archive bytes fed to `verify archive verify`. */
  readonly observed_zip_sha256?: string;
  readonly archive_id?: string;
  readonly spec_id?: string;
  readonly spec_version?: number;
  readonly captured_cli_version?: string;
}

export interface TraceSnapshot {
  readonly spec_id?: string;
  readonly spec_version?: number;
  readonly material_id?: string;
  readonly materials_sha256?: string;
  readonly units?: readonly unknown[];
}

export interface ArchiveVerifyOutput {
  readonly ok: boolean;
  readonly archive_id: string | null;
  readonly archive_sha256: string | null;
  readonly items: number;
  readonly problems: readonly string[];
  readonly warnings: readonly string[];
  readonly rc?: number;
}

export interface SpecSnapshot {
  readonly spec_id?: string;
  readonly spec_version?: number;
  readonly materials_sha256?: string;
}

export interface EvaluateVerificationConsumptionInput {
  readonly expected: ExpectedVerificationTarget;
  readonly report: VerifyReport | null | undefined;
  readonly reportRc?: number;
  readonly trace: TraceSnapshot | null | undefined;
  /** Optional retained spec snapshot (`spec.json`) for verifying `materials_sha256` alongside exact trace. */
  readonly spec?: SpecSnapshot | null | undefined;
  /** Must remain false/undefined; `latest` fallback is forbidden by ADR #310 D3. */
  readonly traceUsedLatestFallback?: boolean;
  readonly archiveVerify: ArchiveVerifyOutput | null | undefined;
  readonly trustedReceipt: TrustedRunReceipt | null | undefined;
  /** Independent cryptographic signature check result when `expected.requireSigned` is true. */
  readonly signatureVerified?: boolean;
  /** Explicit flag when the signing key is missing or revoked under the consumer's key policy. */
  readonly keyRevokedOrMissing?: boolean;
  /** Optional pre-action re-read of expected target (D6 TOCTOU check). */
  readonly recheckedExpected?: ExpectedVerificationTarget;
  /** Optional pre-action re-read of archive zip bytes SHA-256 (D6 TOCTOU check). */
  readonly recheckedObservedZipSha256?: string;
  /** Set `false` when the consumer cannot guarantee an immutable/controlled artifact copy (ABA risk). */
  readonly stableImmutableCopyGuaranteed?: boolean;
}

export interface VerificationProvenanceSummary {
  readonly measured_by_engine: {
    readonly data_source_sha256: string | null;
    readonly recomputed_payload_sha256: string | null;
    readonly archive_verify_ok: boolean | null;
    readonly archive_sha256: string | null;
    readonly overall: string | null;
    readonly summary: VerifyReport["summary"] | null;
  };
  readonly declared_by_caller: {
    readonly unauthenticated: true;
    readonly producer: MeasurementProducer | null;
    readonly as_of: VerifyReport["as_of"] | null;
    readonly data_source_label: string | null;
  };
  readonly unverified: readonly string[];
}

export interface VerificationConsumptionDecision {
  readonly verdict: ConsumeVerdict;
  readonly canAdvance: boolean;
  readonly reasons: readonly string[];
  readonly report_overall: string | null;
  readonly bound: {
    readonly run_id: string | null;
    readonly material_id: string | null;
    readonly spec_id: string | null;
    readonly spec_version: number | null;
    readonly data_source_sha256: string | null;
    readonly payload_sha256: string | null;
    readonly archive_sha256: string | null;
    readonly zip_sha256: string | null;
  };
  readonly provenance: VerificationProvenanceSummary;
}

const DEFAULT_CONTRACT_VERSIONS: readonly string[] = ["1.0", "1.1", "1.2"];
const HEX64_RE = /^[0-9a-f]{64}$/i;
const PREFIXED_SHA256_RE = /^sha256:[0-9a-f]{64}$/i;

function normalizeBareHex(raw: string | undefined | null): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const bare = trimmed.toLowerCase().startsWith("sha256:") ? trimmed.slice(7) : trimmed;
  return HEX64_RE.test(bare) ? bare.toLowerCase() : null;
}

function isPrefixedSha256(raw: string | undefined | null): raw is string {
  return typeof raw === "string" && PREFIXED_SHA256_RE.test(raw.trim());
}

function expectedOverallFromSummary(s: VerifyReport["summary"]): "PASS" | "FAIL" | "NEEDS-MATERIAL" | "ERROR" {
  if (s.error > 0) return "ERROR";
  if (s.needs_material > 0) return "NEEDS-MATERIAL";
  if (s.fail > 0) return "FAIL";
  return "PASS";
}

function verifyReportFold(report: VerifyReport): string[] {
  const errs: string[] = [];
  const s = report.summary;
  if (
    !s ||
    !Number.isInteger(s.pass) || s.pass < 0 ||
    !Number.isInteger(s.fail) || s.fail < 0 ||
    !Number.isInteger(s.needs_material) || s.needs_material < 0 ||
    !Number.isInteger(s.error) || s.error < 0
  ) {
    errs.push("malformed-report-summary");
    return errs;
  }
  const folded = expectedOverallFromSummary(s);
  if (report.overall !== folded) {
    errs.push(`report-overall-summary-mismatch:overall=${String(report.overall)},folded=${folded}`);
  }
  if (Array.isArray(report.vu)) {
    let pass = 0;
    let fail = 0;
    let needs = 0;
    let error = 0;
    for (const u of report.vu) {
      if (!u || typeof u !== "object") {
        errs.push("malformed-vu-entry");
        continue;
      }
      // ADR #310 D3 step 8: `role === "source"` is excluded from assert summary counts.
      if (u.role === "source") continue;
      if (u.verdict === "PASS") pass += 1;
      else if (u.verdict === "FAIL") fail += 1;
      else if (u.verdict === "NEEDS-MATERIAL") needs += 1;
      else if (u.verdict === "ERROR") error += 1;
      else errs.push(`unknown-vu-verdict:${String((u as { verdict?: unknown }).verdict)}`);
    }
    if (pass !== s.pass || fail !== s.fail || needs !== s.needs_material || error !== s.error) {
      errs.push("report-vu-summary-count-mismatch");
    }
  }
  return errs;
}

/**
 * Evaluate whether a candidate verification report + exact trace + verified archive + trusted receipt
 * prove a `MATCHED_PASS` for the independent `expected` frozen target (ADR #310 Option A).
 */
export function evaluateVerificationConsumption(
  input: EvaluateVerificationConsumptionInput,
): VerificationConsumptionDecision {
  const { expected, report, trace, archiveVerify, trustedReceipt } = input;

  const invalidReasons: string[] = [];
  const notPassReasons: string[] = [];
  const mismatchReasons: string[] = [];
  const unknownReasons: string[] = [];
  const unverifiedNotes: string[] = [];

  if (input.reportRc !== undefined && input.reportRc !== 0) {
    invalidReasons.push(`report-command-failed:rc=${input.reportRc}`);
  }

  let recomputedPayloadSha: string | null = null;
  const hasReportShape =
    report != null &&
    typeof report === "object" &&
    typeof report.run_id === "string" &&
    report.run_id.trim() !== "" &&
    typeof report.overall === "string" &&
    report.verifier != null &&
    typeof report.verifier.spec_version === "number" &&
    report.summary != null;

  if (!hasReportShape) {
    invalidReasons.push("malformed-or-missing-report");
  } else {
    const r = report as VerifyReport;
    recomputedPayloadSha = payloadHash({ ...r, payload_sha256: undefined } as VerifyReport);
    if (!r.payload_sha256 || typeof r.payload_sha256 !== "string") {
      unknownReasons.push("missing-report-payload-sha256");
      unverifiedNotes.push("report-payload-sha256-absent");
    } else if (r.payload_sha256 !== recomputedPayloadSha) {
      invalidReasons.push("report-payload-sha256-tampered");
    }
    for (const foldErr of verifyReportFold(r)) {
      invalidReasons.push(foldErr);
    }
    if (!Array.isArray(r.vu)) {
      unknownReasons.push("missing-report-vu");
      unverifiedNotes.push("report-vu-absent");
    }
  }

  // ADR #310 D3 step 6: archive integrity MUST be checked before trusting any field from archiveVerify.
  let archiveVerifiedOk = false;
  if (archiveVerify) {
    const rcFailed = archiveVerify.rc !== undefined && archiveVerify.rc !== 0;
    const hasProblems = Array.isArray(archiveVerify.problems) && archiveVerify.problems.length > 0;
    if (rcFailed || archiveVerify.ok !== true || hasProblems) {
      invalidReasons.push(
        `archive-verify-failed:${hasProblems ? archiveVerify.problems.join(";") : `ok=${String(archiveVerify.ok)}`}`,
      );
    } else {
      archiveVerifiedOk = true;
      const allowedWarnings = new Set(expected.allowedWarnings ?? []);
      for (const w of archiveVerify.warnings ?? []) {
        if (!allowedWarnings.has(w)) {
          unknownReasons.push(`unapproved-archive-warning:${w}`);
          unverifiedNotes.push(`archive-warning-unapproved:${w}`);
        }
      }
    }
  } else {
    unknownReasons.push("missing-archive-verify");
    unverifiedNotes.push("archive-not-verified");
  }

  if (hasReportShape) {
    const r = report as VerifyReport;

    // A06: rc=0 FAIL / NEEDS-MATERIAL / ERROR must never disguise as PASS.
    if (r.overall !== "PASS") {
      notPassReasons.push(`report-overall-not-pass:${r.overall}`);
    }

    // D1 target-kind constraints
    if (expected.targetKind === "git-commit") {
      if (!expected.dataSourceSha256) {
        unknownReasons.push("git-commit-currency-unmapped");
        unverifiedNotes.push("git-commit-not-independently-mapped-to-verified-input");
      }
    }
    if (expected.targetKind === "file-surface" && expected.fileSurfaceCoverageComplete !== true) {
      unknownReasons.push("file-surface-coverage-incomplete");
      unverifiedNotes.push("file-surface-scan-coverage-unproven");
    }

    // D7/A11 contract and engine version matrix
    const allowedContracts = expected.allowedContractVersions ?? DEFAULT_CONTRACT_VERSIONS;
    if (!allowedContracts.includes(r.contract_version)) {
      unknownReasons.push(`unsupported-contract-version:${String(r.contract_version)}`);
      unverifiedNotes.push(`contract-version-not-in-allowlist:${String(r.contract_version)}`);
    }
    if (
      expected.allowedEngineVersions &&
      expected.allowedEngineVersions.length > 0 &&
      !expected.allowedEngineVersions.includes(r.verifier.engine_version)
    ) {
      unknownReasons.push(`unsupported-engine-version:${String(r.verifier.engine_version)}`);
      unverifiedNotes.push(`engine-version-not-in-allowlist:${String(r.verifier.engine_version)}`);
    }

    // D3 step 3 & A11: exact trace by --spec-version N (no fallback to latest)
    if (input.traceUsedLatestFallback === true) {
      unknownReasons.push("trace-latest-fallback-forbidden");
      unverifiedNotes.push("exact-spec-version-trace-not-used");
    } else if (!trace) {
      unknownReasons.push("missing-exact-trace");
      unverifiedNotes.push("exact-spec-version-trace-missing");
    } else {
      if (!trace.spec_id || trace.spec_id !== expected.specId) {
        mismatchReasons.push(`trace-spec-id-mismatch:expected=${expected.specId},actual=${String(trace.spec_id ?? "")}`);
      }
      if (trace.spec_version !== expected.specVersion) {
        mismatchReasons.push(
          `trace-spec-version-mismatch:expected=${expected.specVersion},actual=${String(trace.spec_version ?? "")}`,
        );
      }
      if (!trace.material_id) {
        unknownReasons.push("missing-trace-material-id");
      } else if (trace.material_id !== expected.materialId) {
        mismatchReasons.push(
          `trace-material-id-mismatch:expected=${expected.materialId},actual=${trace.material_id}`,
        );
      }
      if (input.spec) {
        if (input.spec.spec_id && input.spec.spec_id !== expected.specId) {
          mismatchReasons.push(`spec-id-mismatch:expected=${expected.specId},actual=${input.spec.spec_id}`);
        }
        if (input.spec.spec_version !== undefined && input.spec.spec_version !== expected.specVersion) {
          mismatchReasons.push(`spec-version-mismatch:expected=${expected.specVersion},actual=${input.spec.spec_version}`);
        }
      }
    }

    if (expected.targetKind === "material-only" || expected.materialsSha256 !== undefined) {
      const expMat = normalizeBareHex(expected.materialsSha256);
      const actMat = normalizeBareHex(input.spec?.materials_sha256 ?? trace?.materials_sha256);
      if (!expMat || !actMat) {
        unknownReasons.push("missing-materials-sha256");
      } else if (expMat !== actMat) {
        mismatchReasons.push("materials-sha256-mismatch");
      }
    }

    // D1 & A02/A10: report spec identity + frozen input byte SHA-256
    if (!r.spec_id) {
      unknownReasons.push("missing-report-spec-id");
    } else if (r.spec_id !== expected.specId) {
      mismatchReasons.push(`report-spec-id-mismatch:expected=${expected.specId},actual=${r.spec_id}`);
    }
    if (r.verifier.spec_version !== expected.specVersion) {
      mismatchReasons.push(
        `report-spec-version-mismatch:expected=${expected.specVersion},actual=${r.verifier.spec_version}`,
      );
    }

    if (expected.targetKind === "sqlite-snapshot" || expected.dataSourceSha256 !== undefined) {
      const expDs = normalizeBareHex(expected.dataSourceSha256);
      const actDs = normalizeBareHex(r.data_source?.sha256);
      if (!expDs) {
        unknownReasons.push("missing-expected-data-source-sha256");
      } else if (!actDs) {
        unknownReasons.push("missing-report-data-source-sha256");
      } else if (expDs !== actDs) {
        mismatchReasons.push("data-source-sha256-mismatch");
      }
    }

    // A12: signature & key policy (never silently relax when signed trust is required)
    if (expected.requireSigned) {
      if (input.keyRevokedOrMissing) {
        unknownReasons.push("signing-key-missing-or-revoked");
        unverifiedNotes.push("signing-key-unavailable");
      } else if (!r.verifier.signature || !r.verifier.public_key_fingerprint || input.signatureVerified !== true) {
        unknownReasons.push("report-signature-unverified");
        unverifiedNotes.push("report-signature-not-verified");
      }
    }

    // D2 / D3 / D4 / A03 / A04 / A05 / A08: trusted original receipt + canonical payload + archive pairing
    if (!trustedReceipt) {
      unknownReasons.push("missing-trusted-receipt");
      unverifiedNotes.push("trusted-origin-receipt-absent");
    } else {
      if (!trustedReceipt.run_id || trustedReceipt.run_id.trim() === "") {
        unknownReasons.push("missing-receipt-run-id");
      } else if (trustedReceipt.run_id !== r.run_id) {
        mismatchReasons.push(`receipt-run-id-mismatch:receipt=${trustedReceipt.run_id},report=${r.run_id}`);
      }

      if (trustedReceipt.spec_id && trustedReceipt.spec_id !== expected.specId) {
        mismatchReasons.push(`receipt-spec-id-mismatch:expected=${expected.specId},receipt=${trustedReceipt.spec_id}`);
      }
      if (trustedReceipt.spec_version !== undefined && trustedReceipt.spec_version !== expected.specVersion) {
        mismatchReasons.push(
          `receipt-spec-version-mismatch:expected=${expected.specVersion},receipt=${trustedReceipt.spec_version}`,
        );
      }

      // D2 / A05: external report must match the trusted original canonical payload capture.
      if (!trustedReceipt.report_payload_sha256 || trustedReceipt.report_payload_sha256.trim() === "") {
        unknownReasons.push("missing-trusted-report-payload-capture");
        unverifiedNotes.push("original-report-payload-capture-missing");
      } else if (!isPrefixedSha256(trustedReceipt.report_payload_sha256)) {
        invalidReasons.push("invalid-receipt-payload-sha256-format");
      } else if (recomputedPayloadSha && trustedReceipt.report_payload_sha256.toLowerCase() !== recomputedPayloadSha.toLowerCase()) {
        mismatchReasons.push("report-payload-capture-mismatch");
      }

      // D4 / A04 / A08: archive_sha256 is canonical manifest hash (`sha256:`-prefixed), never mixed with zip_sha256.
      if (!trustedReceipt.archive_sha256 || trustedReceipt.archive_sha256.trim() === "") {
        unknownReasons.push("missing-receipt-archive-sha256");
      } else if (!isPrefixedSha256(trustedReceipt.archive_sha256)) {
        invalidReasons.push("invalid-receipt-archive-sha256-format");
      } else if (archiveVerifiedOk) {
        const verifiedSha = archiveVerify?.archive_sha256 ?? null;
        if (!verifiedSha || !isPrefixedSha256(verifiedSha)) {
          unknownReasons.push("missing-verified-archive-sha256");
        } else if (verifiedSha.toLowerCase() !== trustedReceipt.archive_sha256.toLowerCase()) {
          mismatchReasons.push("archive-sha256-mismatch");
        }
      }

      // Optional zip_sha256 check (D4 / A08: never conflate zip_sha256 with archive_sha256)
      if (trustedReceipt.zip_sha256 !== undefined) {
        const expZip = normalizeBareHex(trustedReceipt.zip_sha256);
        const manifestHex = normalizeBareHex(trustedReceipt.archive_sha256);
        if (!expZip) {
          invalidReasons.push("invalid-receipt-zip-sha256-format");
        } else if (manifestHex && expZip === manifestHex) {
          invalidReasons.push("mixed-zip-and-manifest-digest");
        } else {
          const obsZip = normalizeBareHex(trustedReceipt.observed_zip_sha256);
          if (!obsZip) {
            unknownReasons.push("missing-observed-zip-sha256");
          } else if (obsZip !== expZip) {
            mismatchReasons.push("zip-sha256-mismatch");
          }
        }
      }
    }

    // D6 / A13: pre-action TOCTOU & ABA stability checks
    if (input.stableImmutableCopyGuaranteed === false) {
      unknownReasons.push("unstable-copy-aba-not-ruled-out");
      unverifiedNotes.push("immutable-copy-not-guaranteed");
    }
    if (input.recheckedExpected) {
      const re = input.recheckedExpected;
      const dsChanged =
        normalizeBareHex(re.dataSourceSha256) !== normalizeBareHex(expected.dataSourceSha256);
      if (
        re.materialId !== expected.materialId ||
        re.specId !== expected.specId ||
        re.specVersion !== expected.specVersion ||
        dsChanged
      ) {
        mismatchReasons.push("toctou-expected-target-changed");
      }
    }
    if (input.recheckedObservedZipSha256 !== undefined) {
      const beforeZip = normalizeBareHex(trustedReceipt?.observed_zip_sha256);
      const afterZip = normalizeBareHex(input.recheckedObservedZipSha256);
      if (!beforeZip || !afterZip) {
        unknownReasons.push("toctou-zip-recheck-incomplete");
      } else if (beforeZip !== afterZip) {
        mismatchReasons.push("toctou-archive-bytes-changed");
      }
    }
  }

  // Always explicitly document that live DB/Git currency and caller-declared provenance are unauthenticated.
  if (expected.targetKind !== "sqlite-snapshot") {
    unverifiedNotes.push("frozen-object-scope-only");
  }

  let verdict: ConsumeVerdict;
  let reasons: string[];
  if (invalidReasons.length > 0) {
    verdict = "INVALID";
    reasons = [...invalidReasons, ...notPassReasons, ...mismatchReasons, ...unknownReasons];
  } else if (notPassReasons.length > 0) {
    verdict = "NOT_PASS";
    reasons = [...notPassReasons, ...mismatchReasons, ...unknownReasons];
  } else if (mismatchReasons.length > 0) {
    verdict = "MISMATCH";
    reasons = [...mismatchReasons, ...unknownReasons];
  } else if (unknownReasons.length > 0) {
    verdict = "UNKNOWN";
    reasons = [...unknownReasons];
  } else {
    verdict = "MATCHED_PASS";
    reasons = [];
  }

  const r = hasReportShape ? (report as VerifyReport) : null;
  return {
    verdict,
    canAdvance: verdict === "MATCHED_PASS",
    reasons,
    report_overall: r?.overall ?? null,
    bound: {
      run_id: r?.run_id ?? null,
      material_id: trace?.material_id ?? null,
      spec_id: r?.spec_id ?? null,
      spec_version: r?.verifier.spec_version ?? null,
      data_source_sha256: r?.data_source?.sha256 ?? null,
      payload_sha256: recomputedPayloadSha,
      archive_sha256: archiveVerifiedOk ? (archiveVerify?.archive_sha256 ?? null) : null,
      zip_sha256: trustedReceipt?.observed_zip_sha256 ?? null,
    },
    provenance: {
      measured_by_engine: {
        data_source_sha256: r?.data_source?.sha256 ?? null,
        recomputed_payload_sha256: recomputedPayloadSha,
        archive_verify_ok: archiveVerify ? archiveVerify.ok : null,
        archive_sha256: archiveVerifiedOk ? (archiveVerify?.archive_sha256 ?? null) : null,
        overall: r?.overall ?? null,
        summary: r?.summary ?? null,
      },
      declared_by_caller: {
        unauthenticated: true,
        producer: r?.data_source?.producer ?? null,
        as_of: r?.as_of ?? null,
        data_source_label: r?.data_source?.source ?? null,
      },
      unverified: unverifiedNotes,
    },
  };
}
