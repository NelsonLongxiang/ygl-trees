/**
 * #205 S2 shared pure report validation seam (zero filesystem side effects).
 *
 * Extracted from `verify report import` so both `verify report import` and S2 leased hand-back
 * can verify report shape, payload_sha256, safe artifact IDs, build registration versions,
 * workspace sealed-binary identity, and ed25519 signature WITHOUT restoring specs or writing
 * files into `reports/` before lease authorization is confirmed.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { VerifyReport } from "../../../verify/core/src/contract";
import { payloadHash } from "../../../verify/core/src/engine";
import type { SigningKeyTable } from "../../../verify/core/src/signature";
import { binaryKey, readSealedBinary, verifySealSignature } from "./sealed-binary";

export interface ReportValidationContext {
  registrationsDir: string;
  binariesDir: string;
  resolveKeyTable: () => SigningKeyTable | null;
}

export interface ReportValidationResult {
  ok: boolean;
  problems: string[];
  payload_sha256: string;
  binary_sha256: string;
  signed: boolean;
  key_id: string | null;
}

function readJsonFile<T>(file: string): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

export function validateReportArtifact(report: VerifyReport, ctx: ReportValidationContext): ReportValidationResult {
  const problems: string[] = [];
  if (!report || typeof report !== "object" || !report.verifier || !report.summary) {
    problems.push("malformed report: missing verifier/summary — not a ygl-trees verify report");
  }
  const declared = report?.payload_sha256 ?? "";
  const actual = problems.length ? "" : payloadHash({ ...report, payload_sha256: undefined } as VerifyReport);
  if (!declared) problems.push("payload tampered: report carries no payload_sha256");
  else if (declared !== actual) problems.push("payload tampered: payload_sha256 does not match the file contents");
  if (problems.length) {
    return { ok: false, problems, payload_sha256: actual, binary_sha256: "", signed: false, key_id: null };
  }

  for (const [name, value] of [["run_id", report.run_id], ["spec_id", report.spec_id]] as const) {
    if (value != null && (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(value))) {
      problems.push(`malformed report: ${name} must be a safe artifact id (1–128 ASCII letters, digits, _ or -)`);
    }
  }
  const bin = report.verifier.binary_sha256 ?? "";
  if (bin !== "" && (typeof bin !== "string" || !/^(?:sha256:)?[0-9a-fA-F]{64}$/.test(bin))) {
    problems.push("malformed report: verifier.binary_sha256 must be a SHA-256 digest");
  }
  if (problems.length) {
    return { ok: false, problems, payload_sha256: actual, binary_sha256: String(bin), signed: false, key_id: null };
  }

  let signed = false;
  let keyId: string | null = null;
  if (bin) {
    const regFile = join(ctx.registrationsDir, `${binaryKey(bin)}.json`);
    if (!existsSync(regFile)) problems.push(`unknown verifier: binary ${String(bin).slice(0, 16)}… has no build registration`);
    else {
      const reg = readJsonFile<{ spec_version?: number; engine_version?: string; corpus_version?: string; signature?: any }>(regFile);
      if (reg.spec_version !== undefined && report.verifier.spec_version !== undefined && reg.spec_version !== report.verifier.spec_version) {
        problems.push(`version mismatch: report spec_version ${report.verifier.spec_version} ≠ registered ${reg.spec_version}`);
      }
      if (reg.engine_version !== undefined && reg.engine_version !== report.verifier.engine_version) {
        problems.push(`version mismatch: report engine_version ${report.verifier.engine_version} ≠ registered ${reg.engine_version}`);
      }
      if (reg.corpus_version !== undefined && reg.corpus_version !== report.verifier.corpus_version) {
        problems.push(`version mismatch: report corpus_version ${report.verifier.corpus_version} ≠ registered ${reg.corpus_version}`);
      }
      const recorded = reg.signature;
      if (recorded?.signed && !recorded?.verified) {
        problems.push(`binary signature was never verified: ${String(recorded.key_id ?? "").slice(0, 16)}…`);
      }
      const workspaceBin = join(ctx.binariesDir, `${binaryKey(bin)}.bin`);
      if (existsSync(workspaceBin)) {
        try {
          const probe = readSealedBinary(readFileSync(workspaceBin));
          if (probe.binary_sha256 !== bin) {
            problems.push(`binary identity mismatch: workspace copy is ${probe.binary_sha256.slice(0, 16)}… but the report names ${String(bin).slice(0, 16)}…`);
          }
        } catch (e: any) {
          problems.push(`cannot read workspace binary: ${e?.message || e}`);
        }
      }
      if (recorded?.signed) {
        signed = true;
        const table = ctx.resolveKeyTable();
        const binPath = join(ctx.binariesDir, `${binaryKey(bin)}.bin`);
        if (!existsSync(binPath)) problems.push("binary not found in the workspace: the signed build cannot be re-verified (re-register it)");
        else {
          try {
            const sealed = readSealedBinary(readFileSync(binPath));
            const verdict = verifySealSignature(sealed, table);
            if (!verdict.ok) problems.push(`binary signature does not verify: ${verdict.problems.join("; ")}`);
            keyId = sealed.footer.key_id ?? null;
            if (report.verifier.public_key_fingerprint && sealed.footer.key_id && report.verifier.public_key_fingerprint !== sealed.footer.key_id) {
              problems.push("key mismatch: report public_key_fingerprint ≠ sealed binary key_id");
            }
          } catch (e: any) {
            problems.push(`cannot re-verify signed binary: ${e?.message || e}`);
          }
        }
      }
    }
  }

  return { ok: problems.length === 0, problems, payload_sha256: actual, binary_sha256: String(bin), signed, key_id: keyId };
}
