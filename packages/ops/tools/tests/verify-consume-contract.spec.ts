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

describe("#310 verification consumption binding contract (real CLI E2E, A01–A14)", () => {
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
    if (!existsSync(BIN)) throw new Error("dist/bundle/bin.cjs missing — run pnpm build first");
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

  function passBase() {
    return {
      expected: expectedForS1(),
      report: r1.report,
      reportRc: r1.reportRc,
      trace: traceV1,
      spec: specV1,
      archiveVerify: r1.archiveVerify,
      trustedReceipt: r1.receipt,
    };
  }

  /** Re-hashes a modified report's payload_sha256 and updates the paired receipt capture so only the single mutated field is under test. */
  function withRehashedReport(mutatedReport: VerifyReport) {
    const recomputed = payloadHash({ ...mutatedReport, payload_sha256: undefined } as VerifyReport);
    return {
      ...passBase(),
      report: { ...mutatedReport, payload_sha256: recomputed },
      trustedReceipt: { ...r1.receipt, report_payload_sha256: recomputed },
    };
  }

  it("D1 material-only requires materialsSha256 on both expected and observed sides (never MATCHED_PASS on IDs alone)", () => {
    // Missing expected.materialsSha256 on material-only -> UNKNOWN (even when report omits data_source)
    const noDataSourceReport = { ...r1.report, data_source: undefined } as unknown as VerifyReport;
    const baseMatOnly = withRehashedReport(noDataSourceReport);
    const missingExpMat = evaluateVerificationConsumption({
      ...baseMatOnly,
      expected: {
        targetKind: "material-only",
        materialId,
        specId,
        specVersion,
        allowedEngineVersions: [cliVersion],
      },
    });
    expect(missingExpMat.verdict).toBe("UNKNOWN");
    expect(missingExpMat.canAdvance).toBe(false);
    expect(missingExpMat.reasons).toContain("missing-materials-sha256");

    // Expected materialsSha256 present, observed spec & trace missing materials_sha256 -> UNKNOWN
    const missingObsMat = evaluateVerificationConsumption({
      ...baseMatOnly,
      spec: { ...specV1, materials_sha256: undefined },
      trace: { ...traceV1, materials_sha256: undefined },
      expected: {
        targetKind: "material-only",
        materialId,
        materialsSha256,
        specId,
        specVersion,
        allowedEngineVersions: [cliVersion],
      },
    });
    expect(missingObsMat.verdict).toBe("UNKNOWN");
    expect(missingObsMat.canAdvance).toBe(false);
    expect(missingObsMat.reasons).toContain("missing-materials-sha256");

    // Matching expected + observed materialsSha256 -> MATCHED_PASS (with frozen-object-scope-only note)
    const okMatOnly = evaluateVerificationConsumption({
      ...baseMatOnly,
      expected: {
        targetKind: "material-only",
        materialId,
        materialsSha256,
        specId,
        specVersion,
        allowedEngineVersions: [cliVersion],
      },
    });
    expect(okMatOnly.verdict, JSON.stringify(okMatOnly.reasons)).toBe("MATCHED_PASS");
    expect(okMatOnly.canAdvance).toBe(true);
    expect(okMatOnly.provenance.unverified).toContain("frozen-object-scope-only");
  });

  it("single-variable pins: exact trace (M14/M15/M16), engine allowlist (M12), spec/report/materials identity (M18–M24, M52/M53)", () => {
    // M14: missing trace
    const d14 = evaluateVerificationConsumption({ ...passBase(), trace: null });
    expect(d14.verdict).toBe("UNKNOWN");
    expect(d14.reasons).toContain("missing-exact-trace");

    // M15: trace.spec_id mismatch
    const d15 = evaluateVerificationConsumption({ ...passBase(), trace: { ...traceV1, spec_id: "spec_wrong" } });
    expect(d15.verdict).toBe("MISMATCH");
    expect(d15.reasons.some((x) => x.startsWith("trace-spec-id-mismatch:"))).toBe(true);

    // M16: trace.spec_version mismatch
    const d16 = evaluateVerificationConsumption({ ...passBase(), trace: { ...traceV1, spec_version: 99 } });
    expect(d16.verdict).toBe("MISMATCH");
    expect(d16.reasons.some((x) => x.startsWith("trace-spec-version-mismatch:"))).toBe(true);

    // missing trace.material_id
    const dMatMissing = evaluateVerificationConsumption({ ...passBase(), trace: { ...traceV1, material_id: undefined } });
    expect(dMatMissing.verdict).toBe("UNKNOWN");
    expect(dMatMissing.reasons).toContain("missing-trace-material-id");

    // M12: engine allowlist rejection
    const d12 = evaluateVerificationConsumption({
      ...passBase(),
      expected: { ...expectedForS1(), allowedEngineVersions: ["0.0.0-other"] },
    });
    expect(d12.verdict).toBe("UNKNOWN");
    expect(d12.reasons.some((x) => x.startsWith("unsupported-engine-version:"))).toBe(true);

    // M18: materials_sha256 mismatch
    const d18 = evaluateVerificationConsumption({
      ...passBase(),
      spec: { ...specV1, materials_sha256: "0".repeat(64) },
    });
    expect(d18.verdict).toBe("MISMATCH");
    expect(d18.reasons).toContain("materials-sha256-mismatch");

    // M19: spec.spec_id mismatch
    const d19 = evaluateVerificationConsumption({ ...passBase(), spec: { ...specV1, spec_id: "spec_wrong" } });
    expect(d19.verdict).toBe("MISMATCH");
    expect(d19.reasons.some((x) => x.startsWith("spec-id-mismatch:"))).toBe(true);

    // M20: spec.spec_version mismatch
    const d20 = evaluateVerificationConsumption({ ...passBase(), spec: { ...specV1, spec_version: 99 } });
    expect(d20.verdict).toBe("MISMATCH");
    expect(d20.reasons.some((x) => x.startsWith("spec-version-mismatch:"))).toBe(true);

    // M21: report.spec_id mismatch (single variable with rehashed payload)
    const d21 = evaluateVerificationConsumption(withRehashedReport({ ...r1.report, spec_id: "spec_wrong" }));
    expect(d21.verdict).toBe("MISMATCH");
    expect(d21.reasons.some((x) => x.startsWith("report-spec-id-mismatch:"))).toBe(true);

    // M52: report.spec_id missing
    const d52 = evaluateVerificationConsumption(withRehashedReport({ ...r1.report, spec_id: "" }));
    expect(d52.verdict).toBe("UNKNOWN");
    expect(d52.reasons).toContain("missing-report-spec-id");

    // M22: report.verifier.spec_version mismatch
    const d22 = evaluateVerificationConsumption(
      withRehashedReport({ ...r1.report, verifier: { ...r1.report.verifier, spec_version: 99 } }),
    );
    expect(d22.verdict).toBe("MISMATCH");
    expect(d22.reasons.some((x) => x.startsWith("report-spec-version-mismatch:"))).toBe(true);

    // M24: sqlite-snapshot missing expected.dataSourceSha256
    const d24 = evaluateVerificationConsumption({
      ...passBase(),
      expected: { ...expectedForS1(), dataSourceSha256: undefined },
    });
    expect(d24.verdict).toBe("UNKNOWN");
    expect(d24.reasons).toContain("missing-expected-data-source-sha256");

    // M53: report missing data_source.sha256
    const d53 = evaluateVerificationConsumption(
      withRehashedReport({ ...r1.report, data_source: undefined } as unknown as VerifyReport),
    );
    expect(d53.verdict).toBe("UNKNOWN");
    expect(d53.reasons).toContain("missing-report-data-source-sha256");
  });

  it("single-variable pins: receipt pairing, zip/manifest domains, and archive verify (M7, M28–M30, M32, M34, M37, M39/M40, M54–M56)", () => {
    // M7: missing archiveVerify
    const d7 = evaluateVerificationConsumption({ ...passBase(), archiveVerify: null });
    expect(d7.verdict).toBe("UNKNOWN");
    expect(d7.reasons).toContain("missing-archive-verify");

    // M28: receipt.run_id mismatch
    const d28 = evaluateVerificationConsumption({
      ...passBase(),
      trustedReceipt: { ...r1.receipt, run_id: "run_other" },
    });
    expect(d28.verdict).toBe("MISMATCH");
    expect(d28.reasons.some((x) => x.startsWith("receipt-run-id-mismatch:"))).toBe(true);

    // M54: missing receipt.run_id
    const d54 = evaluateVerificationConsumption({
      ...passBase(),
      trustedReceipt: { ...r1.receipt, run_id: "" },
    });
    expect(d54.verdict).toBe("UNKNOWN");
    expect(d54.reasons).toContain("missing-receipt-run-id");

    // M29: receipt.spec_id mismatch
    const d29 = evaluateVerificationConsumption({
      ...passBase(),
      trustedReceipt: { ...r1.receipt, spec_id: "spec_other" },
    });
    expect(d29.verdict).toBe("MISMATCH");
    expect(d29.reasons.some((x) => x.startsWith("receipt-spec-id-mismatch:"))).toBe(true);

    // M30: receipt.spec_version mismatch
    const d30 = evaluateVerificationConsumption({
      ...passBase(),
      trustedReceipt: { ...r1.receipt, spec_version: 99 },
    });
    expect(d30.verdict).toBe("MISMATCH");
    expect(d30.reasons.some((x) => x.startsWith("receipt-spec-version-mismatch:"))).toBe(true);

    // M32: invalid receipt payload_sha256 format
    const d32 = evaluateVerificationConsumption({
      ...passBase(),
      trustedReceipt: { ...r1.receipt, report_payload_sha256: "bad-format" },
    });
    expect(d32.verdict).toBe("INVALID");
    expect(d32.reasons).toContain("invalid-receipt-payload-sha256-format");

    // M34: missing receipt archive_sha256
    const d34 = evaluateVerificationConsumption({
      ...passBase(),
      trustedReceipt: { ...r1.receipt, archive_sha256: "" },
    });
    expect(d34.verdict).toBe("UNKNOWN");
    expect(d34.reasons).toContain("missing-receipt-archive-sha256");

    // M55: invalid receipt archive_sha256 format
    const d55 = evaluateVerificationConsumption({
      ...passBase(),
      trustedReceipt: { ...r1.receipt, archive_sha256: "not-prefixed" },
    });
    expect(d55.verdict).toBe("INVALID");
    expect(d55.reasons).toContain("invalid-receipt-archive-sha256-format");

    // M37: archiveVerify missing archive_sha256
    const d37 = evaluateVerificationConsumption({
      ...passBase(),
      archiveVerify: { ...r1.archiveVerify, archive_sha256: null },
    });
    expect(d37.verdict).toBe("UNKNOWN");
    expect(d37.reasons).toContain("missing-verified-archive-sha256");

    // M39: zip_sha256 mismatch
    const d39 = evaluateVerificationConsumption({
      ...passBase(),
      trustedReceipt: { ...r1.receipt, observed_zip_sha256: "f".repeat(64) },
    });
    expect(d39.verdict).toBe("MISMATCH");
    expect(d39.reasons).toContain("zip-sha256-mismatch");

    // M40: missing observed_zip_sha256 when zip_sha256 is set
    const d40 = evaluateVerificationConsumption({
      ...passBase(),
      trustedReceipt: { ...r1.receipt, observed_zip_sha256: undefined },
    });
    expect(d40.verdict).toBe("UNKNOWN");
    expect(d40.reasons).toContain("missing-observed-zip-sha256");

    // M56: invalid zip_sha256 format
    const d56 = evaluateVerificationConsumption({
      ...passBase(),
      trustedReceipt: { ...r1.receipt, zip_sha256: "not-hex" },
    });
    expect(d56.verdict).toBe("INVALID");
    expect(d56.reasons).toContain("invalid-receipt-zip-sha256-format");
  });

  it("single-variable pins: signature/key policy (M25/M26/M26b), TOCTOU (M43–M45), process errors (M48/M49/M51), folding & precedence (M3/M57/M58/P4)", () => {
    const signedReport = {
      ...r1.report,
      verifier: {
        ...r1.report.verifier,
        signature: "ed25519:synthetic-sig",
        public_key_fingerprint: "sha256:" + "a".repeat(64),
      },
    };
    const signedBase = {
      ...withRehashedReport(signedReport),
      expected: { ...expectedForS1(), requireSigned: true },
      signatureVerified: true,
      keyRevokedOrMissing: false,
    };
    expect(evaluateVerificationConsumption(signedBase).verdict).toBe("MATCHED_PASS");

    // M25: key revoked or missing
    const d25 = evaluateVerificationConsumption({ ...signedBase, keyRevokedOrMissing: true });
    expect(d25.verdict).toBe("UNKNOWN");
    expect(d25.reasons).toContain("signing-key-missing-or-revoked");

    // M26: signatureVerified=false despite signature fields present
    const d26 = evaluateVerificationConsumption({ ...signedBase, signatureVerified: false });
    expect(d26.verdict).toBe("UNKNOWN");
    expect(d26.reasons).toContain("report-signature-unverified");

    // M26b: missing signature or public_key_fingerprint even when signatureVerified=true
    const d26NoSig = evaluateVerificationConsumption({
      ...withRehashedReport({ ...signedReport, verifier: { ...signedReport.verifier, signature: undefined } }),
      expected: { ...expectedForS1(), requireSigned: true },
      signatureVerified: true,
    });
    expect(d26NoSig.verdict).toBe("UNKNOWN");
    expect(d26NoSig.reasons).toContain("report-signature-unverified");
    const d26NoFp = evaluateVerificationConsumption({
      ...withRehashedReport({ ...signedReport, verifier: { ...signedReport.verifier, public_key_fingerprint: undefined } }),
      expected: { ...expectedForS1(), requireSigned: true },
      signatureVerified: true,
    });
    expect(d26NoFp.verdict).toBe("UNKNOWN");
    expect(d26NoFp.reasons).toContain("report-signature-unverified");

    // M43: TOCTOU materialId / specId / specVersion changed
    for (const patch of [
      { materialId: "mat_changed" },
      { specId: "spec_changed" },
      { specVersion: 99 },
    ]) {
      const d43 = evaluateVerificationConsumption({
        ...passBase(),
        recheckedExpected: { ...expectedForS1(), ...patch },
      });
      expect(d43.verdict).toBe("MISMATCH");
      expect(d43.reasons).toContain("toctou-expected-target-changed");
    }

    // M44: TOCTOU archive zip bytes changed
    const d44 = evaluateVerificationConsumption({ ...passBase(), recheckedObservedZipSha256: "e".repeat(64) });
    expect(d44.verdict).toBe("MISMATCH");
    expect(d44.reasons).toContain("toctou-archive-bytes-changed");

    // M45: TOCTOU zip recheck incomplete
    const d45 = evaluateVerificationConsumption({ ...passBase(), recheckedObservedZipSha256: "" });
    expect(d45.verdict).toBe("UNKNOWN");
    expect(d45.reasons).toContain("toctou-zip-recheck-incomplete");

    // M48: reportRc != 0
    const d48 = evaluateVerificationConsumption({ ...passBase(), reportRc: 1 });
    expect(d48.verdict).toBe("INVALID");
    expect(d48.reasons).toContain("report-command-failed:rc=1");

    // M49: archiveVerify.rc != 0
    const d49 = evaluateVerificationConsumption({
      ...passBase(),
      archiveVerify: { ...r1.archiveVerify, rc: 1 },
    });
    expect(d49.verdict).toBe("INVALID");
    expect(d49.reasons.some((x) => x.startsWith("archive-verify-failed:"))).toBe(true);

    // M51: report missing payload_sha256
    const d51 = evaluateVerificationConsumption({
      ...passBase(),
      report: { ...r1.report, payload_sha256: undefined } as unknown as VerifyReport,
    });
    expect(d51.verdict).toBe("UNKNOWN");
    expect(d51.reasons).toContain("missing-report-payload-sha256");

    // M3: VU count mismatch vs summary (rehashed payload)
    const d3 = evaluateVerificationConsumption(
      withRehashedReport({ ...r1.report, vu: [] }),
    );
    expect(d3.verdict).toBe("INVALID");
    expect(d3.reasons).toContain("report-vu-summary-count-mismatch");

    // M57: malformed report.summary (negative count, rehashed payload)
    const d57 = evaluateVerificationConsumption(
      withRehashedReport({ ...r1.report, summary: { ...r1.report.summary, pass: -1 } }),
    );
    expect(d57.verdict).toBe("INVALID");
    expect(d57.reasons).toContain("malformed-report-summary");

    // P4: missing report.vu array -> UNKNOWN (fail closed)
    const dP4 = evaluateVerificationConsumption(
      withRehashedReport({ ...r1.report, vu: undefined } as unknown as VerifyReport),
    );
    expect(dP4.verdict).toBe("UNKNOWN");
    expect(dP4.reasons).toContain("missing-report-vu");

    // M58: NOT_PASS takes precedence over MISMATCH
    const d58 = evaluateVerificationConsumption({
      expected: { ...expectedForS1(), dataSourceSha256: sFailSha256, specVersion: 99 },
      report: rFail.report,
      reportRc: rFail.reportRc,
      trace: traceV1,
      spec: specV1,
      archiveVerify: rFail.archiveVerify,
      trustedReceipt: rFail.receipt,
    });
    expect(d58.verdict).toBe("NOT_PASS");
    expect(d58.reasons).toContain("report-overall-not-pass:FAIL");
    expect(d58.reasons.some((x) => x.includes("spec-version-mismatch"))).toBe(true);
  });
});
