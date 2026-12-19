/**
 * #518 S8: Failure distillation into frozen verifier rules (`FD-01`–`FD-07`) and
 * Tree Contract 1.3 policy groups (`PG-01`–`PG-03`), guarded by `verify self-check`.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { corpusDigest, selfCheck } from "../../../verify/core/src/selfcheck";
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

  const pg1 = "pg-01-integration-gate-seq.json";
  const pg2 = "pg-02-snapshot-retention-fallback.json";
  const pg3 = "pg-03-contract-security-suite.json";
  const warn = "positive-advisory-warn-does-not-block";
  const fallback = "positive-unwritable-retain-switches-to-ephemeral";
  const businessFail = "negative-nondisclosure-violation-short-circuits-tx-chain";
  const infra = "negative-all-strategies-infra-blocked";
  const primary = "positive-primary-retains-and-skips-fallback";
  const mergeFail = "negative-merge-conflict-short-circuits-downstream";

  const invalidScenarios: Array<{ title: string; file: string; name: string; mutate: (sc: any) => void; detail: string }> = [
    { title: "verdict", file: pg2, name: fallback, mutate: sc => { sc.expect.verdict = "FAIL"; }, detail: "verdict" },
    { title: "blocked", file: pg1, name: warn, mutate: sc => { sc.expect.blocked = true; }, detail: "blocked" },
    { title: "selected", file: pg2, name: fallback, mutate: sc => { sc.expect.selected.snapshot_strategy = "retain_and_judge"; }, detail: "selected mismatch" },
    { title: "warning_nodes", file: pg1, name: warn, mutate: sc => { sc.expect.warning_nodes = []; }, detail: "warning mismatch" },
    { title: "missing leaf despite matching INFRA_BLOCKED expectation", file: pg2, name: infra, mutate: sc => { delete sc.leaf_verdicts.ephemeral_judge_with_cleanup; }, detail: "missing or invalid leaf verdicts [ephemeral_judge_with_cleanup]" },
    // Keep every actual leaf and expectation unchanged, so only the unknown-key guard can reject.
    { title: "unknown leaf", file: pg2, name: primary, mutate: sc => { sc.leaf_verdicts.unknown_leaf = "PASS"; }, detail: "unknown leaves [unknown_leaf]" },
    // The fallback leaf is not evaluated in this positive scenario. Only leaf-value validation can reject it.
    { title: "invalid verdict", file: pg2, name: primary, mutate: sc => { sc.leaf_verdicts.ephemeral_judge_with_cleanup = "TYPO"; }, detail: "missing or invalid leaf verdicts [ephemeral_judge_with_cleanup]" },
    { title: "skipped nodes", file: pg1, name: mergeFail, mutate: sc => { sc.expect.skipped = []; }, detail: "skipped mismatch" },
    { title: "blocking nodes", file: pg1, name: mergeFail, mutate: sc => { sc.expect.blocking_nodes = []; }, detail: "blocking mismatch" },
    { title: "non-failure witness", file: pg1, name: mergeFail, mutate: sc => {
      sc.negative_witness = { leaf: "advisory_notes", verdict: "PASS" };
    }, detail: "negative witness mismatch (advisory_notes)" },
    { title: "unevaluated witness", file: pg1, name: mergeFail, mutate: sc => {
      sc.leaf_verdicts.derived_sync = "FAIL";
      sc.negative_witness = { leaf: "derived_sync", verdict: "FAIL" };
    }, detail: "negative witness was not evaluated" },
    { title: "business FAIL relabelled with a consistent projection", file: pg3, name: businessFail, mutate: sc => {
      sc.leaf_verdicts.union_nondisclosure = "INFRA_BLOCKED";
      sc.expect.verdict = "INFRA_BLOCKED";
    }, detail: "negative witness mismatch (union_nondisclosure)" },
    { title: "missing negative witness", file: pg3, name: businessFail, mutate: sc => { delete sc.negative_witness; }, detail: "negative witness mismatch" },
  ];
  it.each(invalidScenarios)("selfCheck rejects $title through the real policy verifier", async ({ title, file, name, mutate, detail }) => {
    const dir = copyCorpus(`invalid-${invalidScenarios.findIndex(entry => entry.title === title)}`);
    const path = join(dir, "policies", file);
    const doc = JSON.parse(readFileSync(path, "utf8"));
    const scenario = doc.scenarios.find((sc: any) => sc.name === name);
    expect(scenario).toBeDefined();
    mutate(scenario);
    writeFileSync(path, JSON.stringify(doc, null, 2) + "\n");
    // Re-freeze the isolated copy so the digest ring cannot account for the rejection.
    const manifestPath = join(dir, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, ...corpusDigest(dir) }, null, 2) + "\n");
    const result = await selfCheck({ corpusDir: dir, policyVerifier: verifyPolicyCorpus, caseLimit: 1 });
    expect(result.items.find(item => item.id === "corpus-digest")?.status).toBe("ok");
    const ring = result.items.find(item => item.id === "corpus-policies");
    expect(ring?.status).toBe("fail");
    expect(ring?.detail).toContain(`${doc.policy_id}/${name}`);
    expect(ring?.detail).toContain(detail);
    expect(result.ok).toBe(false);
  }, 60_000);

  it.each(["positive", "negative"])("selfCheck requires %s policy scenarios", async polarity => {
    const dir = copyCorpus(`missing-${polarity}`);
    const path = join(dir, "policies", pg1);
    const doc = JSON.parse(readFileSync(path, "utf8"));
    doc.scenarios = doc.scenarios.filter((sc: any) => sc.polarity !== polarity);
    writeFileSync(path, JSON.stringify(doc, null, 2) + "\n");
    const result = await selfCheck({ corpusDir: dir, policyVerifier: verifyPolicyCorpus, caseLimit: 1 });
    const ring = result.items.find(item => item.id === "corpus-policies");
    expect(ring?.status).toBe("fail");
    expect(ring?.detail).toContain(pg1);
    expect(ring?.detail).toContain("requires positive and negative scenarios");
  }, 60_000);

  it("selfCheck requires the explicit Tree Contract 1.3 policy version", async () => {
    const dir = copyCorpus("old-tree-contract");
    const path = join(dir, "policies", pg1);
    const doc = JSON.parse(readFileSync(path, "utf8"));
    doc.tree_spec.tree_contract_version = "1.2";
    writeFileSync(path, JSON.stringify(doc, null, 2) + "\n");
    const result = await selfCheck({ corpusDir: dir, policyVerifier: verifyPolicyCorpus, caseLimit: 1 });
    const ring = result.items.find(item => item.id === "corpus-policies");
    expect(ring?.status).toBe("fail");
    expect(ring?.detail).toContain(`${pg1}: tree_contract_version must be 1.3`);
  }, 60_000);

  it("pins the business and infrastructure witnesses to their original scenarios", () => {
    const expected = {
      "negative-merge-conflict-short-circuits-downstream": { leaf: "merge_clean", verdict: "FAIL" },
      "negative-fallback-finds-security-violation": { leaf: "ephemeral_judge_with_cleanup", verdict: "FAIL" },
      "negative-all-strategies-infra-blocked": { leaf: "retain_and_judge", verdict: "INFRA_BLOCKED" },
      "negative-nondisclosure-violation-short-circuits-tx-chain": { leaf: "union_nondisclosure", verdict: "FAIL" },
      "negative-pg-infra-blocked-stays-infra-blocked-under-quorum-1_3": { leaf: "pg_leg", verdict: "INFRA_BLOCKED" },
    };
    const witnesses: Record<string, unknown> = {};
    for (const file of [pg1, pg2, pg3]) {
      const doc = JSON.parse(readFileSync(join(CORPUS, "policies", file), "utf8"));
      for (const sc of doc.scenarios.filter((entry: any) => entry.polarity === "negative")) witnesses[sc.name] = sc.negative_witness;
    }
    expect(witnesses).toEqual(expected);
  });

  it("CLI verify self-check --json passes corpus-digest, corpus-cases (69), and corpus-policies (3 groups / 10 scenarios)", () => {
    const home = join(rootTmp, "cli-home");
    mkdirSync(home, { recursive: true });
    const out = execFileSync(process.execPath, [BIN, "verify", "self-check", "--json", "--corpus", CORPUS], {
      env: { ...process.env, YGL_HOME: home },
      encoding: "utf8",
      timeout: 60_000,
    });
    const parsed = JSON.parse(out) as { ok: boolean; environment: { corpus_version: string }; items: Array<{ id: string; status: string; detail: string }> };
    expect(parsed.ok).toBe(true);
    // #518 S19: corpus 1.8 (69 cases = the 67 frozen before + requires-short-circuit-1_6 + red-requires-1_4).
    expect(parsed.environment.corpus_version).toBe("1.8");
    expect(parsed.items.find((i) => i.id === "corpus-digest")?.status).toBe("ok");
    const casesItem = parsed.items.find((i) => i.id === "corpus-cases")!;
    expect(casesItem.status).toBe("ok");
    expect(casesItem.detail).toContain("69 case(s)");
    const policiesItem = parsed.items.find((i) => i.id === "corpus-policies")!;
    expect(policiesItem.status).toBe("ok");
    expect(policiesItem.detail).toContain("3 policy group(s), 10 scenario(s)");
  }, 60_000);
});
