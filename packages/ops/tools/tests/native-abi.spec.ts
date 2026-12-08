/**
 * #430: Actionable startup hint for `better-sqlite3` `NODE_MODULE_VERSION` ABI mismatch
 * and DB-free `native-abi` check in `ygl-trees doctor`.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  NATIVE_ABI_MISMATCH_CODE,
  checkNativeAbi,
  formatNativeAbiError,
  parseNodeModuleVersionError,
  resolveYglInstallDir,
  wrapNativeAbiError,
} from "../../../core/database/src/native-abi";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");
const HAS_BIN = existsSync(BIN) && spawnSync(process.execPath, [BIN, "--version"], { encoding: "utf8" }).status === 0;

const NODE22_ON_24_ERR = new Error(
  "The module '/opt/ygl-trees/node_modules/better-sqlite3/build/Release/better_sqlite3.node'\n" +
  "was compiled against a different Node.js version using\n" +
  "NODE_MODULE_VERSION 127. This version of Node.js requires\n" +
  "NODE_MODULE_VERSION 137. Please try re-compiling or re-installing\n" +
  "the module (for instance, using `npm rebuild` or `npm install`).",
);

const NODE26_ON_24_ERR = new Error(
  "The module '/opt/ygl-trees/node_modules/better-sqlite3/build/Release/better_sqlite3.node' " +
  "was compiled against a different Node.js version using NODE_MODULE_VERSION 147. " +
  "This version of Node.js requires NODE_MODULE_VERSION 137.",
);

describe("#430 native-abi diagnostics (unit)", () => {
  it("parses multi-line and single-line NODE_MODULE_VERSION errors (and cause chains), ignores unrelated errors", () => {
    expect(parseNodeModuleVersionError(NODE22_ON_24_ERR)).toEqual({ compiledAbi: "127", requiredAbi: "137" });
    expect(parseNodeModuleVersionError(NODE26_ON_24_ERR)).toEqual({ compiledAbi: "147", requiredAbi: "137" });
    expect(parseNodeModuleVersionError(new Error("outer wrapper", { cause: NODE22_ON_24_ERR }))).toEqual({ compiledAbi: "127", requiredAbi: "137" });
    expect(parseNodeModuleVersionError(new Error("SQLITE_CANTOPEN: unable to open database file"))).toBeNull();
    expect(formatNativeAbiError(new Error("ENOENT: no such file"))).toBeNull();
  });

  it("formats actionable hint with current node version, runtime ABI, compiled ABI, install dir, and npm rebuild command", () => {
    const msg = formatNativeAbiError(NODE22_ON_24_ERR, {
      nodeVersion: "v24.21.0",
      runtimeAbi: "137",
      installDir: "/opt/ygl-trees",
    });
    expect(msg).toBeTruthy();
    expect(msg).toContain("v24.21.0");
    expect(msg).toContain("NODE_MODULE_VERSION 137");
    expect(msg).toContain("NODE_MODULE_VERSION 127");
    expect(msg).toContain('cd "/opt/ygl-trees" && npm rebuild better-sqlite3');
    expect(msg).not.toContain("Please try re-compiling");

    const wrapped = wrapNativeAbiError(NODE26_ON_24_ERR, { nodeVersion: "v24.21.0", runtimeAbi: "137", installDir: "/opt/ygl-trees" }) as any;
    expect(wrapped.code).toBe(NATIVE_ABI_MISMATCH_CODE);
    expect(wrapped.cause).toBe(NODE26_ON_24_ERR);
    expect(formatNativeAbiError(wrapped)).toBe(wrapped.message);
  });

  it("checkNativeAbi reports pass when probe succeeds and fail with actionable rebuild hint on ABI mismatch", () => {
    const ok = checkNativeAbi({ probe: () => {}, nodeVersion: "v24.22.1", runtimeAbi: "137" });
    expect(ok).toEqual({
      name: "native-abi",
      status: "pass",
      detail: "better-sqlite3 matches Node v24.22.1 (NODE_MODULE_VERSION 137)",
    });

    const bad = checkNativeAbi({
      probe: () => { throw NODE22_ON_24_ERR; },
      nodeVersion: "v24.22.1",
      runtimeAbi: "137",
      installDir: "/srv/ygl-trees",
    });
    expect(bad.name).toBe("native-abi");
    expect(bad.status).toBe("fail");
    expect(bad.detail).toContain("v24.22.1");
    expect(bad.detail).toContain("NODE_MODULE_VERSION 137");
    expect(bad.detail).toContain("NODE_MODULE_VERSION 127");
    expect(bad.detail).toContain('cd "/srv/ygl-trees" && npm rebuild better-sqlite3');

    expect(resolveYglInstallDir(__dirname)).toBe(ROOT);
  });
});

describe.skipIf(!HAS_BIN)("#430 native-abi CLI startup & DB-free doctor (real bundle)", () => {
  let dir = "";
  let preloadHook = "";

  function cli(args: string[], opts: { home: string; preload?: boolean; extraEnv?: Record<string, string> }) {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const k of ["YGL_DB_URL", "YGL_PG_URL", "YGL_PROJECT", "NODE_OPTIONS"]) delete env[k];
    const nodeArgs = opts.preload ? ["--require", preloadHook, BIN, ...args] : [BIN, ...args];
    const r = spawnSync(process.execPath, nodeArgs, {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 30_000,
      env: { ...env, YGL_HOME: opts.home, YGL_SESSION: "abi-spec", YGL_NO_UPDATE_CHECK: "1", ...opts.extraEnv },
    });
    return { rc: r.status ?? -1, out: r.stdout || "", err: r.stderr || "", raw: (r.stdout || "") + (r.stderr || "") };
  }

  beforeAll(() => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    dir = mkdtempSync(join(ROOT, "tmp/native-abi-spec-"));
    // Test-only preload simulating better-sqlite3 compiled for Node 22 (ABI 127) loaded on current Node
    preloadHook = join(dir, "mock-abi-mismatch.cjs");
    writeFileSync(
      preloadHook,
      [
        'const Module = require("node:module");',
        "const origLoad = Module._load;",
        'Module._load = function(request, parent, isMain) {',
        '  if (request === "better-sqlite3") {',
        "    return function MockMismatchDb() {",
        '      throw new Error("The module \'/mock/better_sqlite3.node\'\\nwas compiled against a different Node.js version using\\nNODE_MODULE_VERSION 127. This version of Node.js requires\\nNODE_MODULE_VERSION " + process.versions.modules + ". Please try re-compiling or re-installing the module.");',
        "    };",
        "  }",
        "  return origLoad.apply(this, arguments);",
        "};",
      ].join("\n"),
    );
  });

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("doctor --json runs without any database (empty YGL_HOME), reports native-abi pass, and creates zero files", () => {
    const emptyHome = join(dir, "empty-home");
    const r = cli(["doctor", "--json"], { home: emptyHome });
    expect(r.rc, r.raw).toBe(0);
    const checks = JSON.parse(r.out);
    expect(Array.isArray(checks)).toBe(true);
    const abi = checks.find((c: any) => c.name === "native-abi");
    expect(abi).toMatchObject({ name: "native-abi", status: "pass" });
    expect(abi.detail).toContain(process.version);
    expect(abi.detail).toContain(`NODE_MODULE_VERSION ${process.versions.modules}`);
    expect(checks.find((c: any) => c.name === "workspace_db")?.status).toBe("warn");
    expect(existsSync(emptyHome)).toBe(false);
  });

  it("doctor --json on an initialized SQLite workspace includes native-abi pass", () => {
    const ws = join(dir, "init-ws");
    expect(cli(["db", "init", "--json"], { home: ws }).rc).toBe(0);
    const r = cli(["doctor", "--json"], { home: ws });
    expect(r.rc, r.raw).toBe(0);
    const checks = JSON.parse(r.out);
    const abi = checks.find((c: any) => c.name === "native-abi");
    expect(abi).toMatchObject({ name: "native-abi", status: "pass" });
    expect(abi.detail).toContain(`NODE_MODULE_VERSION ${process.versions.modules}`);
  });

  it("startup commands replace raw NODE_MODULE_VERSION error with actionable hint (db init + existing workspace)", () => {
    // 1. Cold start (`db init`) with ABI mismatch
    const coldHome = join(dir, "cold-abi");
    const rInit = cli(["db", "init", "--json"], { home: coldHome, preload: true });
    expect(rInit.rc, rInit.raw).toBe(1);
    const initJson = JSON.parse(rInit.out);
    expect(initJson.error).toContain(process.version);
    expect(initJson.error).toContain(`NODE_MODULE_VERSION ${process.versions.modules}`);
    expect(initJson.error).toContain("NODE_MODULE_VERSION 127");
    expect(initJson.error).toContain("npm rebuild better-sqlite3");
    expect(initJson.error).not.toContain("Please try re-compiling");
    expect(initJson.error).not.toContain("cannot open database");

    // 2. Existing workspace (`kb list`) opened after Node upgrade
    const existingWs = join(dir, "existing-abi");
    expect(cli(["db", "init", "--json"], { home: existingWs }).rc).toBe(0);
    const rList = cli(["kb", "list", "--json"], { home: existingWs, preload: true });
    expect(rList.rc, rList.raw).toBe(1);
    const listJson = JSON.parse(rList.out);
    expect(listJson.error).toContain("NODE_MODULE_VERSION 127");
    expect(listJson.error).toContain("npm rebuild better-sqlite3");
    expect(listJson.error).not.toContain("cannot open database");
  });

  it("doctor --json reports native-abi fail with actionable hint under ABI mismatch (both without DB and with existing DB)", () => {
    // 1. Without DB
    const noDbHome = join(dir, "doctor-abi-nodb");
    const rNoDb = cli(["doctor", "--json"], { home: noDbHome, preload: true });
    expect(rNoDb.rc, rNoDb.raw).toBe(1);
    const noDbChecks = JSON.parse(rNoDb.out);
    const noDbAbi = noDbChecks.find((c: any) => c.name === "native-abi");
    expect(noDbAbi).toMatchObject({ name: "native-abi", status: "fail" });
    expect(noDbAbi.detail).toContain(process.version);
    expect(noDbAbi.detail).toContain("NODE_MODULE_VERSION 127");
    expect(noDbAbi.detail).toContain("npm rebuild better-sqlite3");
    expect(existsSync(noDbHome)).toBe(false);

    // 2. With existing DB (bootApp fails with NODE_MODULE_VERSION -> falls back to DB-free doctor)
    const withDbHome = join(dir, "doctor-abi-withdb");
    expect(cli(["db", "init", "--json"], { home: withDbHome }).rc).toBe(0);
    const rWithDb = cli(["doctor", "--json"], { home: withDbHome, preload: true });
    expect(rWithDb.rc, rWithDb.raw).toBe(1);
    const withDbChecks = JSON.parse(rWithDb.out);
    const withDbAbi = withDbChecks.find((c: any) => c.name === "native-abi");
    expect(withDbAbi).toMatchObject({ name: "native-abi", status: "fail" });
    expect(withDbAbi.detail).toContain("NODE_MODULE_VERSION 127");
    expect(withDbAbi.detail).toContain("npm rebuild better-sqlite3");
    expect(withDbChecks.find((c: any) => c.name === "workspace_db")?.status).toBe("skip");
  });

  it("doctor rejects unknown subcommands with rc=2 even when no DB exists", () => {
    const h = join(dir, "doctor-bad-sub");
    const r = cli(["doctor", "bogus", "--json"], { home: h });
    expect(r.rc, r.raw).toBe(2);
    expect(existsSync(h)).toBe(false);
  });
});
