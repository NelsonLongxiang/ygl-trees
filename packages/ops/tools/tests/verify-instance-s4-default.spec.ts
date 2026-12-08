/**
 * #440 (#205 S4 step one): `verify instance create` requires a registered, non-retired pack by default
 * (signature still optional); `--allow-unregistered` lets an unregistered one through and says so; patrol
 * names the active instances whose pack is unregistered or retired.
 */
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { instancePreflight } from "../src/verify-instance";
import { manifestDigest, PACK_CONTRACT } from "../src/verify-pack";
import { planVerifierLifecyclePatrol, type LifecycleInstanceRow } from "../../../research/pipeline/src/verifier-lifecycle";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");
const PACK = "ygl-v-core-aggregate";
const BASE = { pack: `${PACK}@1.0.0`, target: "git:org/repo", owner: "alice" };

describe("#440 preflight", () => {
  it("--allow-unregistered is a bare flag of create and excludes the strict mode", () => {
    expect(instancePreflight(["create"], { ...BASE, "allow-unregistered": true })).toBeNull();
    expect(instancePreflight(["create"], { ...BASE, "allow-unregistered": "yes" })).toMatch(/--allow-unregistered takes no value/);
    expect(instancePreflight(["create"], { ...BASE, "allow-unregistered": true, "require-registered-pack": true, "allow-unsigned": true }))
      .toMatch(/--allow-unregistered.*--require-registered-pack|--require-registered-pack.*--allow-unregistered/);
    expect(instancePreflight(["list"], { "allow-unregistered": true })).toMatch(/--allow-unregistered does not apply/);
    // unchanged: signature flags still belong to the strict mode only
    expect(instancePreflight(["create"], { ...BASE, "allow-unsigned": true })).toMatch(/only applies with --require-registered-pack/);
  });
});

const row = (id: string, over: Partial<LifecycleInstanceRow> = {}): LifecycleInstanceRow => ({
  id, kind: "pack", scope: "global", pack: PACK, pack_version: "1.0.0", owner: "alice", schedule: "manual",
  state: "active", created: "2026-12-08T00:00:00.000Z", updated: "2026-12-08T00:00:00.000Z",
  last_run_id: null, last_verdict: null, last_judged_at: null, ...over,
});

describe("#440 patrol planner", () => {
  const now = "2026-12-08T01:00:00.000Z";
  const rows = [
    row("vi_ok"),
    row("vi_unregistered", { pack_version: "9.9.9" }),
    row("vi_retired", { pack_version: "2.0.0", owner: "bob" }),
    row("vi_draft", { pack_version: "9.9.9", state: "draft" }),
    row("vi_gone", { pack_version: "9.9.9", state: "retired" }),
    row("vi_legacy", { kind: "legacy-repo", pack: "ygl-legacy", pack_version: "legacy" }),
  ];
  const packs = [{ name: PACK, version: "1.0.0", state: "active" }, { name: PACK, version: "2.0.0", state: "retired" }];

  it("names active pack instances whose pack is unregistered or retired, and only those", () => {
    const plan = planVerifierLifecyclePatrol(rows, [], { now, packs });
    expect(plan.unregistered_active?.map((x) => [x.instance_id, x.pack_status])).toEqual([["vi_retired", "retired"], ["vi_unregistered", "not_registered"]]);
    expect(plan.summary.unregistered_active).toBe(2);
    // report only: these are not state transitions, so --apply can never act on them
    expect(plan.findings).toEqual([]);
    expect(planVerifierLifecyclePatrol(rows, [], { now, packs, owner: "bob" }).unregistered_active?.map((x) => x.instance_id)).toEqual(["vi_retired"]);
  });

  it("says nothing about registration when the registry was not read", () => {
    const plan = planVerifierLifecyclePatrol(rows, [], { now });
    expect(plan).not.toHaveProperty("unregistered_active");
    expect(plan.summary).not.toHaveProperty("unregistered_active");
  });
});

function runCli(home: string, args: string[]) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT, encoding: "utf8",
    env: { ...process.env, YGL_HOME: home, YGL_NO_UPDATE_CHECK: "1", YGL_DB_URL: "", YGL_PG_URL: "" },
  });
}

function writeUnsignedPack(dir: string, version: string): void {
  mkdirSync(join(dir, "specs"), { recursive: true });
  const spec = `{"v":"${version}"}`;
  writeFileSync(join(dir, "specs", "main.json"), spec);
  const doc = {
    contract: PACK_CONTRACT, pack: PACK, version, engine: "0.130.0", contract_version: "1.2",
    tags: { domain: ["verification-infra"], business: ["pr-review"], mode: ["gate"] },
    specs: [{ name: "main", spec_id: "spec_s4_default", spec_version: 1, sha256: createHash("sha256").update(spec).digest("hex"), file: "specs/main.json", requires: { min_rows: 1 } }],
    nodes: [{ id: "root", spec: "main" }],
  };
  manifestDigest(doc); // the fixture must be a manifest the tool accepts
  writeFileSync(join(dir, "pack.json"), JSON.stringify(doc));
}

describe.skipIf(!existsSync(BIN))("#440 bundled CLI on an isolated SQLite workspace", () => {
  const create = (home: string, version: string, ...more: string[]) =>
    runCli(home, ["verify", "instance", "create", "--pack", `${PACK}@${version}`, "--target", "git:org/repo", "--owner", "alice", "--json", ...more]);
  const count = (home: string) => JSON.parse(runCli(home, ["verify", "instance", "list", "--json"]).stdout).length;

  it("refuses an unregistered or retired pack by default, lets --allow-unregistered through only the former", () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const home = mkdtempSync(join(ROOT, "tmp/s4-default-"));
    try {
      expect(runCli(home, ["db", "init"]).status).toBe(0);

      const refused = create(home, "9.9.9");
      expect(refused.status, refused.stdout).toBe(1);
      expect(refused.stdout).toMatch(/is not registered/);
      expect(refused.stdout).toMatch(/--allow-unregistered/); // says how to proceed
      expect(count(home)).toBe(0);

      const allowed = create(home, "9.9.9", "--allow-unregistered");
      expect(allowed.status, allowed.stdout).toBe(0);
      expect(JSON.parse(allowed.stdout)).toMatchObject({ state: "active", unregistered_allowed: true });
      const human = runCli(home, ["verify", "instance", "create", "--pack", `${PACK}@9.9.8`, "--target", "git:org/repo", "--owner", "alice", "--allow-unregistered"]);
      expect(human.status).toBe(0);
      expect(human.stdout).toMatch(/not registered.*--allow-unregistered/);

      const dir = join(home, "pack-1");
      writeUnsignedPack(dir, "1.0.0");
      const reg = runCli(home, ["verify", "pack", "register", dir, "--allow-unsigned", "--json"]);
      expect(reg.status, reg.stdout + reg.stderr).toBe(0);
      const bound = create(home, "1.0.0"); // registered, unsigned: enough by default
      expect(bound.status, bound.stdout).toBe(0);
      const boundRow = JSON.parse(bound.stdout);
      expect(boundRow.pack_id).toBeTruthy();
      expect(boundRow).not.toHaveProperty("unregistered_allowed");
      // the flag on a registered pack bypassed nothing, so the output does not claim it did
      expect(JSON.parse(create(home, "1.0.0", "--allow-unregistered").stdout)).not.toHaveProperty("unregistered_allowed");

      const patrol = JSON.parse(runCli(home, ["verify", "instance", "patrol", "--json"]).stdout);
      expect(patrol.unregistered_active.map((x: any) => x.pack_version).sort()).toEqual(["9.9.8", "9.9.9"]);
      const text = runCli(home, ["verify", "instance", "patrol"]).stdout;
      expect(text).toMatch(/9\.9\.9/);
      expect(text).toMatch(/not_registered/);

      expect(runCli(home, ["verify", "pack", "retire", `${PACK}@1.0.0`, "--reason", "superseded"]).status).toBe(0);
      const before = count(home);
      for (const more of [[], ["--allow-unregistered"]]) {
        const retired = runCli(home, ["verify", "instance", "create", "--pack", `${PACK}@1.0.0`, "--target", "git:org/other", "--owner", "alice", "--json", ...more]);
        expect(retired.status, retired.stdout).toBe(2);
        expect(retired.stdout).toMatch(/retired/);
      }
      expect(count(home)).toBe(before);
      const after = JSON.parse(runCli(home, ["verify", "instance", "patrol", "--json"]).stdout);
      expect(after.unregistered_active.map((x: any) => x.pack_status).sort()).toEqual(["not_registered", "not_registered", "retired"]);
      const applied = JSON.parse(runCli(home, ["verify", "instance", "patrol", "--apply", "--json"]).stdout);
      expect(applied.unregistered_active).toHaveLength(3);
      expect(applied.applied).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 120_000);
});
