/**
 * #205 S5 Slice 4: `verify instance fleet` — read-only registry-backed fleet
 * M-criteria aggregation (pure evaluator + preflight + real bundle CLI E2E).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DB } from "../../../core/database/src/db";
import {
  evaluateVerifierFleet,
  type CutoverInstanceRow,
  type CutoverRunRow,
} from "../../../research/pipeline/src/verifier-lifecycle";
import { instancePreflight } from "../src/verify-instance";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");

function runCli(home: string, args: string[], extraEnv: Record<string, string> = {}) {
  const env = { ...process.env };
  for (const k of ["YGL_DB_URL", "YGL_PG_URL", "YGL_PROJECT", "YGL_SESSION", "DSH_SESSION_ID", "NODE_OPTIONS"]) delete env[k];
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 20000,
    env: { ...env, YGL_HOME: home, YGL_NO_UPDATE_CHECK: "1", ...extraEnv },
  });
  const out = r.stdout || "";
  const err = r.stderr || "";
  let json: any = null;
  try { json = out.trim() ? JSON.parse(out) : null; } catch { /* non-json */ }
  return { rc: r.status, out, err, raw: out + err, json };
}

describe("#205 S5 Slice 4: evaluateVerifierFleet pure evaluator & preflight", () => {
  it("classifies fail > orphaned > stale > missing_run > pass, excludes draft/retired, skips unconfirmed runs, and computes by_scope & registry_only", () => {
    const instances: CutoverInstanceRow[] = [
      // 1. active pack PASS
      { id: "vi_p_pass", kind: "pack", scope: "repo-a", pack: "@repo-a/ygl-v-gate", pack_version: "1.0.0", target: "git:org/repo-a", owner: "alice", state: "active", created: "2026-12-01T00:00:00Z" },
      // 2. graduated global pack PASS (with newer pending run ignored!)
      { id: "vi_p_grad", kind: "pack", scope: "global", pack: "ygl-v-pr-gate", pack_version: "1.0.0", target: "git:org/repo-a", owner: "pool", state: "graduated", created: "2026-12-01T00:00:00Z" },
      // 3. stale instance whose latest confirmed run is FAIL -> fail MUST take priority over stale
      { id: "vi_p_fail", kind: "pack", scope: "repo-b", pack: "@repo-b/ygl-v-gate", pack_version: "1.0.0", target: "git:org/repo-b", owner: "alice", state: "stale", created: "2026-12-01T00:00:00Z" },
      // 4. orphaned instance with confirmed PASS -> orphaned
      { id: "vi_p_orph", kind: "pack", scope: "repo-b", pack: "@repo-b/ygl-v-orph", pack_version: "1.0.0", target: "git:org/repo-b", owner: "bob", state: "orphaned", created: "2026-12-01T00:00:00Z" },
      // 5. stale legacy-repo with confirmed PASS -> stale (and counts in legacy_active_count)
      { id: "vi_l_stale", kind: "legacy-repo", scope: "repo-c", pack: "legacy-c", pack_version: "legacy", target: "git:org/repo-c", owner: "bob", state: "stale", created: "2026-12-01T00:00:00Z" },
      // 6. active pack with ONLY unconfirmed evidence_unavailable run -> missing_run
      { id: "vi_p_miss", kind: "pack", scope: "repo-c", pack: "@repo-c/ygl-v-gate", pack_version: "1.0.0", target: "git:org/repo-c", owner: "carol", state: "active", created: "2026-12-01T00:00:00Z" },
      // 7. draft -> excluded from evaluated, counted in draft_excluded
      { id: "vi_p_draft", kind: "pack", scope: "repo-a", pack: "@repo-a/ygl-v-draft", pack_version: "0.1.0", target: "git:org/repo-a", owner: "alice", state: "draft", created: "2026-12-01T00:00:00Z" },
      // 8. retired -> excluded from evaluated, counted in retired_excluded
      { id: "vi_l_ret", kind: "legacy-repo", scope: "repo-a", pack: "legacy-a", pack_version: "legacy", target: "git:org/repo-a", owner: "alice", state: "retired", created: "2026-12-01T00:00:00Z" },
    ];

    const runs: CutoverRunRow[] = [
      { id: "run_1", instance_id: "vi_p_pass", verdict: "PASS", judged_at: "2026-12-05T10:00:00Z", target_sha: "aaa111", created: "2026-12-05T10:00:00Z", publish_state: "ready" },
      { id: "run_2_old", instance_id: "vi_p_grad", verdict: "PASS", judged_at: "2026-12-05T09:00:00Z", target_sha: "aaa111", created: "2026-12-05T09:00:00Z", publish_state: "published" },
      // Newer unconfirmed pending FAIL must be skipped so confirmed PASS stands!
      { id: "run_2_pend", instance_id: "vi_p_grad", verdict: "FAIL", judged_at: "2026-12-05T12:00:00Z", target_sha: "aaa222", created: "2026-12-05T12:00:00Z", publish_state: "pending" },
      { id: "run_3", instance_id: "vi_p_fail", verdict: "FAIL", judged_at: "2026-12-05T10:00:00Z", target_sha: "bbb111", created: "2026-12-05T10:00:00Z", publish_state: "published" },
      { id: "run_4", instance_id: "vi_p_orph", verdict: "PASS", judged_at: "2026-12-05T10:00:00Z", target_sha: "bbb111", created: "2026-12-05T10:00:00Z", publish_state: "reclaimed" },
      { id: "run_5", instance_id: "vi_l_stale", verdict: "PASS", judged_at: "2026-12-05T10:00:00Z", target_sha: "ccc111", created: "2026-12-05T10:00:00Z" },
      // Unconfirmed evidence_unavailable run must be skipped -> vi_p_miss stays missing_run!
      { id: "run_6_unconf", instance_id: "vi_p_miss", verdict: "PASS", judged_at: "2026-12-05T11:00:00Z", target_sha: "ccc111", created: "2026-12-05T11:00:00Z", publish_state: "evidence_unavailable" },
    ];

    const full = evaluateVerifierFleet(instances, runs);
    expect(full.read_only).toBe(true);
    expect(full.verdict).toBe("FAIL");
    expect(full.registry_only).toBe(false);
    expect(full.pack_active_count).toBe(5);
    expect(full.legacy_active_count).toBe(1);
    expect(full.counts).toEqual({
      total: 8,
      evaluated: 6,
      pass: 2,
      fail: 1,
      missing_run: 1,
      stale: 1,
      orphaned: 1,
      draft_excluded: 1,
      retired_excluded: 1,
      unconfirmed_runs_skipped: 2,
    });
    // Deterministic worst-first ordering
    expect(full.items.map((x) => [x.id, x.fleet_status])).toEqual([
      ["vi_p_fail", "fail"],
      ["vi_p_orph", "orphaned"],
      ["vi_l_stale", "stale"],
      ["vi_p_miss", "missing_run"],
      ["vi_p_grad", "pass"],
      ["vi_p_pass", "pass"],
    ]);
    expect(full.by_scope).toEqual([
      { scope: "global", verdict: "PASS", evaluated: 1, pass: 1, fail: 0, missing_run: 0, stale: 0, orphaned: 0, pack_count: 1, legacy_count: 0 },
      { scope: "repo-a", verdict: "PASS", evaluated: 1, pass: 1, fail: 0, missing_run: 0, stale: 0, orphaned: 0, pack_count: 1, legacy_count: 0 },
      { scope: "repo-b", verdict: "FAIL", evaluated: 2, pass: 0, fail: 1, missing_run: 0, stale: 0, orphaned: 1, pack_count: 2, legacy_count: 0 },
      { scope: "repo-c", verdict: "FAIL", evaluated: 2, pass: 0, fail: 0, missing_run: 1, stale: 1, orphaned: 0, pack_count: 1, legacy_count: 1 },
    ]);

    // Scope filter repo-a: only active pack vi_p_pass evaluated (draft & retired excluded) -> PASS & registry_only=true!
    const onlyA = evaluateVerifierFleet(instances, runs, { scope: "repo-a" });
    expect(onlyA.verdict).toBe("PASS");
    expect(onlyA.registry_only).toBe(true);
    expect(onlyA.counts.evaluated).toBe(1);
    expect(onlyA.counts.draft_excluded).toBe(1);
    expect(onlyA.counts.retired_excluded).toBe(1);
    expect(onlyA.counts.unconfirmed_runs_skipped).toBe(0);

    // Kind filter pack + owner pool -> PASS & registry_only=true
    const onlyPool = evaluateVerifierFleet(instances, runs, { owner: "pool", kind: "pack" });
    expect(onlyPool.verdict).toBe("PASS");
    expect(onlyPool.registry_only).toBe(true);
    expect(onlyPool.counts.unconfirmed_runs_skipped).toBe(1);

    // Empty slice -> verdict EMPTY, registry_only false
    const empty = evaluateVerifierFleet(instances, runs, { owner: "nobody" });
    expect(empty.verdict).toBe("EMPTY");
    expect(empty.registry_only).toBe(false);
    expect(empty.counts.evaluated).toBe(0);
  });

  it("instancePreflight enforces fleet usage contract (no stray args, valid --kind, boolean --strict, non-empty values)", () => {
    expect(instancePreflight(["fleet"], {})).toBeNull();
    expect(instancePreflight(["fleet"], { owner: "alice", scope: "global", kind: "pack", strict: true })).toBeNull();
    expect(instancePreflight(["fleet", "extra"], {})).toContain("no positional arguments");
    expect(instancePreflight(["fleet"], { strict: "yes" })).toContain("--strict takes no value");
    expect(instancePreflight(["fleet"], { owner: "" })).toContain("--owner needs a value");
    expect(instancePreflight(["fleet"], { scope: "   " })).toContain("--scope needs a value");
    expect(instancePreflight(["fleet"], { kind: "bogus" })).toContain("--kind must be pack|legacy-repo");
    expect(instancePreflight(["fleet"], { reason: "stray" })).toContain("does not apply to verify instance fleet");
  });
});

describe.skipIf(!existsSync(BIN))("#205 S5 Slice 4: verify instance fleet real bundle CLI E2E", () => {
  let home = "";
  let scratch = "";

  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "ygl-fleet-home-"));
    scratch = mkdtempSync(join(tmpdir(), "ygl-fleet-data-"));
    const init = runCli(home, ["db", "init", "--json"]);
    expect(init.rc, init.raw).toBe(0);
  });

  afterAll(() => {
    if (home) rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    if (scratch) rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("reports EMPTY on fresh DB (--strict rc1), aggregates mixed legacy+pack fleet, filters by --kind/--scope/--owner, and flips --strict to rc0 once all evaluated instances PASS", () => {
    // 1. Fresh DB: EMPTY (rc=0 without --strict, rc=1 with --strict)
    const emptyDefault = runCli(home, ["verify", "instance", "fleet", "--json"]);
    expect(emptyDefault.rc, emptyDefault.raw).toBe(0);
    expect(emptyDefault.json).toMatchObject({ read_only: true, verdict: "EMPTY", registry_only: false });

    const emptyStrict = runCli(home, ["verify", "instance", "fleet", "--strict", "--json"]);
    expect(emptyStrict.rc, emptyStrict.raw).toBe(1);
    expect(emptyStrict.json).toMatchObject({ verdict: "EMPTY" });

    // 2. Import one legacy-repo PASS run and create one active pack instance (no runs yet -> missing_run)
    const latestFile = join(scratch, "latest.json");
    const resultFile = join(scratch, "result.json");
    writeFileSync(resultFile, JSON.stringify({ ok: true }));
    writeFileSync(latestFile, JSON.stringify({
      contract: "ygl-verifier-latest/1",
      verifier: "legacy-alpha",
      overall: "PASS",
      root_run_id: "run_1111aaaa",
      judged_at: "2026-12-06T10:00:00Z",
      target: { repo_url: "https://github.com/org/alpha.git", rev: "main", sha: "sha_alpha_1" },
      result_file: resultFile,
    }));
    const imp = runCli(home, ["verify", "instance", "import-latest", latestFile, "--owner", "alice", "--json"]);
    expect(imp.rc, imp.raw).toBe(0);
    const legacyId = imp.json.instance.id;

    const created = runCli(home, [
      "verify", "instance", "create", "--allow-unregistered",
      "--pack", "@alpha/ygl-v-gate@1.0.0",
      "--target", "git:org/alpha",
      "--owner", "alice",
      "--json",
    ]);
    expect(created.rc, created.raw).toBe(0);
    const packId = created.json.id;

    // 3. Mixed fleet: legacy PASS + pack missing_run -> FAIL (--strict rc=1), registry_only=false
    const mixed = runCli(home, ["verify", "instance", "fleet", "--strict", "--json"]);
    expect(mixed.rc, mixed.raw).toBe(1);
    expect(mixed.json).toMatchObject({
      verdict: "FAIL",
      registry_only: false,
      pack_active_count: 1,
      legacy_active_count: 1,
      counts: { evaluated: 2, pass: 1, missing_run: 1, fail: 0 },
    });

    // Filtering --kind legacy-repo sees only legacy PASS -> --strict rc=0 (registry_only=false)
    const onlyLegacy = runCli(home, ["verify", "instance", "fleet", "--kind", "legacy-repo", "--strict", "--json"]);
    expect(onlyLegacy.rc, onlyLegacy.raw).toBe(0);
    expect(onlyLegacy.json).toMatchObject({ verdict: "PASS", registry_only: false, legacy_active_count: 1, pack_active_count: 0 });

    // 4. Record confirmed PASS run on pack instance and retire legacy -> full fleet PASS & registry_only=true (--strict rc=0)!
    const db = new DB(join(home, "ygl-trees.db"));
    try {
      db.db.prepare(
        `INSERT INTO verifier_runs(id,instance_id,verdict,judged_at,target_sha,payload_sha256,archive_sha256,executor,engine_version,created,publish_state)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`
      ).run(["run_pack_pass", packId, "PASS", "2026-12-06T12:00:00Z", "sha_alpha_1", "p1", "", "exec", "0.130.0", "2026-12-06T12:00:00Z", "published"]);
    } finally {
      db.close();
    }
    const ret = runCli(home, ["verify", "instance", "retire", legacyId, "--reason", "cutover complete", "--json"]);
    expect(ret.rc, ret.raw).toBe(0);

    const readyStrict = runCli(home, ["verify", "instance", "fleet", "--strict", "--json"]);
    expect(readyStrict.rc, readyStrict.raw).toBe(0);
    expect(readyStrict.json).toMatchObject({
      verdict: "PASS",
      registry_only: true,
      pack_active_count: 1,
      legacy_active_count: 0,
      counts: { evaluated: 1, pass: 1, fail: 0, missing_run: 0, retired_excluded: 1 },
    });

    // Human-readable output also succeeds with rc=0
    const human = runCli(home, ["verify", "instance", "fleet", "--strict"]);
    expect(human.rc, human.raw).toBe(0);
    expect(human.out).toContain("Verifier fleet (PASS");
    expect(human.out).toContain("registry_only=true");

    // Preflight rc=2 rejection via real bundle CLI
    const badKind = runCli(home, ["verify", "instance", "fleet", "--kind", "invalid", "--json"]);
    expect(badKind.rc, badKind.raw).toBe(2);
  });
});
