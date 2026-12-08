/**
 * #205 S5 Slice 3: `verify instance cutover-check` — read-only S5 dual-run parity
 * and cutover readiness gate (pure evaluator + real bundle CLI E2E + PG gate contract).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DB } from "../../../core/database/src/db";
import {
  evaluateCutoverReadiness,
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

describe("#205 S5 Slice 3: evaluateCutoverReadiness pure evaluator & preflight", () => {
  it("classifies all 6 dual-run parity states, matches global packs across project scope, ignores unconfirmed pending runs, and computes ready", () => {
    const instances: CutoverInstanceRow[] = [
      // 1. matched against a global pack on the same git target (even when scoped to repo-a)
      { id: "vi_leg_match", kind: "legacy-repo", scope: "repo-a", pack: "legacy-a", pack_version: "legacy", target: "git:org/repo-a", owner: "alice", state: "active", created: "2026-12-01T00:00:00Z" },
      { id: "vi_pack_global", kind: "pack", scope: "global", pack: "ygl-v-pr-gate", pack_version: "1.0.0", target: "git:org/repo-a", owner: "pool", state: "active", created: "2026-12-02T00:00:00Z" },

      // 2. verdict_mismatch on same target_sha (legacy PASS vs pack FAIL)
      { id: "vi_leg_mismatch", kind: "legacy-repo", scope: "repo-b", pack: "legacy-b", pack_version: "legacy", target: "git:org/repo-b", owner: "alice", state: "active", created: "2026-12-01T00:00:00Z" },
      { id: "vi_pack_b", kind: "pack", scope: "repo-b", pack: "@repo-b/ygl-v-gate", pack_version: "1.0.0", target: "git:org/repo-b", owner: "alice", state: "active", created: "2026-12-02T00:00:00Z" },

      // 3. target_sha_mismatch (pack ran on a different commit)
      { id: "vi_leg_sha", kind: "legacy-repo", scope: "repo-c", pack: "legacy-c", pack_version: "legacy", target: "git:org/repo-c", owner: "bob", state: "active", created: "2026-12-01T00:00:00Z" },
      { id: "vi_pack_c", kind: "pack", scope: "repo-c", pack: "@repo-c/ygl-v-gate", pack_version: "1.0.0", target: "git:org/repo-c", owner: "bob", state: "active", created: "2026-12-02T00:00:00Z" },

      // 4. awaiting_pack_run (pack only has an unconfirmed pending run, which MUST be ignored!)
      { id: "vi_leg_waitpack", kind: "legacy-repo", scope: "repo-d", pack: "legacy-d", pack_version: "legacy", target: "git:org/repo-d", owner: "bob", state: "stale", created: "2026-12-01T00:00:00Z" },
      { id: "vi_pack_d", kind: "pack", scope: "repo-d", pack: "@repo-d/ygl-v-gate", pack_version: "1.0.0", target: "git:org/repo-d", owner: "bob", state: "active", created: "2026-12-02T00:00:00Z" },

      // 5. awaiting_legacy_run (pack exists, legacy has 0 runs)
      { id: "vi_leg_waitleg", kind: "legacy-repo", scope: "repo-e", pack: "legacy-e", pack_version: "legacy", target: "git:org/repo-e", owner: "carol", state: "active", created: "2026-12-01T00:00:00Z" },
      { id: "vi_pack_e", kind: "pack", scope: "repo-e", pack: "@repo-e/ygl-v-gate", pack_version: "1.0.0", target: "git:org/repo-e", owner: "carol", state: "active", created: "2026-12-02T00:00:00Z" },

      // 6. unbound (only retired pack exists on that target -> MUST NOT count as live replacement!)
      { id: "vi_leg_unbound", kind: "legacy-repo", scope: "repo-f", pack: "legacy-f", pack_version: "legacy", target: "git:org/repo-f", owner: "carol", state: "active", created: "2026-12-01T00:00:00Z" },
      { id: "vi_pack_f_retired", kind: "pack", scope: "repo-f", pack: "@repo-f/ygl-v-gate", pack_version: "1.0.0", target: "git:org/repo-f", owner: "carol", state: "retired", created: "2026-12-02T00:00:00Z" },

      // 7. already retired legacy instance -> excluded from items, counted in retired_legacy_count
      { id: "vi_leg_done", kind: "legacy-repo", scope: "repo-g", pack: "legacy-g", pack_version: "legacy", target: "git:org/repo-g", owner: "dave", state: "retired", created: "2026-12-01T00:00:00Z" },
    ];

    const runs: CutoverRunRow[] = [
      { id: "run_a1", instance_id: "vi_leg_match", verdict: "PASS", judged_at: "2026-12-05T10:00:00Z", target_sha: "aaa111", created: "2026-12-05T10:00:00Z" },
      { id: "run_a2", instance_id: "vi_pack_global", verdict: "PASS", judged_at: "2026-12-05T11:00:00Z", target_sha: "aaa111", created: "2026-12-05T11:00:00Z", publish_state: "published" },

      { id: "run_b1", instance_id: "vi_leg_mismatch", verdict: "PASS", judged_at: "2026-12-05T10:00:00Z", target_sha: "bbb222", created: "2026-12-05T10:00:00Z" },
      { id: "run_b2", instance_id: "vi_pack_b", verdict: "FAIL", judged_at: "2026-12-05T11:00:00Z", target_sha: "bbb222", created: "2026-12-05T11:00:00Z" },

      { id: "run_c1", instance_id: "vi_leg_sha", verdict: "PASS", judged_at: "2026-12-05T10:00:00Z", target_sha: "ccc333", created: "2026-12-05T10:00:00Z" },
      { id: "run_c2", instance_id: "vi_pack_c", verdict: "PASS", judged_at: "2026-12-05T11:00:00Z", target_sha: "ccc999", created: "2026-12-05T11:00:00Z" },

      { id: "run_d1", instance_id: "vi_leg_waitpack", verdict: "PASS", judged_at: "2026-12-05T10:00:00Z", target_sha: "ddd444", created: "2026-12-05T10:00:00Z" },
      // Unconfirmed S2 pending run must NOT falsely satisfy parity!
      { id: "run_d2_pending", instance_id: "vi_pack_d", verdict: "PASS", judged_at: "2026-12-05T11:00:00Z", target_sha: "ddd444", created: "2026-12-05T11:00:00Z", publish_state: "pending" },

      { id: "run_e2", instance_id: "vi_pack_e", verdict: "PASS", judged_at: "2026-12-05T11:00:00Z", target_sha: "eee555", created: "2026-12-05T11:00:00Z" },
    ];

    const full = evaluateCutoverReadiness(instances, runs);
    expect(full.read_only).toBe(true);
    expect(full.ready).toBe(false);
    expect(full.active_legacy_count).toBe(5);
    expect(full.open_legacy_count).toBe(6);
    expect(full.retired_legacy_count).toBe(1);
    expect(full.total_legacy_count).toBe(7);
    expect(full.active_pack_count).toBe(5);
    expect(full.total_pack_count).toBe(6);
    expect(full.summary).toEqual({
      verdict_mismatch: 1,
      unbound: 1,
      target_sha_mismatch: 1,
      awaiting_pack_run: 1,
      awaiting_legacy_run: 1,
      matched: 1,
    });
    // Deterministic worst-first ordering
    expect(full.items.map((x) => [x.legacy_id, x.parity])).toEqual([
      ["vi_leg_mismatch", "verdict_mismatch"],
      ["vi_leg_unbound", "unbound"],
      ["vi_leg_sha", "target_sha_mismatch"],
      ["vi_leg_waitpack", "awaiting_pack_run"],
      ["vi_leg_waitleg", "awaiting_legacy_run"],
      ["vi_leg_match", "matched"],
    ]);

    // Scoped filter by project repo-a STILL matches the global pack replacement owned by pool!
    const scopedA = evaluateCutoverReadiness(instances, runs, { scope: "repo-a" });
    expect(scopedA.ready).toBe(false);
    expect(scopedA.items).toHaveLength(1);
    expect(scopedA.items[0]).toMatchObject({
      legacy_id: "vi_leg_match",
      parity: "matched",
      matched_pack_id: "vi_pack_global",
      matched_pack_ref: "ygl-v-pr-gate@1.0.0",
    });

    // Owner dave only has retired legacy -> ready: true!
    const dave = evaluateCutoverReadiness(instances, runs, { owner: "dave" });
    expect(dave.ready).toBe(true);
    expect(dave.open_legacy_count).toBe(0);
    expect(dave.retired_legacy_count).toBe(1);
    expect(dave.items).toEqual([]);
  });

  it("instancePreflight enforces cutover-check flag & positional contract without I/O", () => {
    expect(instancePreflight(["cutover-check"], {})).toBeNull();
    expect(instancePreflight(["cutover-check"], { owner: "alice", scope: "myrepo", strict: true })).toBeNull();
    expect(instancePreflight(["cutover-check", "extra-arg"], {})).toMatch(/no positional arguments/);
    expect(instancePreflight(["cutover-check"], { strict: "yes" })).toMatch(/--strict takes no value/);
    expect(instancePreflight(["cutover-check"], { owner: true })).toMatch(/--owner needs a value/);
    expect(instancePreflight(["cutover-check"], { scope: "" })).toMatch(/--scope needs a value/);
    expect(instancePreflight(["cutover-check"], { kind: "pack" })).toMatch(/--kind does not apply/);
  });
});

describe.skipIf(!existsSync(BIN))("#205 S5 Slice 3: verify instance cutover-check real bundle E2E", () => {
  let rootDir = "";
  let home = "";

  beforeAll(() => {
    rootDir = mkdtempSync(join(tmpdir(), "ygl-cutover-e2e-"));
    home = join(rootDir, "home");
    mkdirSync(home, { recursive: true });
    expect(runCli(home, ["db", "init", "--json"]).rc).toBe(0);
  });

  afterAll(() => {
    if (rootDir) rmSync(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("tracks unbound → awaiting_pack_run → matched → retired and flips --strict from rc 1 to rc 0 once 0 open legacy-repo remain", () => {
    // 0 legacy instances initially -> --strict passes rc 0
    const initial = runCli(home, ["verify", "instance", "cutover-check", "--strict", "--json"]);
    expect(initial.rc, initial.raw).toBe(0);
    expect(initial.json).toMatchObject({ read_only: true, ready: true, open_legacy_count: 0, active_legacy_count: 0, items: [] });

    // Import one legacy-repo run via S1 bridge
    const latestPath = join(rootDir, "latest.json");
    writeFileSync(latestPath, JSON.stringify({
      contract: "ygl-verifier-latest/1",
      verifier: "legacy-gate",
      target: { repo_url: "https://github.com/org/myrepo.git", rev: "main", sha: "deadbeef1234" },
      overall: "PASS",
      root_run_id: "run_11223344aabb",
      judged_at: "2026-12-06T12:00:00Z",
    }));
    const imp = runCli(home, ["verify", "instance", "import-latest", latestPath, "--owner", "alice", "--json"]);
    expect(imp.rc, imp.raw).toBe(0);
    const legacyId = imp.json.instance.id;

    // Unbound: non-strict exits 0, --strict exits 1 with full JSON payload
    const unbound = runCli(home, ["verify", "instance", "cutover-check", "--json"]);
    expect(unbound.rc, unbound.raw).toBe(0);
    expect(unbound.json).toMatchObject({ ready: false, active_legacy_count: 1, open_legacy_count: 1, summary: { unbound: 1 } });
    expect(unbound.json.items[0]).toMatchObject({ legacy_id: legacyId, parity: "unbound", matched_pack_id: null });

    const unboundStrict = runCli(home, ["verify", "instance", "cutover-check", "--strict", "--json"]);
    expect(unboundStrict.rc, unboundStrict.raw).toBe(1);
    expect(unboundStrict.json).toMatchObject({ ready: false, open_legacy_count: 1 });

    // Create a matching pack instance for git:org/myrepo -> becomes awaiting_pack_run
    const created = runCli(home, [
      "verify", "instance", "create", "--allow-unregistered",
      "--pack", "@myrepo/ygl-v-gate@1.0.0",
      "--target", "git:org/myrepo",
      "--owner", "alice",
      "--json",
    ]);
    expect(created.rc, created.raw).toBe(0);
    const packInstId = created.json.id;

    const waitPack = runCli(home, ["verify", "instance", "cutover-check", "--json"]);
    expect(waitPack.rc, waitPack.raw).toBe(0);
    expect(waitPack.json.items[0]).toMatchObject({
      legacy_id: legacyId,
      parity: "awaiting_pack_run",
      matched_pack_id: packInstId,
      matched_pack_ref: "@myrepo/ygl-v-gate@1.0.0",
    });

    // Record a matching pack run on the exact same target_sha & verdict -> parity becomes matched
    const db = new DB(join(home, "ygl-trees.db"), { lock: false });
    try {
      db.run(
        "INSERT INTO verifier_runs(id,instance_id,verdict,judged_at,target_sha,payload_sha256,archive_sha256,executor,engine_version,created,mode,publish_state) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
        ["run_pack_match1", packInstId, "PASS", "2026-12-06T12:30:00Z", "deadbeef1234", "a".repeat(64), "", "node-1", "0.130.0", "2026-12-06T12:30:00Z", "gate", "ready"],
      );
    } finally {
      db.close();
    }

    const matched = runCli(home, ["verify", "instance", "cutover-check", "--strict", "--json"]);
    expect(matched.rc, matched.raw).toBe(1); // still open until legacy is retired!
    expect(matched.json.items[0]).toMatchObject({
      legacy_id: legacyId,
      parity: "matched",
      matched_pack_id: packInstId,
      legacy_run: { id: "run_11223344aabb", verdict: "PASS", target_sha: "deadbeef1234" },
      pack_run: { id: "run_pack_match1", verdict: "PASS", target_sha: "deadbeef1234" },
    });

    // Owner filter isolating another owner returns ready=true with rc 0 under --strict
    const otherOwner = runCli(home, ["verify", "instance", "cutover-check", "--owner", "bob", "--strict", "--json"]);
    expect(otherOwner.rc, otherOwner.raw).toBe(0);
    expect(otherOwner.json).toMatchObject({ ready: true, open_legacy_count: 0, filters: { owner: "bob", scope: null } });

    // Retire the matched legacy instance -> --strict flips to rc 0!
    const retired = runCli(home, ["verify", "instance", "retire", legacyId, "--reason", "cutover verified", "--json"]);
    expect(retired.rc, retired.raw).toBe(0);

    const ready = runCli(home, ["verify", "instance", "cutover-check", "--strict", "--json"]);
    expect(ready.rc, ready.raw).toBe(0);
    expect(ready.json).toMatchObject({
      read_only: true,
      ready: true,
      active_legacy_count: 0,
      open_legacy_count: 0,
      retired_legacy_count: 1,
      total_legacy_count: 1,
      active_pack_count: 1,
      items: [],
    });

    // Human-readable output smoke check
    const human = runCli(home, ["verify", "instance", "cutover-check"]);
    expect(human.rc, human.raw).toBe(0);
    expect(human.out).toContain("READY");
  });
});
