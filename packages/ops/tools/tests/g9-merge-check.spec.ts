/** #96 G9: report canonical master availability separately from ancestry. */
import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const REPO = resolve(__dirname, "../../../..");
const script = join(REPO, "scripts/merge-check.mjs");

describe("#96 G9 canonical baseline availability", () => {
  it("reports a remote master whose commit is missing locally and passes after fetching it", () => {
    const scratch = join(REPO, "tmp");
    mkdirSync(scratch, { recursive: true });
    const root = mkdtempSync(join(scratch, "g9-missing-tip-"));
    const upstream = join(root, "upstream");
    const local = join(root, "local");
    const receiptFile = join(root, "receipt.json");
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "empty.gitconfig"), GIT_ALLOW_PROTOCOL: "file" };
    for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) delete env[key];
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
    const call = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { cwd: local, env, encoding: "utf8", timeout: 30_000 });
    try {
      git(root, "init", "-q", "-b", "master", upstream);
      git(upstream, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base", "--allow-empty");
      const base = git(upstream, "rev-parse", "HEAD");
      git(root, "clone", "-q", "--no-local", upstream, local);
      const github = "https://github.com/NelsonLongxiang/ygl-trees.git";
      git(local, "config", `url.${upstream.replace(/\\/g, "/")}.insteadOf`, github);
      const verify = () => call(base, "--json", "--record", receiptFile);
      const initial = verify();
      expect(initial.status, initial.stderr).toBe(0);
      expect(JSON.parse(initial.stdout)).toMatchObject({ ok: true, base_commit: base });

      git(upstream, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "advance master", "--allow-empty");
      const tip = git(upstream, "rev-parse", "HEAD");
      expect(git(local, "ls-remote", "--exit-code", github, "refs/heads/master")).toBe(`${tip}\trefs/heads/master`);
      const missing = spawnSync("git", ["cat-file", "-e", `${tip}^{commit}`], { cwd: local, env, encoding: "utf8" });
      expect(missing.error).toBeUndefined();
      expect(missing.status).not.toBe(0);
      const unavailable = verify();
      expect(unavailable.status, unavailable.stderr).toBe(1);
      const result = JSON.parse(unavailable.stdout);
      expect(result).toMatchObject({
        schema: "ygl-g9-merge-check/1", gate: "G9", ok: false, ancestor: false,
        reason: "github-master-unavailable", commit: base, base_input: "github-master",
        base_source: "github-master", base_commit: null,
      });
      expect(JSON.parse(readFileSync(receiptFile, "utf8"))).toEqual(result);
      const lookup = call("--github-master");
      expect(lookup.status, lookup.stderr).toBe(1);
      expect(lookup.stdout).toBe("");
      expect(lookup.stderr).toContain("GitHub master unavailable or its commit missing locally");

      git(local, "fetch", "-q", "origin", "master");
      const restored = verify();
      expect(restored.status, restored.stderr).toBe(0);
      expect(JSON.parse(restored.stdout)).toMatchObject({ ok: true, ancestor: true, base_commit: tip });
      const lookupAfterFetch = call("--github-master");
      expect(lookupAfterFetch.status, lookupAfterFetch.stderr).toBe(0);
      expect(lookupAfterFetch.stdout.trim()).toBe(tip);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
