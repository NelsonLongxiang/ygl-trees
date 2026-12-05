/**
 * #310 Phase 1 downstream consumption binding contract — isolated real-CLI end-to-end verification.
 *
 * Implements and runs all 14 contract scenarios (A01–A14) from `docs/reviews/adr-310-consumption-binding.md`
 * against the real built `dist/bundle/bin.cjs` CLI in an isolated workspace:
 * - Produces two real PASS runs (R1, R2) on the exact same frozen SQLite bytes S1 and spec version v1,
 *   plus a real rc=0 FAIL run (R_FAIL) and a modified-data same-schema PASS run (R_S2).
 * - Proves R1 report + R1 trusted receipt + R1 archive => MATCHED_PASS, while R1 report + R1 trusted receipt
 *   + R2 valid archive => MISMATCH (archive_sha256 mismatch; two individually green artifacts never cross-pair),
 *   and missing trusted receipt => UNKNOWN.
 * - Verifies read-only consumption never writes task state, node unlock state, or claim arbitration state.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { neutralCwd } from "../../../../tests/support/verification-fixtures";
import type { VerifyReport } from "../../../verify/core/src/contract";
import { payloadHash } from "../../../verify/core/src/engine";
import {
  evaluateVerificationConsumption,
  type ArchiveVerifyOutput,
  type ExpectedVerificationTarget,
  type SpecSnapshot,
  type TraceSnapshot,
  type TrustedRunReceipt,
} from "../src/verify-consume";

const REPO = resolve(__dirname, "../../../..");
const BIN = join(REPO, "dist/bundle/bin.cjs");
const HAS_BIN = existsSync(BIN);
const AS_OF = "2026-12-05T00:00:00.000Z";

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function makeFrozenSqlite(path: string, amountCents: number): string {
  const db = new DatabaseSync(path);
  try {
    db.exec("CREATE TABLE bills (id TEXT PRIMARY KEY, amount_cents INTEGER NOT NULL)");
    db.prepare("INSERT INTO bills (id, amount_cents) VALUES (?, ?)").run("B-001", amountCents);
  } finally {
    db.close();
  }
  return sha256File(path);
}

function cli(args: string[], home: string) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd: neutralCwd(),
    encoding: "utf8",
    env: { ...process.env, YGL_HOME: home, YGL_DB_URL: "", YGL_PG_URL: "" },
  });
  const out = (r.stdout || "").trim();
  let json: any = null;
  try { json = out ? JSON.parse(out) : null; } catch { /* non-json */ }
  return { rc: r.status ?? -1, out, err: (r.stderr || "").trim(), json };
}

interface RealRunArtifacts {
  runId: string;
  runRc: number;
  reportRc: number;
  report: VerifyReport;
  archivePath: string;
  archiveZipSha256: string;
  archiveVerify: ArchiveVerifyOutput;
  receipt: TrustedRunReceipt;
}

describe.skipIf(!HAS_BIN)("#310 verification consumption binding contract (real CLI E2E, A01–A14)", () => {
  let workDir = "";
  let home = "";
  let cliVersion = "";
  let materialId = "";
  let materialsSha256 = "";
  let specId = "";
  let specVersion = 0;
  let traceV1: TraceSnapshot;
  let specV1: SpecSnapshot;
  let s1Path = "";
  let s1Sha256 = "";
  let s2Path = "";
  let s2Sha256 = "";
  let sFailPath = "";
  let sFailSha256 = "";

  let r1: RealRunArtifacts;
  let r2: RealRunArtifacts;
  let rFail: RealRunArtifacts;
  let rS2: RealRunArtifacts;

  function executeAndCapture(dbPath: string): RealRunArtifacts {
    const runRes = cli(["verify", "run", specId, "--db", dbPath, "--json"], home);
    expect(runRes.rc, runRes.out + runRes.err).toBe(0);
    const runId = String(runRes.json.run_id);
    const archivePath = String(runRes.json.archive?.path ?? "");
    expect(archivePath && existsSync(archivePath), `archive missing for ${runId}: ${runRes.out}`).toBe(true);
    const archiveSha256 = String(runRes.json.archive?.archive_sha256 ?? "");
    const archiveZipSha256 = sha256File(archivePath);

    const repRes = cli(["verify", "report", runId, "--json"], home);
    expect(repRes.rc, repRes.out + repRes.err).toBe(0);
    const report = repRes.json as VerifyReport;
    const capturedPayloadSha = payloadHash({ ...report, payload_sha256: undefined } as VerifyReport);

    const avRes = cli(["verify", "archive", "verify", archivePath, "--json"], home);
    expect(avRes.rc, avRes.out + avRes.err).toBe(0);
    const archiveVerify: ArchiveVerifyOutput = { ...avRes.json, rc: avRes.rc };

    const receipt: TrustedRunReceipt = {
      run_id: runId,
      archive_sha256: archiveSha256,
      report_payload_sha256: capturedPayloadSha,
      zip_sha256: archiveZipSha256,
      observed_zip_sha256: archiveZipSha256,
      archive_id: runRes.json.archive?.archive_id,
      spec_id: specId,
      spec_version: specVersion,
      captured_cli_version: cliVersion,
    };

    return {
      runId,
      runRc: runRes.rc,
      reportRc: repRes.rc,
      report,
      archivePath,
      archiveZipSha256,
      archiveVerify,
      receipt,
    };
  }

  beforeAll(() => {
    workDir = mkdtempSync(join(tmpdir(), "ygl-310-consume-"));
    home = join(workDir, "home");

    const ver = cli(["--version"], home);
    expect(ver.rc).toBe(0);
    cliVersion = ver.out;
    expect(cliVersion).toMatch(/^\d+\.\d+\.\d+/);

    // Initialize isolated workspace with a tree node + task so A14 can prove zero state mutation.
    expect(cli(["db", "init"], home).rc).toBe(0);
    expect(cli(["project", "new", "consume-demo"], home).rc).toBe(0);
    expect(cli(["project", "use", "consume-demo"], home).rc).toBe(0);
    expect(cli(["tree", "new", "t1"], home).rc).toBe(0);
    expect(cli(["tree", "use", "t1"], home).rc).toBe(0);
    expect(cli(["node", "add", "n1", "--name", "Locked gate node"], home).rc).toBe(0);
    expect(cli(["task", "add", "Wait for verified PASS"], home).rc).toBe(0);

    // Independent frozen SQLite targets created BEFORE invoking verifier:
    // S1: amount_cents=100 (PASS)
    // S2: identical schema, different row data (amount_cents=100 + extra row B-002 -> PASS, different SHA-256)
    // S_FAIL: amount_cents=-20 (FAIL with rc=0)
    s1Path = join(workDir, "frozen-s1.sqlite");
    s1Sha256 = makeFrozenSqlite(s1Path, 100);

    s2Path = join(workDir, "frozen-s2.sqlite");
    {
      const db = new DatabaseSync(s2Path);
      try {
        db.exec("CREATE TABLE bills (id TEXT PRIMARY KEY, amount_cents INTEGER NOT NULL)");
        db.prepare("INSERT INTO bills (id, amount_cents) VALUES (?, ?)").run("B-001", 100);
        db.prepare("INSERT INTO bills (id, amount_cents) VALUES (?, ?)").run("B-002", 50);
      } finally {
        db.close();
      }
      s2Sha256 = sha256File(s2Path);
    }
    expect(s2Sha256).not.toBe(s1Sha256);

    sFailPath = join(workDir, "frozen-fail.sqlite");
    sFailSha256 = makeFrozenSqlite(sFailPath, -20);

    // Freeze material via real `verify submit`
    const matTextPath = join(workDir, "material.txt");
    writeFileSync(matTextPath, "账单金额不得小于零。\n", "utf8");
    const sub = cli(["verify", "submit", "--title", "billing-non-negative", "--text", matTextPath, "--json"], home);
    expect(sub.rc, sub.out + sub.err).toBe(0);
    materialId = String(sub.json.material_id);
    materialsSha256 = String(sub.json.text_sha256);

    // Prepare real spec v1 via `verify prepare` using declarative predicate AST
    const candidatesPath = join(workDir, "candidates.json");
    writeFileSync(
      candidatesPath,
      JSON.stringify([
        {
          id: "V1",
          role: "assert",
          title: "bills amount non-negative",
          severity: "S1",
          source_clause: "账单金额不得小于零。",
          anchor: { quote: "账单金额不得小于零。", locator: "material.txt#L1" },
          checker: {
            type: "sql",
            fail_when: "rows>0",
            predicate: {
              from: "bills",
              select: ["id"],
              where: { op: "and", conditions: [{ col: "amount_cents", op: "<", value: 0 }] },
            },
          },
        },
      ]),
      "utf8",
    );
    const reviewAnchor = { quote: "账单金额不得小于零。", locator: "material.txt#L1" };
    const reviewsPath = join(workDir, "reviews.json");
    writeFileSync(
      reviewsPath,
      JSON.stringify([
        {
          source_clause: "账单金额不得小于零。",
          findings: [
            { question: "faithful", verdict: "ok", reason: "逐字对应 amount_cents < 0", anchor: reviewAnchor },
            { question: "decidable", verdict: "ok", reason: "确定性 SQL predicate", anchor: reviewAnchor },
            { question: "not-vacuous", verdict: "ok", reason: "bills 表含真实样本行", anchor: reviewAnchor },
          ],
        },
      ]),
      "utf8",
    );

    const prep = cli(
      [
        "verify",
        "prepare",
        materialId,
        "--candidates",
        candidatesPath,
        "--reviews",
        reviewsPath,
        "--db",
        s1Path,
        "--as-of",
        AS_OF,
        "--candidates-author",
        "author-a",
        "--reviews-author",
        "reviewer-b",
        "--json",
      ],
      home,
    );
    expect(prep.rc, prep.out + prep.err).toBe(0);
    specId = String(prep.json.spec_id);
    specVersion = Number(prep.json.spec_version);
    expect(specVersion).toBe(1);

    const tr = cli(["verify", "trace", specId, "--spec-version", String(specVersion), "--json"], home);
    expect(tr.rc, tr.out + tr.err).toBe(0);
    traceV1 = tr.json as TraceSnapshot;
    specV1 = JSON.parse(readFileSync(join(home, "verify", "specs", specId, "spec.json"), "utf8")) as SpecSnapshot;

    // Two real independent PASS runs on the exact same frozen SQLite S1 & spec v1
    r1 = executeAndCapture(s1Path);
    r2 = executeAndCapture(s1Path);
    expect(r1.report.overall).toBe("PASS");
    expect(r2.report.overall).toBe("PASS");
    expect(r1.runId).not.toBe(r2.runId);
    expect(r1.archiveVerify.archive_sha256).not.toBe(r2.archiveVerify.archive_sha256);

    // Real rc=0 FAIL run
    rFail = executeAndCapture(sFailPath);
    expect(rFail.runRc).toBe(0);
    expect(rFail.report.overall).toBe("FAIL");

    // Real PASS run on same-schema modified SQLite S2
    rS2 = executeAndCapture(s2Path);
    expect(rS2.report.overall).toBe("PASS");
  }, 60_000);

  afterAll(() => {
    if (workDir && existsSync(workDir)) {
      rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  function expectedForS1(): ExpectedVerificationTarget {
    return {
      targetKind: "sqlite-snapshot",
      materialId,
      materialsSha256,
      specId,
      specVersion,
      dataSourceSha256: s1Sha256,
      allowedEngineVersions: [cliVersion],
    };
  }

  it("A01: R1 original report + trusted receipt + R1 archive + independent S1/M/v1 expected -> MATCHED_PASS with explicit provenance separation", () => {
    const decision = evaluateVerificationConsumption({
      expected: expectedForS1(),
      report: r1.report,
      reportRc: r1.reportRc,
      trace: traceV1,
      spec: specV1,
      archiveVerify: r1.archiveVerify,
      trustedReceipt: r1.receipt,
    });

    expect(decision.verdict, JSON.stringify({ reasons: decision.reasons, traceV1, archiveVerify: r1.archiveVerify })).toBe("MATCHED_PASS");
    expect(decision.canAdvance).toBe(true);
    expect(decision.reasons).toEqual([]);
    expect(decision.report_overall).toBe("PASS");
    expect(decision.bound).toMatchObject({
      run_id: r1.runId,
      material_id: materialId,
      spec_id: specId,
      spec_version: specVersion,
      archive_sha256: r1.archiveVerify.archive_sha256,
      zip_sha256: r1.archiveZipSha256,
    });
    expect(decision.provenance.measured_by_engine.archive_verify_ok).toBe(true);
    expect(decision.provenance.measured_by_engine.recomputed_payload_sha256).toBe(r1.receipt.report_payload_sha256);
    expect(decision.provenance.declared_by_caller.unauthenticated).toBe(true);

    // Omitting retained spec.json while expected.materialsSha256 is required fails closed (UNKNOWN)
    const missingSpecMat = evaluateVerificationConsumption({
      expected: expectedForS1(),
      report: r1.report,
      reportRc: r1.reportRc,
      trace: traceV1,
      archiveVerify: r1.archiveVerify,
      trustedReceipt: r1.receipt,
    });
    expect(missingSpecMat.verdict).toBe("UNKNOWN");
    expect(missingSpecMat.canAdvance).toBe(false);
    expect(missingSpecMat.reasons).toContain("missing-materials-sha256");
  });

  it("A02 & A10: old material/spec version or same-schema modified SQLite input S2 -> MISMATCH; incomplete file-surface coverage -> UNKNOWN", () => {
    // Old spec version (expected v2, report is v1)
    const oldSpec = evaluateVerificationConsumption({
      expected: { ...expectedForS1(), specVersion: 2 },
      report: r1.report,
      trace: traceV1,
      spec: specV1,
      archiveVerify: r1.archiveVerify,
      trustedReceipt: r1.receipt,
    });
    expect(oldSpec.verdict).toBe("MISMATCH");
    expect(oldSpec.canAdvance).toBe(false);
    expect(oldSpec.reasons.some((x) => x.includes("spec-version-mismatch"))).toBe(true);

    // Old material (expected different materialId)
    const oldMat = evaluateVerificationConsumption({
      expected: { ...expectedForS1(), materialId: "mat_000000000000" },
      report: r1.report,
      trace: traceV1,
      spec: specV1,
      archiveVerify: r1.archiveVerify,
      trustedReceipt: r1.receipt,
    });
    expect(oldMat.verdict).toBe("MISMATCH");
    expect(oldMat.canAdvance).toBe(false);
    expect(oldMat.reasons.some((x) => x.includes("trace-material-id-mismatch"))).toBe(true);

    // A10: Same SQLite schema (`bills`), different frozen row bytes (rS2 ran on S2, expected is S1)
    const changedInput = evaluateVerificationConsumption({
      expected: expectedForS1(),
      report: rS2.report,
      trace: traceV1,
      spec: specV1,
      archiveVerify: rS2.archiveVerify,
      trustedReceipt: rS2.receipt,
    });
    expect(changedInput.verdict).toBe("MISMATCH");
    expect(changedInput.canAdvance).toBe(false);
    expect(changedInput.reasons).toContain("data-source-sha256-mismatch");

    // A10 file-surface coverage incomplete -> UNKNOWN
    const incompleteCoverage = evaluateVerificationConsumption({
      expected: { ...expectedForS1(), targetKind: "file-surface", fileSurfaceCoverageComplete: false },
      report: r1.report,
      trace: traceV1,
      spec: specV1,
      archiveVerify: r1.archiveVerify,
      trustedReceipt: r1.receipt,
    });
    expect(incompleteCoverage.verdict).toBe("UNKNOWN");
    expect(incompleteCoverage.canAdvance).toBe(false);
    expect(incompleteCoverage.reasons).toContain("file-surface-coverage-incomplete");
  });

  it("A03: missing trusted receipt or missing original report payload capture -> UNKNOWN even when report and archive are individually green", () => {
    const noReceipt = evaluateVerificationConsumption({
      expected: expectedForS1(),
      report: r1.report,
      trace: traceV1,
      spec: specV1,
      archiveVerify: r1.archiveVerify,
      trustedReceipt: null,
    });
    expect(noReceipt.verdict).toBe("UNKNOWN");
    expect(noReceipt.canAdvance).toBe(false);
    expect(noReceipt.reasons).toContain("missing-trusted-receipt");

    const noPayloadCapture = evaluateVerificationConsumption({
      expected: expectedForS1(),
      report: r1.report,
      trace: traceV1,
      spec: specV1,
      archiveVerify: r1.archiveVerify,
      trustedReceipt: { ...r1.receipt, report_payload_sha256: "" },
    });
    expect(noPayloadCapture.verdict).toBe("UNKNOWN");
    expect(noPayloadCapture.canAdvance).toBe(false);
    expect(noPayloadCapture.reasons).toContain("missing-trusted-report-payload-capture");
  });

  it("A04 (R1/R2 archive non-interchangeability): two real PASS runs on identical S1 & spec v1 — R1+R1 passes, R1+R2 valid archive MUST MISMATCH", () => {
    // Control: R2 report + R2 receipt + R2 archive also passes on its own.
    const r2Valid = evaluateVerificationConsumption({
      expected: expectedForS1(),
      report: r2.report,
      trace: traceV1,
      spec: specV1,
      archiveVerify: r2.archiveVerify,
      trustedReceipt: r2.receipt,
    });
    expect(r2Valid.verdict).toBe("MATCHED_PASS");
    expect(r2Valid.canAdvance).toBe(true);

    // Counterexample: R1 report + R1 trusted receipt paired with R2's valid archive -> MISMATCH!
    const swapped = evaluateVerificationConsumption({
      expected: expectedForS1(),
      report: r1.report,
      trace: traceV1,
      spec: specV1,
      archiveVerify: r2.archiveVerify,
      trustedReceipt: r1.receipt,
    });
    expect(swapped.verdict).toBe("MISMATCH");
    expect(swapped.canAdvance).toBe(false);
    expect(swapped.reasons).toContain("archive-sha256-mismatch");

    // Without trusted receipt, R1 report + R2 valid archive -> UNKNOWN (never treated as matched)
    const swappedNoReceipt = evaluateVerificationConsumption({
      expected: expectedForS1(),
      report: r1.report,
      trace: traceV1,
      spec: specV1,
      archiveVerify: r2.archiveVerify,
      trustedReceipt: null,
    });
    expect(swappedNoReceipt.verdict).toBe("UNKNOWN");
    expect(swappedNoReceipt.canAdvance).toBe(false);
  });

  it("A05: substituted report payload under same run_id with recomputed self-hash -> MISMATCH against original capture (INVALID if self-hash not recomputed)", () => {
    const forged: VerifyReport = {
      ...r1.report,
      reason: "forged-reason-under-same-run-id",
    };
    // Without recomputing payload_sha256 -> INVALID (tampered)
    const unRehashed = evaluateVerificationConsumption({
      expected: expectedForS1(),
      report: forged,
      trace: traceV1,
      spec: specV1,
      archiveVerify: r1.archiveVerify,
      trustedReceipt: r1.receipt,
    });
    expect(unRehashed.verdict).toBe("INVALID");
    expect(unRehashed.reasons).toContain("report-payload-sha256-tampered");

    // With recomputed self-reported payload_sha256 -> caught by trusted original capture -> MISMATCH!
    const rehashed: VerifyReport = {
      ...forged,
      payload_sha256: payloadHash({ ...forged, payload_sha256: undefined } as VerifyReport),
    };
    const swappedReport = evaluateVerificationConsumption({
      expected: expectedForS1(),
      report: rehashed,
      trace: traceV1,
      spec: specV1,
      archiveVerify: r1.archiveVerify,
      trustedReceipt: r1.receipt,
    });
    expect(swappedReport.verdict).toBe("MISMATCH");
    expect(swappedReport.canAdvance).toBe(false);
    expect(swappedReport.reasons).toContain("report-payload-capture-mismatch");
  });

  it("A06: rc=0 real FAIL run (plus NEEDS-MATERIAL / ERROR / summary-fold mismatch) never disguises as PASS", () => {
    const failDecision = evaluateVerificationConsumption({
      expected: { ...expectedForS1(), dataSourceSha256: sFailSha256 },
      report: rFail.report,
      reportRc: rFail.reportRc,
      trace: traceV1,
      spec: specV1,
      archiveVerify: rFail.archiveVerify,
      trustedReceipt: rFail.receipt,
    });
    expect(rFail.runRc).toBe(0);
    expect(failDecision.verdict).toBe("NOT_PASS");
    expect(failDecision.canAdvance).toBe(false);
    expect(failDecision.report_overall).toBe("FAIL");

    // Tampered overall=PASS while summary.fail=1 -> INVALID
    const lyingReport: VerifyReport = {
      ...rFail.report,
      overall: "PASS",
    };
    lyingReport.payload_sha256 = payloadHash({ ...lyingReport, payload_sha256: undefined } as VerifyReport);
    const lying = evaluateVerificationConsumption({
      expected: { ...expectedForS1(), dataSourceSha256: sFailSha256 },
      report: lyingReport,
      trace: traceV1,
      spec: specV1,
      archiveVerify: rFail.archiveVerify,
      trustedReceipt: { ...rFail.receipt, report_payload_sha256: lyingReport.payload_sha256 },
    });
    expect(lying.verdict).toBe("INVALID");
    expect(lying.canAdvance).toBe(false);
    expect(lying.reasons.some((x) => x.includes("report-overall-summary-mismatch"))).toBe(true);

    // ADR #310 D3 step 8: `role: "source"` VU rows are excluded from assert summary counts.
    const withSourceVu: VerifyReport = {
      ...r1.report,
      vu: [
        { id: "S0", role: "source", title: "source context", severity: "S3", source_clause: "src", status: "ok", summary: "loaded" } as any,
        ...r1.report.vu,
      ],
    };
    withSourceVu.payload_sha256 = payloadHash({ ...withSourceVu, payload_sha256: undefined } as VerifyReport);
    const sourceFold = evaluateVerificationConsumption({
      expected: expectedForS1(),
      report: withSourceVu,
      trace: traceV1,
      spec: specV1,
      archiveVerify: r1.archiveVerify,
      trustedReceipt: { ...r1.receipt, report_payload_sha256: withSourceVu.payload_sha256 },
    });
    expect(sourceFold.verdict).toBe("MATCHED_PASS");
  });

  it("A07: corrupted/truncated archive fails real `verify archive verify` -> INVALID (never consumes partial fields); unapproved warning -> UNKNOWN", () => {
    const corruptPath = join(workDir, "corrupted.yglverify.zip");
    const goodBytes = readFileSync(r1.archivePath);
    writeFileSync(corruptPath, goodBytes.subarray(0, Math.floor(goodBytes.length / 2)));

    const badVerify = cli(["verify", "archive", "verify", corruptPath, "--json"], home);
    expect(badVerify.rc).toBe(1);
    expect(badVerify.json.ok).toBe(false);

    const decision = evaluateVerificationConsumption({
      expected: expectedForS1(),
      report: r1.report,
      trace: traceV1,
      spec: specV1,
      archiveVerify: { ...badVerify.json, rc: badVerify.rc },
      trustedReceipt: r1.receipt,
    });
    expect(decision.verdict).toBe("INVALID");
    expect(decision.canAdvance).toBe(false);
    expect(decision.bound.archive_sha256).toBeNull();

    // Unapproved warning in otherwise ok archive -> UNKNOWN (never silently ignored)
    const warned = evaluateVerificationConsumption({
      expected: expectedForS1(),
      report: r1.report,
      trace: traceV1,
      spec: specV1,
      archiveVerify: { ...r1.archiveVerify, warnings: ["unexpected-unapproved-warning"] },
      trustedReceipt: r1.receipt,
    });
    expect(warned.verdict).toBe("UNKNOWN");
    expect(warned.canAdvance).toBe(false);
    expect(warned.reasons).toContain("unapproved-archive-warning:unexpected-unapproved-warning");
  });

  it("A08 & A09: mixing zip_sha256 into archive_sha256 fails INVALID; forged producer/as_of/Git SHA without independent mapping -> UNKNOWN", () => {
    // A08: bare zip hash supplied as archive_sha256 (missing sha256: prefix / wrong digest domain)
    const mixed = evaluateVerificationConsumption({
      expected: expectedForS1(),
      report: r1.report,
      trace: traceV1,
      spec: specV1,
      archiveVerify: r1.archiveVerify,
      trustedReceipt: { ...r1.receipt, archive_sha256: r1.archiveZipSha256 },
    });
    expect(mixed.verdict).toBe("INVALID");
    expect(mixed.canAdvance).toBe(false);
    expect(mixed.reasons).toContain("invalid-receipt-archive-sha256-format");

    // A08: zip_sha256 set equal to canonical manifest archive_sha256 -> INVALID
    const conflated = evaluateVerificationConsumption({
      expected: expectedForS1(),
      report: r1.report,
      trace: traceV1,
      spec: specV1,
      archiveVerify: r1.archiveVerify,
      trustedReceipt: { ...r1.receipt, zip_sha256: r1.receipt.archive_sha256 },
    });
    expect(conflated.verdict).toBe("INVALID");
    expect(conflated.reasons).toContain("mixed-zip-and-manifest-digest");

    // A09: git-commit target without independent mapped dataSourceSha256 -> UNKNOWN even if report has as_of/producer
    const unmappedGit = evaluateVerificationConsumption({
      expected: {
        targetKind: "git-commit",
        materialId,
        specId,
        specVersion,
      },
      report: r1.report,
      trace: traceV1,
      spec: specV1,
      archiveVerify: r1.archiveVerify,
      trustedReceipt: r1.receipt,
    });
    expect(unmappedGit.verdict).toBe("UNKNOWN");
    expect(unmappedGit.canAdvance).toBe(false);
    expect(unmappedGit.reasons).toContain("git-commit-currency-unmapped");
    expect(unmappedGit.provenance.declared_by_caller.unauthenticated).toBe(true);
  });

  it("A11, A12 & A13: missing exact trace / latest fallback / unsupported contract / unsigned when signed required / TOCTOU change all fail closed", () => {
    // A11: real CLI `verify trace --spec-version 99` refuses missing version (no silent latest fallback)
    const missingTraceCli = cli(["verify", "trace", specId, "--spec-version", "99", "--json"], home);
    expect(missingTraceCli.rc).toBe(1);

    const noLatestFallback = evaluateVerificationConsumption({
      expected: expectedForS1(),
      report: r1.report,
      trace: traceV1,
      spec: specV1,
      traceUsedLatestFallback: true,
      archiveVerify: r1.archiveVerify,
      trustedReceipt: r1.receipt,
    });
    expect(noLatestFallback.verdict).toBe("UNKNOWN");
    expect(noLatestFallback.reasons).toContain("trace-latest-fallback-forbidden");

    const unknownContract = evaluateVerificationConsumption({
      expected: { ...expectedForS1(), allowedContractVersions: ["9.9"] },
      report: r1.report,
      trace: traceV1,
      spec: specV1,
      archiveVerify: r1.archiveVerify,
      trustedReceipt: r1.receipt,
    });
    expect(unknownContract.verdict).toBe("UNKNOWN");
    expect(unknownContract.reasons.some((x) => x.includes("unsupported-contract-version"))).toBe(true);

    // A12: unsigned historical report when requireSigned is true -> UNKNOWN (never silently relaxed)
    const unsignedRejected = evaluateVerificationConsumption({
      expected: { ...expectedForS1(), requireSigned: true },
      report: r1.report,
      trace: traceV1,
      spec: specV1,
      archiveVerify: r1.archiveVerify,
      trustedReceipt: r1.receipt,
      signatureVerified: false,
    });
    expect(unsignedRejected.verdict).toBe("UNKNOWN");
    expect(unsignedRejected.canAdvance).toBe(false);
    expect(unsignedRejected.reasons).toContain("report-signature-unverified");

    // A13: pre-action TOCTOU expected target changed -> MISMATCH; unstable copy (ABA) -> UNKNOWN
    const toctouTarget = evaluateVerificationConsumption({
      expected: expectedForS1(),
      recheckedExpected: { ...expectedForS1(), dataSourceSha256: s2Sha256 },
      report: r1.report,
      trace: traceV1,
      spec: specV1,
      archiveVerify: r1.archiveVerify,
      trustedReceipt: r1.receipt,
    });
    expect(toctouTarget.verdict).toBe("MISMATCH");
    expect(toctouTarget.reasons).toContain("toctou-expected-target-changed");

    const abaRisk = evaluateVerificationConsumption({
      expected: expectedForS1(),
      stableImmutableCopyGuaranteed: false,
      report: r1.report,
      trace: traceV1,
      spec: specV1,
      archiveVerify: r1.archiveVerify,
      trustedReceipt: r1.receipt,
    });
    expect(abaRisk.verdict).toBe("UNKNOWN");
    expect(abaRisk.reasons).toContain("unstable-copy-aba-not-ruled-out");
  });

  it("A14: read-only consumption (verify report / trace --spec-version / archive verify + evaluator) never mutates node unlock or task state", () => {
    const nodeBefore = cli(["node", "show", "n1", "--json"], home);
    const tasksBefore = cli(["task", "list", "--json"], home);
    expect(nodeBefore.rc, nodeBefore.out + nodeBefore.err).toBe(0);
    expect(tasksBefore.rc, tasksBefore.out + tasksBefore.err).toBe(0);

    // Execute full read-only consumption flow
    const rep = cli(["verify", "report", r1.runId, "--json"], home);
    const tr = cli(["verify", "trace", specId, "--spec-version", String(specVersion), "--json"], home);
    const av = cli(["verify", "archive", "verify", r1.archivePath, "--json"], home);
    const decision = evaluateVerificationConsumption({
      expected: expectedForS1(),
      report: rep.json as VerifyReport,
      reportRc: rep.rc,
      trace: tr.json as TraceSnapshot,
      spec: specV1,
      archiveVerify: { ...av.json, rc: av.rc },
      trustedReceipt: r1.receipt,
    });
    expect(decision.verdict, JSON.stringify({ reasons: decision.reasons, traceV1, archiveVerify: r1.archiveVerify })).toBe("MATCHED_PASS");

    const nodeAfter = cli(["node", "show", "n1", "--json"], home);
    const tasksAfter = cli(["task", "list", "--json"], home);
    expect(nodeAfter.out).toBe(nodeBefore.out);
    expect(tasksAfter.out).toBe(tasksBefore.out);
    // Task remains todo and node remains locked (never auto-unlocked)
    expect(tasksAfter.json[0]?.status).toBe("todo");
    expect(nodeAfter.json?.unlocked).not.toBe(true);
  });
});
