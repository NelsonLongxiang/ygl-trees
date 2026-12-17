/**
 * #178: G8 ran the tag-clone `pnpm test` with stdout/stderr on a log fd opened
 * with "a". On Windows that O_APPEND handle rejects MSYS-bash builtin writes
 * silently (rc 1), so demo.sh's first `echo` under `set -e` ended an all-green
 * chain with rc 1. The handle G8 uses must accept a bash builtin write.
 * (On POSIX "a" works too; the red case only exists on the Windows release box.)
 */
import { describe, it, expect, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertPackageVersion, hashFileSha256, isValidReleaseVersion, needsCmdShim, npmVersionPublished, openLog, sanitizeG8Env, writeReceiptAtomic } from "../../../../scripts/lib/run-log.mjs";

const REPO = resolve(__dirname, "../../../..");
const BIN = join(REPO, "dist/bundle/bin.cjs");
const G8_SCRIPT = join(REPO, "scripts/post-release-check.mjs");
const bash = process.platform === "win32" ? process.env.GIT_BASH || "C:\\Program Files\\Git\\bin\\bash.exe" : "/bin/bash";
const dir = mkdtempSync(join(tmpdir(), "ygl-run-log-"));
afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

describe("G8 log handle (#178)", () => {
  it("a bash builtin echo under set -e lands in the log, rc 0", () => {
    const file = join(dir, "builtin.log");
    const fd = openLog(file);
    let r;
    try {
      r = spawnSync(bash, ["-c", "set -euo pipefail; echo builtin-hi; node -e \"console.log('node-hi')\"; echo rc=$?"], { stdio: ["ignore", fd, fd] });
    } finally {
      closeSync(fd);
    }
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(0);
    expect(readFileSync(file, "utf8").replace(/\r/g, "")).toBe("builtin-hi\nnode-hi\nrc=0\n");
  });

  it("starts each log fresh (every G8 log name is used once per WORK)", () => {
    const file = join(dir, "fresh.log");
    writeFileSync(file, "stale\n");
    closeSync(openLog(file));
    expect(readFileSync(file, "utf8")).toBe("");
  });

  it("post-release-check opens its logs through openLog, never an append handle", () => {
    const src = readFileSync(G8_SCRIPT, "utf8");
    expect(src).toMatch(/const fd = openLog\(logFile\)/);
    expect(src).not.toMatch(/openSync\([^)]*,\s*["']a\+?["']\)/);
  });

  it("sanitizeG8Env drops caller toolchain/YGL/B8 keys, optionally keeps npm_config_registry, and pins YGL_HOME", () => {
    const srcEnv = {
      PATH: "/usr/bin",
      HOME: "/tmp/h",
      npm_lifecycle_event: "test",
      npm_config_registry: "https://registry.npmjs.org/",
      pnpm_config_store_dir: "/tmp/store",
      PNPM_HOME: "/tmp/pnpm",
      INIT_CWD: "/tmp/caller",
      YGL_HOME: "/tmp/caller-home",
      YGL_DB_URL: "postgres://user:pass@127.0.0.1:1/db",
      YGL_PG_URL: "postgres://user:pass@127.0.0.1:1/db",
      YGL_SESSION: "caller-sess",
      AI_GATEWAY_API_KEY: "caller-secret-key",
      B8_TEST_PG_ADMIN_URL: "postgres://admin:pass@127.0.0.1:1/postgres",
      B8_SQLITE_BASELINE_BIN: "/tmp/old-bin.cjs",
    };

    const stripped = sanitizeG8Env(srcEnv, { yglHome: "/tmp/isolated-home" });
    expect(stripped.env.PATH).toBe("/usr/bin");
    expect(stripped.env.HOME).toBe("/tmp/h");
    expect(stripped.env.YGL_HOME).toBe("/tmp/isolated-home");
    for (const k of [
      "npm_lifecycle_event", "npm_config_registry", "pnpm_config_store_dir", "PNPM_HOME",
      "INIT_CWD", "YGL_DB_URL", "YGL_PG_URL", "YGL_SESSION", "AI_GATEWAY_API_KEY",
      "B8_TEST_PG_ADMIN_URL", "B8_SQLITE_BASELINE_BIN",
    ]) {
      expect(stripped.env[k]).toBeUndefined();
      expect(stripped.dropped).toContain(k);
    }

    const withReg = sanitizeG8Env(srcEnv, { keepNpmRegistry: true });
    expect(withReg.env.npm_config_registry).toBe("https://registry.npmjs.org/");
    expect(withReg.dropped).not.toContain("npm_config_registry");
    expect(withReg.env.npm_lifecycle_event).toBeUndefined();
    expect(withReg.env.YGL_DB_URL).toBeUndefined();
    expect(withReg.env.AI_GATEWAY_API_KEY).toBeUndefined();
  });

  it.skipIf(!existsSync(BIN))("live CLI: sanitized G8 env prevents caller YGL_DB_URL from breaking db init and verify meta", () => {
    const isolatedHome = join(dir, "cli-home");
    const metaRepo = join(dir, "meta-repo");
    mkdirSync(join(metaRepo, "verify"), { recursive: true });
    writeFileSync(join(metaRepo, "AGENTS.md"), "# fixture\n");
    writeFileSync(join(metaRepo, "verify", "meta.json"), JSON.stringify({ meta_index_version: 2, kind: "engine", orchestration: [], tooling: [] }));
    const poisoned = { ...process.env, YGL_DB_URL: "postgres://u:p@127.0.0.1:1/db", YGL_HOME: isolatedHome };

    // An inherited PG target redirects db init to the unreachable test database.
    const badInit = spawnSync(process.execPath, [BIN, "db", "init", "--json"], { env: poisoned, encoding: "utf8", timeout: 30_000 });
    expect(badInit.status).toBe(1);
    expect(JSON.parse(badInit.stdout).error).toContain("PG operation failed");
    expect(existsSync(join(isolatedHome, "ygl-trees.db"))).toBe(false);
    const badMeta = spawnSync(process.execPath, [BIN, "verify", "meta", metaRepo, "--json"], { cwd: metaRepo, env: poisoned, encoding: "utf8", timeout: 30_000 });
    expect(badMeta.status).toBe(2);

    // With sanitizeG8Env + isolated db init: both db init and verify meta pass cleanly even on a clean machine with no ~/.ygl-trees.
    const cleanInitEnv = sanitizeG8Env(poisoned, { yglHome: isolatedHome }).env;
    const okInit = spawnSync(process.execPath, [BIN, "db", "init", "--json"], { env: cleanInitEnv, encoding: "utf8", timeout: 30_000 });
    expect(okInit.status, okInit.stdout + okInit.stderr).toBe(0);

    const cleanMetaEnv = sanitizeG8Env(poisoned, { yglHome: join(dir, "verify-home") }).env;
    const initMeta = spawnSync(process.execPath, [BIN, "db", "init", "--json"], { cwd: metaRepo, env: cleanMetaEnv, encoding: "utf8", timeout: 30_000 });
    expect(initMeta.status, initMeta.stdout + initMeta.stderr).toBe(0);
    const okMeta = spawnSync(process.execPath, [BIN, "verify", "meta", metaRepo, "--json"], { cwd: metaRepo, env: cleanMetaEnv, encoding: "utf8", timeout: 30_000 });
    expect(okMeta.status, okMeta.stdout + okMeta.stderr).toBe(0);
    expect(JSON.parse(okMeta.stdout)).toMatchObject({ verdict: "PASS" });
  });

  it("needsCmdShim uses cmd /c only for Windows batch shims, never for native executables or POSIX", () => {
    for (const shim of ["npm", "pnpm", "corepack", "npm.cmd", "C:\\Program Files\\nodejs\\pnpm.CMD", "tool.bat"]) {
      expect(needsCmdShim(shim, "win32"), shim).toBe(true);
      expect(needsCmdShim(shim, "darwin"), shim).toBe(false);
      expect(needsCmdShim(shim, "linux"), shim).toBe(false);
    }
    for (const exe of ["git", "git.exe", "node", "C:\\Program Files\\nodejs\\node.exe", "/usr/local/bin/node"]) {
      expect(needsCmdShim(exe, "win32"), exe).toBe(false);
      expect(needsCmdShim(exe, "darwin"), exe).toBe(false);
    }
  });

  it("post-release-check routes every child step through stepEnv (no raw process.env leaks) and uses needsCmdShim", () => {
    const src = readFileSync(G8_SCRIPT, "utf8");
    expect(src).toMatch(/needsCmdShim\(/);
    expect(src).not.toMatch(/\benv:\s*process\.env\b/);
    expect(src).not.toMatch(/\benv:\s*\{\s*\.\.\.process\.env\b/);
    expect(src).not.toMatch(/\bverifyEnv\s*=\s*process\.env\b/);
    expect(src).toContain("dist_bundle_bin_sha256");
    const sample = join(dir, "hash.txt");
    writeFileSync(sample, "abc");
    expect(hashFileSha256(sample)).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(hashFileSha256(join(dir, "missing.txt"))).toBeNull();
  });

  it("post-release-check rejects invalid CLI arguments and non-SemVer versions with rc 2 without writing receipts", () => {
    const untouchedReceipt = join(dir, "never-created-g8.json");
    for (const args of [
      [],
      ["0.130.0", "--record"],
      ["0.130.0", "--record", "--other"],
      ["0.130.0", "--record", "a.json", "--record", "b.json"],
      ["0.130.0", "--unknown"],
      ["0.130.0", "extra-pos"],
      ["v0.130.0", "--record", untouchedReceipt],
      ["latest", "--record", untouchedReceipt],
      ["^0.130.0", "--record", untouchedReceipt],
      ["01.0.0", "--record", untouchedReceipt],
      ["0.130.0+build.1", "--record", untouchedReceipt],
      ["0.130.0/../evil", "--record", untouchedReceipt],
    ]) {
      const r = spawnSync(process.execPath, [G8_SCRIPT, ...args], { encoding: "utf8", timeout: 15_000 });
      expect(r.status, JSON.stringify(args) + "\n" + r.stderr).toBe(2);
    }
    expect(existsSync(untouchedReceipt)).toBe(false);
  });

  // #96 G8 preflight. Shapes below are copied from real npm 10 output captured on 2026-12-17:
  // published → stdout is a JSON string ("0.130.0"), rc 0; unpublished → rc 1 with
  // "npm error code E404" on stderr. Older npm prints "npm ERR! code E404".
  describe("#96 G8 preflight: npm package must exist before the post-release re-run starts", () => {
    const fake = (status, stdout, stderr, error) => ({ status, stdout, stderr, error });
    const calls = [];
    const run = (cmd, args, opts) => { calls.push({ cmd, args, env: opts.env }); return fake(...cur); };
    let cur;

    it("published only when the registry answers the exact version as JSON (observed: \"0.130.0\" on npm 11)", () => {
      cur = [0, "\"0.130.0\"\n", "npm warn config\n"];
      expect(npmVersionPublished("0.130.0", { run })).toMatchObject({ published: true, detail: "ygl-trees@0.130.0 is on npm" });
      // Not the expected shape → UNKNOWN, so a mirror/proxy/format change never reads as "unpublished".
      for (const out of ["\"0.131.0\"\n", "0.130.0\n", "{\"ygl-trees\":\"0.130.0\"}\n", "", "null\n"]) {
        cur = [0, out, ""];
        expect(npmVersionPublished("0.130.0", { run }).published, JSON.stringify(out)).toBeNull();
      }
      expect(calls[0].args).toEqual(["view", "ygl-trees@0.130.0", "version", "--json"]);
    });

    it("treats E404 (both npm wordings) as not published", () => {
      cur = [1, '{\n  "error": {\n    "code": "E404"\n', "npm error code E404\nnpm error 404 No match found for version 0.132.0\n"];
      expect(npmVersionPublished("0.132.0", { run })).toMatchObject({ published: false });
      cur = [1, "", "npm ERR! code E404\nnpm ERR! 404 Not Found\n"];
      expect(npmVersionPublished("0.132.0", { run }).published).toBe(false);
    });

    it("never reports unpublished when the answer is unknown (offline, 5xx, other code, missing npm)", () => {
      const unknowns = [
        [1, "", "npm error code EAI_AGAIN\nnpm error request to https://registry.npmjs.org/ failed\n"],
        [1, "", "npm error code E503\nnpm error 503 (a /404/ appears in this text)\n"], // 404 in prose, code is E503
        [1, "", "npm error code E403\n"],
        [null, "", "", Object.assign(new Error("spawn npm ENOENT"), { code: "ENOENT" })],
      ];
      for (const u of unknowns) {
        cur = u;
        expect(npmVersionPublished("0.130.0", { run }).published, JSON.stringify(u.slice(0, 3))).toBeNull();
      }
    });

    it("passes the sanitized registry env to npm view (no raw process.env)", () => {
      calls.length = 0; cur = [0, '"0.130.0"', ""];
      const env = sanitizeG8Env({ ...process.env, YGL_DB_URL: "postgres://x", npm_config_registry: "https://r.example" }, { keepNpmRegistry: true }).env;
      npmVersionPublished("0.130.0", { run, env });
      expect(calls[0].env).toBe(env);
      expect(calls[0].env.YGL_DB_URL).toBeUndefined();
    });
  });

  describe("#96 G8 preflight wiring in post-release-check.mjs", () => {
    const mkBin = (name, npmRc, npmOut, npmErr) => {
      const bin = join(dir, "g8pre-" + name, "bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, "npm"), '#!/usr/bin/env bash\n' + npmErr.map((l) => "echo " + JSON.stringify(l) + " >&2").join("\n") + "\n" + (npmOut ? "echo " + JSON.stringify(npmOut) + "\n" : "") + "exit " + npmRc + "\n");
      // git/pnpm stubs record that the script got past the preflight
      // git/pnpm stubs record that the script got past the preflight; the real install step is npm's.
      writeFileSync(join(bin, "git"), '#!/usr/bin/env bash\necho "GIT_REACHED" >> "$G8_PRE_TRACE"\necho stub >&2\nexit 1\n');
      writeFileSync(join(bin, "pnpm"), '#!/usr/bin/env bash\necho "PNPM_REACHED" >> "$G8_PRE_TRACE"\nexit 1\n');
      for (const tool of ["npm", "git", "pnpm"]) chmodSync(join(bin, tool), 0o755);
      return bin;
    };
    const tmpRoot = join(dir, "g8pre-tmp");
    mkdirSync(tmpRoot, { recursive: true });
    const workDirs = () => { try { return readdirSync(tmpRoot).filter((n) => n.startsWith("ygl-post-release-")); } catch { return []; } };

    it("unpublished version: rc 1, one clear line, no clone, no WORK dir, no receipt overwrite", () => {
      const bin = mkBin("e404", 1, "", ["npm error code E404", "npm error 404 No match found for version 9.9.9"]);
      const trace = join(dir, "g8pre-e404.trace"); const receipt = join(dir, "g8pre-e404.json");
      const env = { ...sanitizeG8Env(process.env).env, PATH: bin + ":" + process.env.PATH, TMPDIR: tmpRoot, G8_PRE_TRACE: trace };
      const r = spawnSync(process.execPath, [G8_SCRIPT, "9.9.9", "--record", receipt], { env, encoding: "utf8", timeout: 20_000 });
      expect(r.status, r.stderr).toBe(1);
      expect(r.stderr).toMatch(/ygl-trees@9\.9\.9 is not published to npm \(E404\)/);
      expect(r.stderr).toMatch(/Publish ygl-trees@9\.9\.9 first/);
      expect(existsSync(trace)).toBe(false); // git/pnpm never ran
      expect(workDirs()).toEqual([]); // stopped before mkdtemp
      expect(existsSync(receipt)).toBe(false); // nothing to record: no step ran
      expect(r.stdout).toBe(""); // --json-ish stdout stays pure: no partial record
    });

    it("published version: no preflight noise, the run proceeds to the real steps", () => {
      const bin = mkBin("pub", 0, '"0.130.0"', ["npm warn config"]);
      const trace = join(dir, "g8pre-pub.trace");
      const env = { ...sanitizeG8Env(process.env).env, PATH: bin + ":" + process.env.PATH, TMPDIR: tmpRoot, G8_PRE_TRACE: trace };
      const r = spawnSync(process.execPath, [G8_SCRIPT, "0.130.0"], { env, encoding: "utf8", timeout: 20_000 });
      expect(r.stderr).not.toMatch(/preflight|not published/);
      expect(r.stderr).not.toMatch(/G8: ygl-trees@0\.130\.0 is not published/);
      // It reached the existing pipeline (stub npm install then fails, as before this change).
      expect(r.stderr).toMatch(/3 step\(s\) failed/);
      expect(r.status).toBe(1);
    });

    it("unknown registry answer: preflight is skipped and the run is NOT refused", () => {
      const bin = mkBin("down", 1, "", ["npm error code EAI_AGAIN", "npm error request to https://registry.npmjs.org/ failed"]);
      const trace = join(dir, "g8pre-down.trace");
      const env = { ...sanitizeG8Env(process.env).env, PATH: bin + ":" + process.env.PATH, TMPDIR: tmpRoot, G8_PRE_TRACE: trace };
      const r = spawnSync(process.execPath, [G8_SCRIPT, "0.130.0"], { env, encoding: "utf8", timeout: 20_000 });
      expect(r.stderr).toMatch(/preflight skipped .*EAI_AGAIN|preflight skipped/);
      expect(r.stderr).not.toMatch(/is not published/);
      expect(r.status).toBe(1); // fails later in npm-bootstrap with the real error, as before
      expect(r.stderr).toMatch(/3 step\(s\) failed/);
    });
  });

  it("#96 G8 helpers validate bare SemVer, assert exact npm/tag package versions, and write receipts atomically", () => {
    for (const okVer of ["0.130.0", "1.2.3", "0.131.0-rc.1", "2.0.0-alpha.0"]) {
      expect(isValidReleaseVersion(okVer), okVer).toBe(true);
    }
    for (const badVer of ["", "v0.130.0", "latest", "^0.130.0", "01.2.3", "0.130", "0.130.0+meta", "0.130.0-01"]) {
      expect(isValidReleaseVersion(badVer), badVer).toBe(false);
    }

    const okPkg = join(dir, "pkg-ok");
    mkdirSync(okPkg, { recursive: true });
    writeFileSync(join(okPkg, "package.json"), JSON.stringify({ name: "ygl-trees", version: "0.131.0" }));
    expect(assertPackageVersion(okPkg, "0.131.0")).toEqual({ name: "ygl-trees", version: "0.131.0" });
    expect(() => assertPackageVersion(okPkg, "0.130.0")).toThrow(/package version mismatch/);

    const wrongNamePkg = join(dir, "pkg-wrong-name");
    mkdirSync(wrongNamePkg, { recursive: true });
    writeFileSync(join(wrongNamePkg, "package.json"), JSON.stringify({ name: "other-pkg", version: "0.131.0" }));
    expect(() => assertPackageVersion(wrongNamePkg, "0.131.0")).toThrow(/package version mismatch/);
    expect(() => assertPackageVersion(join(dir, "pkg-missing"), "0.131.0")).toThrow(/cannot read/);

    const recDir = join(dir, "atomic-receipts");
    const recPath = join(recDir, "g8.json");
    writeReceiptAtomic(recPath, '{"rc":0}\n');
    expect(readFileSync(recPath, "utf8")).toBe('{"rc":0}\n');
    writeReceiptAtomic(recPath, '{"rc":1}\n');
    expect(readFileSync(recPath, "utf8")).toBe('{"rc":1}\n');
    expect(readdirSync(recDir)).toEqual(["g8.json"]);

    // Atomic write fails cleanly when target path is a directory, leaving no temp debris.
    const dirTarget = join(recDir, "as-dir");
    mkdirSync(dirTarget, { recursive: true });
    expect(() => writeReceiptAtomic(dirTarget, '{"rc":0}\n')).toThrow();
    expect(readdirSync(recDir).sort()).toEqual(["as-dir", "g8.json"]);

    const src = readFileSync(G8_SCRIPT, "utf8");
    expect(src).toContain("isValidReleaseVersion(");
    expect(src).toContain("assertPackageVersion(");
    expect(src).toContain("writeReceiptAtomic(");
    expect(src).toContain("tag_commit:");
    expect(src).toContain("npm_bin_sha256:");
    expect(src).toContain("tag_bin_sha256:");
  });
});
