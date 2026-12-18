/**
 * #518 S8: Failure distillation into frozen verifier rules (`FD-01`–`FD-07`) and
 * Tree Contract 1.3 policy groups (`PG-01`–`PG-03`), guarded by `verify self-check`.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { selfCheck } from "../../../verify/core/src/selfcheck";
import { verifyPolicyCorpus } from "../src/verify-tree";

const REPO = resolve(__dirname, "../../../..");
const CORPUS = join(REPO, "packages", "verify", "core", "corpus");
const BIN = join(REPO, "dist", "bundle", "bin.cjs");

const EXPECTED_RULES = ["FD-01", "FD-02", "FD-03", "FD-04", "FD-05", "FD-06", "FD-07"] as const;
const EXPECTED_POLICIES = ["PG-01", "PG-02", "PG-03"] as const;

let rootTmp = "";

beforeAll(() => {
  mkdirSync(join(REPO, "tmp"), { recursive: true });
  rootTmp = mkdtempSync(join(REPO, "tmp", "verify-s8-"));
});

afterAll(() => {
  if (rootTmp && existsSync(rootTmp)) rmSync(rootTmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function copyCorpus(label: string): string {
  const dir = join(rootTmp, label);
  cpSync(CORPUS, dir, { recursive: true });
  return dir;
}

describe("#518 S8 failure distillation rules & policy groups", () => {
  it("distills every #518/#289 FAIL class (FD-01..FD-07) with provenance and positive/negative cases", () => {
    const casesDir = join(CORPUS, "cases");
    const byRule = new Map<string, { positive: string[]; negative: string[]; origins: string[] }>();
    for (const name of readdirSync(casesDir).sort()) {
      const metaFile = join(casesDir, name, "case.json");
      if (!existsSync(metaFile)) continue;
      const meta = JSON.parse(readFileSync(metaFile, "utf8")) as Record<string, any>;
      if (!meta.rule_id) continue;
      const entry = byRule.get(meta.rule_id) ?? { positive: [], negative: [], origins: [] };
      if (meta.polarity === "positive") entry.positive.push(name);
      if (meta.polarity === "negative") entry.negative.push(name);
      if (meta.origin?.comment) entry.origins.push(String(meta.origin.comment));
      byRule.set(meta.rule_id, entry);
    }

    for (const rid of EXPECTED_RULES) {
      const entry = byRule.get(rid);
      expect(entry, `missing distilled rule ${rid}`).toBeDefined();
      expect(entry!.positive.length, `${rid} missing positive case`).toBeGreaterThanOrEqual(1);
      expect(entry!.negative.length, `${rid} missing negative case`).toBeGreaterThanOrEqual(1);
      expect(entry!.origins.length, `${rid} missing provenance comment`).toBeGreaterThanOrEqual(2);
    }
  });

  it("covers all distilled rules across Tree Contract 1.3 policy groups (PG-01..PG-03) and evaluates cleanly", () => {
    const policiesDir = join(CORPUS, "policies");
    const files = readdirSync(policiesDir).filter((f) => f.endsWith(".json")).sort();
    const policyIds: string[] = [];
    const coveredRules = new Set<string>();
    const ops = new Set<string>();
    for (const f of files) {
      const doc = JSON.parse(readFileSync(join(policiesDir, f), "utf8")) as Record<string, any>;
      policyIds.push(doc.policy_id);
      for (const r of doc.rule_ids ?? []) coveredRules.add(r);
      for (const n of doc.tree_spec?.nodes ?? []) {
        if (n.aggregate) ops.add(String(n.aggregate));
      }
    }
    expect(policyIds).toEqual([...EXPECTED_POLICIES]);
    for (const rid of EXPECTED_RULES) {
      expect(coveredRules.has(rid), `policy groups do not cover ${rid}`).toBe(true);
    }
    expect(ops.has("seq")).toBe(true);
    expect(ops.has("first_decisive")).toBe(true);
    expect(ops.has("quorum(2)")).toBe(true);

    const res = verifyPolicyCorpus(policiesDir);
    expect(res.ok, res.detail).toBe(true);
    expect(res.detail).toContain("3 policy group(s), 10 scenario(s)");
  });

  it("selfCheck rejects tampered policy digest, mismatched scenario expectation, unknown rule_id, and missing negative scenario", async () => {
    // 1. Tamper a policy file → corpus-digest fails and names the file
    const dirDigest = copyCorpus("tamper-digest");
    const p1 = join(dirDigest, "policies", "pg-01-integration-gate-seq.json");
    writeFileSync(p1, readFileSync(p1, "utf8") + "\n", "utf8");
    const rDigest = await selfCheck({ corpusDir: dirDigest, runCases: false });
    expect(rDigest.ok).toBe(false);
    const digItem = rDigest.items.find((i) => i.id === "corpus-digest")!;
    expect(digItem.status).toBe("fail");
    expect(digItem.detail).toContain("policies/pg-01-integration-gate-seq.json");

    // 2. Flip expected verdict in PG-02 → verifyPolicyCorpus fails corpus-policies
    const dirScenario = copyCorpus("bad-scenario");
    const p2 = join(dirScenario, "policies", "pg-02-snapshot-retention-fallback.json");
    const doc2 = JSON.parse(readFileSync(p2, "utf8"));
    doc2.scenarios[1].expect.verdict = "FAIL";
    writeFileSync(p2, JSON.stringify(doc2, null, 2) + "\n", "utf8");
    const rScenario = verifyPolicyCorpus(join(dirScenario, "policies"));
    expect(rScenario.ok).toBe(false);
    expect(rScenario.detail).toContain("PG-02/positive-unwritable-retain-switches-to-ephemeral");

    // 3. Unknown rule_id → selfCheck corpus-policies fails
    const dirRule = copyCorpus("unknown-rule");
    const p3 = join(dirRule, "policies", "pg-03-contract-security-suite.json");
    const doc3 = JSON.parse(readFileSync(p3, "utf8"));
    doc3.rule_ids.push("FD-999");
    writeFileSync(p3, JSON.stringify(doc3, null, 2) + "\n", "utf8");
    const rRule = await selfCheck({ corpusDir: dirRule, policyVerifier: verifyPolicyCorpus, caseLimit: 1 });
    const ruleItem = rRule.items.find((i) => i.id === "corpus-policies")!;
    expect(ruleItem.status).toBe("fail");
    expect(ruleItem.detail).toContain("unknown or empty rule_ids");

    // 4. Remove negative scenarios → selfCheck corpus-policies fails
    const dirNoNeg = copyCorpus("no-negative");
    const p1b = join(dirNoNeg, "policies", "pg-01-integration-gate-seq.json");
    const doc1b = JSON.parse(readFileSync(p1b, "utf8"));
    doc1b.scenarios = doc1b.scenarios.filter((s: any) => s.polarity === "positive");
    writeFileSync(p1b, JSON.stringify(doc1b, null, 2) + "\n", "utf8");
    const rNoNeg = await selfCheck({ corpusDir: dirNoNeg, policyVerifier: verifyPolicyCorpus, caseLimit: 1 });
    const negItem = rNoNeg.items.find((i) => i.id === "corpus-policies")!;
    expect(negItem.status).toBe("fail");
    expect(negItem.detail).toContain("positive and negative scenarios");
  }, 60_000);

  it("CLI verify self-check --json passes corpus-digest, corpus-cases (67), and corpus-policies (3 groups / 10 scenarios)", () => {
    const home = join(rootTmp, "cli-home");
    mkdirSync(home, { recursive: true });
    const out = execFileSync(process.execPath, [BIN, "verify", "self-check", "--json", "--corpus", CORPUS], {
      env: { ...process.env, YGL_HOME: home },
      encoding: "utf8",
      timeout: 60_000,
    });
    const parsed = JSON.parse(out) as { ok: boolean; environment: { corpus_version: string }; items: Array<{ id: string; status: string; detail: string }> };
    expect(parsed.ok).toBe(true);
    expect(parsed.environment.corpus_version).toBe("1.6");
    expect(parsed.items.find((i) => i.id === "corpus-digest")?.status).toBe("ok");
    const casesItem = parsed.items.find((i) => i.id === "corpus-cases")!;
    expect(casesItem.status).toBe("ok");
    expect(casesItem.detail).toContain("67 case(s)");
    const policiesItem = parsed.items.find((i) => i.id === "corpus-policies")!;
    expect(policiesItem.status).toBe("ok");
    expect(policiesItem.detail).toContain("3 policy group(s), 10 scenario(s)");
  }, 60_000);
});
