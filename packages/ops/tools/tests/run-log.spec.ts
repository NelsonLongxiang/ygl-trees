/**
 * #178: G8 ran the tag-clone `pnpm test` with stdout/stderr on a log fd opened
 * with "a". On Windows that O_APPEND handle rejects MSYS-bash builtin writes
 * silently (rc 1), so demo.sh's first `echo` under `set -e` ended an all-green
 * chain with rc 1. The handle G8 uses must accept a bash builtin write.
 * (On POSIX "a" works too; the red case only exists on the Windows release box.)
 */
import { describe, it, expect, afterAll } from "vitest";
import { execFile, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { assertPackageVersion, hashFileSha256, isValidReleaseVersion, needsCmdShim, confirmedReleaseRegistry, npmVersionPublished, openLog, sanitizeG8Env, writeReceiptAtomic } from "../../../../scripts/lib/run-log.mjs";

const REPO = resolve(__dirname, "../../../..");
const BIN = join(REPO, "dist/bundle/bin.cjs");
const G8_SCRIPT = join(REPO, "scripts/post-release-check.mjs");
const bash = process.platform === "win32" ? process.env.GIT_BASH || "C:\\Program Files\\Git\\bin\\bash.exe" : "/bin/bash";
mkdirSync(join(REPO, "tmp"), { recursive: true });
const dir = mkdtempSync(join(REPO, "tmp", "ygl-run-log-"));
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

  describe("#96 G8 npm preflight", () => {
    it("checks the exact version and uses the Windows npm shim when required", () => {
      const env = { npm_config_registry: "https://registry.example" };
      for (const platform of ["linux", "win32"]) {
        const run = (cmd, args, opts) => {
          const view = ["view", "ygl-trees@0.130.0", "version", "--json"];
          expect(cmd).toBe(platform === "win32" ? "cmd" : "npm");
          expect(args).toEqual(platform === "win32" ? ["/c", "npm", ...view] : view);
          expect(opts.env).toBe(env);
          expect(opts.cwd).toBe(dir);
          return { status: 0, stdout: JSON.stringify("0.130.0") };
        };
        expect(npmVersionPublished("0.130.0", { run, env, cwd: dir, platform })).toBe(true);
      }
    });

    it("reports the registry origin without userinfo, path, query or fragment", () => {
      const run = (_cmd, args, opts) => {
        expect(args.slice(-3)).toEqual(["config", "get", "registry"]);
        expect(opts.cwd).toBe(dir);
        return { status: 0, stdout: "https://user:fixture-token@registry.example:9443/private-path/\n" };
      };
      expect(confirmedReleaseRegistry("https://registry.example:9443/private-path", { run, cwd: dir })).toBe("https://registry.example:9443");
      for (const suffix of ["?key=fixture-key", "#fragment"]) {
        expect(confirmedReleaseRegistry("https://registry.example/release", { run: () => ({ status: 0, stdout: "https://registry.example/release" + suffix }), cwd: dir })).toBeNull();
      }
    });

    it("short-circuits only for the requested version's E404", () => {
      const version = "0.132.0";
      const missing = "No match found for version " + version;
      const probe = (response) => npmVersionPublished(version, { run: () => response });
      expect(probe({ status: 1, stdout: JSON.stringify({ error: { code: "E404", summary: missing } }) })).toBe(false);
      for (const prefix of ["npm error", "npm ERR!"]) {
        expect(probe({ status: 1, stderr: prefix + " code E404\n" + prefix + " 404 " + missing })).toBe(false);
      }
      for (const response of [
        { status: 1, stderr: "npm error code E404\nnpm error 404 Not Found" },
        { status: 1, stderr: "npm error code E503\nnpm error 503 request for /404/ failed" },
        { status: 1, stderr: "npm error code EAI_AGAIN" },
        { status: null, error: new Error("could not start npm") },
        { status: 0, stdout: JSON.stringify("0.130.0") },
        { status: 0, stdout: version },
      ]) expect(probe(response)).toBeNull();
    });
  });

  // These executable PATH stubs use POSIX shebangs. Windows command selection is covered above.
  describe.skipIf(process.platform === "win32")("#96 G8 preflight wiring in post-release-check.mjs", () => {
    const mkBin = (name, npmRc, npmOut, npmErr) => {
      const bin = join(dir, "g8pre-" + name, "bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, "npm"), '#!/usr/bin/env bash\nif [ "$1" = config ]; then echo https://registry.example/releases/; exit 0; fi\n' + npmErr.map((l) => "echo " + JSON.stringify(l) + " >&2").join("\n") + "\n" + (npmOut ? "echo " + JSON.stringify(npmOut) + "\n" : "") + "exit " + npmRc + "\n");
      // git/pnpm stubs record that the script got past the preflight; the real install step is npm's.
      writeFileSync(join(bin, "git"), '#!/usr/bin/env bash\necho "GIT_REACHED" >> "$G8_PRE_TRACE"\necho stub >&2\nexit 1\n');
      writeFileSync(join(bin, "pnpm"), '#!/usr/bin/env bash\necho "PNPM_REACHED" >> "$G8_PRE_TRACE"\nexit 1\n');
      for (const tool of ["npm", "git", "pnpm"]) chmodSync(join(bin, tool), 0o755);
      return bin;
    };
    const tmpRoot = join(dir, "g8pre-tmp");
    mkdirSync(tmpRoot, { recursive: true });
    const workDirs = () => { try { return readdirSync(tmpRoot).filter((n) => n.startsWith("ygl-post-release-")); } catch { return []; } };

    it.each([
      ["default public registry", undefined, "https://registry.npmjs.org/"],
      ["public registry with a configured internal source", "https://registry.example/publish/", "https://registry.npmjs.org/"],
      ["public URL explicitly named", "https://registry.npmjs.org/", "https://registry.npmjs.org/"],
      ["different registry path on the same host", "https://registry.example/publish/", "https://registry.example/mirror/"],
    ])("falls through to bootstrap for %s despite exact E404", (name, expected, effective) => {
      const bin = mkBin("unconfirmed-" + name, 1, "", []);
      writeFileSync(join(bin, "npm"), [
        '#!/usr/bin/env bash',
        'if [ "$1" = config ]; then printf "%s\n" "$G8_FIXTURE_REGISTRY"; exit 0; fi',
        'echo "npm error code E404" >&2',
        'echo "npm error 404 No match found for version 0.132.0" >&2',
        'exit 1',
      ].join("\n") + "\n");
      const trace = join(dir, "g8pre-unconfirmed-" + name + ".trace");
      const receipt = join(dir, "g8pre-unconfirmed-" + name + ".json");
      const unconfirmedTmp = join(dir, "unconfirmed-work-" + name);
      mkdirSync(unconfirmedTmp);
      const env = { ...sanitizeG8Env(process.env).env, PATH: bin + ":" + process.env.PATH, TMPDIR: unconfirmedTmp,
        G8_PRE_TRACE: trace, G8_FIXTURE_REGISTRY: effective, YGL_G8_RELEASE_REGISTRY: expected };
      const r = spawnSync(process.execPath, [G8_SCRIPT, "0.132.0", "--record", receipt], { env, encoding: "utf8", timeout: 20_000 });
      expect(r.status, r.stderr).toBe(1);
      expect(r.stderr).toContain("preflight skipped");
      expect(existsSync(trace)).toBe(true);
      expect(readFileSync(receipt, "utf8")).toBe(r.stdout);
      expect(JSON.parse(r.stdout).steps.map(s => s.step)).toEqual(["npm-bootstrap", "tag-clone-test", "verify-meta"]);
    });

    it("unpublished version: replaces stale success receipt and cleans up before clone", () => {
      const bin = mkBin("e404", 1, "", ["npm error code E404", "npm error 404 No match found for version 9.9.9"]);
      const trace = join(dir, "g8pre-e404.trace");
      const receipt = join(dir, "g8pre-e404.json");
      writeFileSync(receipt, '{"rc":0}\n');
      const env = { ...sanitizeG8Env(process.env).env, PATH: bin + ":" + process.env.PATH, TMPDIR: tmpRoot, G8_PRE_TRACE: trace, YGL_DB_URL: "fixture", YGL_G8_RELEASE_REGISTRY: "https://registry.example/releases/" };
      const r = spawnSync(process.execPath, [G8_SCRIPT, "9.9.9", "--record", receipt], { env, encoding: "utf8", timeout: 20_000 });
      expect(r.status, r.stderr).toBe(1);
      expect(r.stderr).toContain("ygl-trees@9.9.9 is not available in the npm registry (E404; npm user/global/default configuration, origin https://registry.example)");
      expect(existsSync(trace)).toBe(false);
      expect(workDirs()).toEqual([]);
      expect(readFileSync(receipt, "utf8")).toBe(r.stdout);
      expect(JSON.parse(r.stdout)).toMatchObject({ rc: 1, work_dir: null, env_dropped: ["YGL_DB_URL", "YGL_G8_RELEASE_REGISTRY"], steps: [{ step: "npm-version-preflight", status: "fail" }] });
    });

    it("includes the receipt write error in JSON and stderr on the preflight exit", () => {
      const bin = mkBin("record-error", 1, "", []);
      writeFileSync(join(bin, "npm"), [
        '#!/usr/bin/env bash',
        'if [ "$1" = config ]; then',
        '  echo "https://fixture-user:fixture-secret@registry.example/private-path/"',
        '  exit 0',
        'fi',
        'echo "npm error code E404" >&2',
        'echo "npm error 404 No match found for version 9.9.9" >&2',
        'exit 1',
      ].join("\n") + "\n");
      const trace = join(dir, "g8pre-record-error.trace");
      const receipt = join(dir, "g8pre-record-directory");
      mkdirSync(receipt);
      const env = { ...sanitizeG8Env(process.env).env, PATH: bin + ":" + process.env.PATH, TMPDIR: tmpRoot,
        G8_PRE_TRACE: trace, npm_config_registry: "https://registry.example/private-path/",
        YGL_G8_RELEASE_REGISTRY: "https://registry.example/private-path/" };
      const r = spawnSync(process.execPath, [G8_SCRIPT, "9.9.9", "--record", receipt], { env, encoding: "utf8", timeout: 20_000 });
      expect(r.status, r.stderr).toBe(1);
      const result = JSON.parse(r.stdout);
      expect(result).toMatchObject({ rc: 1, work_dir: null, record_error: expect.stringMatching(/rename/) });
      expect(r.stderr).toContain(result.record_error);
      expect(r.stdout).toContain("npm_config_registry, origin https://registry.example");
      expect(r.stdout + r.stderr).not.toMatch(/fixture-user|fixture-secret|private-path|fixture-query/);
      expect(existsSync(trace)).toBe(false);
      expect(workDirs()).toEqual([]);
      expect(readdirSync(dir).filter(name => name.startsWith("g8pre-record-directory"))).toEqual(["g8pre-record-directory"]);
    });

    it("real npm uses one registry for view and install despite the caller project .npmrc", async () => {
      const bin = mkBin("registry", 1, "", []);
      const caller = join(dir, "registry-caller");
      mkdirSync(caller);
      writeFileSync(join(caller, "package.json"), '{"name":"caller-fixture","private":true}');
      const userconfig = join(dir, "fixture-user.npmrc");
      const globalconfig = join(dir, "fixture-global.npmrc");
      writeFileSync(globalconfig, "");
      writeFileSync(join(bin, "npm"), '#!/usr/bin/env bash\nexport PATH="' + '$' + '{PATH#*:}"\nexec npm --userconfig "$G8_FIXTURE_USERCONF" --globalconfig "$G8_FIXTURE_GLOBALCONF" "$@"\n');
      const requests: string[] = [];
      const version = "0.132.0";
      let url: string;
      const server = createServer((req, res) => {
        const path = req.url ?? "";
        requests.push(path);
        if (path.endsWith("/ygl-trees")) {
          const v = path.startsWith("/user/") ? version : "0.130.0";
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ name: "ygl-trees", "dist-tags": { latest: v }, versions: {
            [v]: { name: "ygl-trees", version: v, dist: { tarball: url + "/user/fixture.tgz" } },
          } }));
        } else {
          res.writeHead(404);
          res.end();
        }
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      try {
        const addr = server.address();
        if (!addr || typeof addr === "string") throw new Error("registry did not bind a TCP port");
        url = "http://127.0.0.1:" + addr.port;
        writeFileSync(join(caller, ".npmrc"), "registry=" + url + "/project/\n");
        writeFileSync(userconfig, "registry=" + url + "/user/\nfetch-retries=0\ncache=" + join(dir, "registry-cache") + "\n");
        const env = { ...sanitizeG8Env(process.env).env, PATH: bin + ":" + process.env.PATH, TMPDIR: tmpRoot,
          G8_FIXTURE_USERCONF: userconfig, G8_FIXTURE_GLOBALCONF: globalconfig, G8_PRE_TRACE: join(dir, "g8pre-registry.trace"),
          YGL_G8_RELEASE_REGISTRY: url + "/user/" };
        const result = await new Promise<{ stdout: string; stderr: string }>((resolve) => {
          execFile(process.execPath, [G8_SCRIPT, version], { cwd: caller, env, timeout: 15_000 },
            (_err, stdout, stderr) => resolve({ stdout, stderr }));
        });
        expect(requests).not.toContain("/project/ygl-trees");
        expect(requests).toContain("/user/ygl-trees");
        expect(requests).toContain("/user/fixture.tgz");
        expect(result.stderr).not.toContain("preflight skipped");
        expect(JSON.parse(result.stdout).steps[0].step).toBe("npm-bootstrap");
      } finally {
        await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
      }
    }, 20_000);

    it("keeps complete child output and diagnostic paths when bootstrap fails", () => {
      const firstError = "fixture: beginning of npm stderr";
      const middleError = "x".repeat(1024);
      const lastOutput = "fixture: end of npm stdout";
      const bin = mkBin("failure-log", 7, lastOutput, [firstError, middleError]);
      const trace = join(dir, "g8pre-failure-log.trace");
      const receipt = join(dir, "g8pre-failure-log.json");
      const workRoot = join(dir, "failure-log-work");
      mkdirSync(workRoot);
      const env = { ...sanitizeG8Env(process.env).env, PATH: bin + ":" + process.env.PATH, TMPDIR: workRoot,
        G8_PRE_TRACE: trace };
      const r = spawnSync(process.execPath, [G8_SCRIPT, "0.130.0", "--record", receipt], { env, encoding: "utf8", timeout: 20_000 });
      expect(r.error).toBeUndefined();
      expect(r.status, r.stderr).toBe(1);
      expect(readFileSync(receipt, "utf8")).toBe(r.stdout);
      const record = JSON.parse(r.stdout);
      expect(record).toMatchObject({ gate: "G8", version: "0.130.0", rc: 1 });
      expect(record.logs_dir).toBe(join(record.work_dir, "logs"));
      expect(record.diagnostics).toBe(join(record.work_dir, "diagnostics.json"));
      expect(existsSync(record.work_dir)).toBe(true);
      const logPath = join(record.logs_dir, "npm-install.log");
      expect(record.steps[0]).toMatchObject({ step: "npm-bootstrap", status: "fail",
        detail: expect.stringContaining("rc=7"), logs: [logPath] });
      expect(record.steps[0].tail).toContain(lastOutput);
      expect(record.steps[0].tail).not.toContain(firstError);
      const log = readFileSync(logPath, "utf8");
      expect(log).toBe([firstError, middleError, lastOutput, ""].join("\n"));
      const diagnostics = JSON.parse(readFileSync(record.diagnostics, "utf8"));
      expect(diagnostics).toMatchObject({ work: record.work_dir, work_exists: true,
        logs: expect.arrayContaining(["npm-install.log:" + Buffer.byteLength(log)]) });
    });

    it("published version: no preflight noise, the run proceeds to the real steps", () => {
      const bin = mkBin("pub", 0, '"0.130.0"', ["npm warn config"]);
      const trace = join(dir, "g8pre-pub.trace");
      const env = { ...sanitizeG8Env(process.env).env, PATH: bin + ":" + process.env.PATH, TMPDIR: tmpRoot, G8_PRE_TRACE: trace, YGL_G8_RELEASE_REGISTRY: "https://registry.example/releases/" };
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
      const env = { ...sanitizeG8Env(process.env).env, PATH: bin + ":" + process.env.PATH, TMPDIR: tmpRoot, G8_PRE_TRACE: trace, YGL_G8_RELEASE_REGISTRY: "https://registry.example/releases/" };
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
