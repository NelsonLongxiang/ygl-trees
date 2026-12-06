import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
// @ts-ignore — .mjs gate script in scripts/
import {
  DEFAULT_MAX_SAFE_ROOT_LEN,
  DEFAULT_PNPM_REL_BUDGET,
  WIN_MAX_PATH,
  WIN_MAX_USABLE_PATH,
  evaluateWinClonePath,
  formatWinPathAdvice,
  measurePnpmStoreMaxRelLen,
  parseLongPathsRegOutput,
} from "../../../scripts/check-win-path.mjs";

const REPO = resolve(__dirname, "../../..");
const SCRIPT = join(REPO, "scripts", "check-win-path.mjs");

const cleanups: string[] = [];
afterEach(() => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function runGuard(args: string[], envExtra: Record<string, string> = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: REPO,
    env: { ...process.env, YGL_ALLOW_LONG_WIN_PATH: "", ...envExtra },
    encoding: "utf8",
  });
}

describe("Preventive Windows clone-root MAX_PATH guard", () => {
  it("skips on non-win32 platforms regardless of clone root depth", () => {
    const deepUnix = "/" + "a".repeat(180) + "/ygl-trees";
    const res = evaluateWinClonePath({ root: deepUnix, platform: "darwin", longPathsEnabled: false });
    expect(res.ok).toBe(true);
    expect(res.skipped).toBe(true);
    expect(res.reason).toBe("non_win32");

    const cli = runGuard(["--json", "--platform", "linux", "--root", deepUnix, "--long-paths", "0"]);
    expect(cli.status).toBe(0);
    expect(JSON.parse(cli.stdout)).toMatchObject({ ok: true, skipped: true, reason: "non_win32" });
  });

  it("enforces the exact 259-char usable Win32 MAX_PATH boundary (trailing separator stripped; 259 passes, 260 fails)", () => {
    expect(WIN_MAX_USABLE_PATH).toBe(WIN_MAX_PATH - 1);
    const exactOkRoot = "C:\\" + "a".repeat(DEFAULT_MAX_SAFE_ROOT_LEN - 3);
    expect(exactOkRoot.length).toBe(DEFAULT_MAX_SAFE_ROOT_LEN);
    const passRes = evaluateWinClonePath({ root: exactOkRoot, platform: "win32", longPathsEnabled: false });
    expect(passRes).toMatchObject({ ok: true, reason: "within_max_path", projected_max_path: WIN_MAX_USABLE_PATH });

    // Trailing separator is stripped before measuring root length (kills no-strip mutation).
    const withTrailingSep = evaluateWinClonePath({ root: `${exactOkRoot}\\`, platform: "win32", longPathsEnabled: false });
    expect(withTrailingSep).toMatchObject({
      ok: true,
      root_len: DEFAULT_MAX_SAFE_ROOT_LEN,
      projected_max_path: WIN_MAX_USABLE_PATH,
    });

    const tooDeepRoot = "C:\\" + "a".repeat(DEFAULT_MAX_SAFE_ROOT_LEN - 2);
    expect(tooDeepRoot.length).toBe(DEFAULT_MAX_SAFE_ROOT_LEN + 1);
    const failDisabled = evaluateWinClonePath({ root: tooDeepRoot, platform: "win32", longPathsEnabled: false });
    expect(failDisabled).toMatchObject({
      ok: false,
      reason: "win_max_path_exceeded",
      projected_max_path: WIN_MAX_PATH,
    });

    // Unknown/unreadable LongPathsEnabled fails closed on deep Windows roots.
    const failUnknown = evaluateWinClonePath({ root: tooDeepRoot, platform: "win32", longPathsEnabled: null });
    expect(failUnknown).toMatchObject({ ok: false, reason: "win_max_path_exceeded" });

    // Actionable diagnostic names short root, LongPathsEnabled, read-only behavior, and does NOT make unsupported root-cause claims.
    const msg = formatWinPathAdvice(failDisabled);
    expect(msg).toContain("LongPathsEnabled");
    expect(msg).toContain("shorter root");
    expect(msg).toContain("NOT modified");
    expect(msg).not.toContain("#module-evaluator");
  });

  it("supports --warn-only (rc=0 with advice), LongPathsEnabled=1, env bypass, and rc=2 on bad flags", () => {
    const deepWin = "C:\\Users\\Developer\\Documents\\workspace\\nested\\deep\\ygl-trees\\.worktrees\\0123456789abcdef0123456789abcdef";
    expect(deepWin.length).toBeGreaterThan(DEFAULT_MAX_SAFE_ROOT_LEN);

    const cliFail = runGuard(["--platform", "win32", "--root", deepWin, "--long-paths", "0"]);
    expect(cliFail.status).toBe(1);
    expect(cliFail.stderr).toContain("LongPathsEnabled");
    expect(cliFail.stderr).not.toContain("#module-evaluator");

    // Pre-install --warn-only emits advice on stderr without blocking install (rc=0).
    const cliWarn = runGuard(["--warn-only", "--platform", "win32", "--root", deepWin, "--long-paths", "0"]);
    expect(cliWarn.status).toBe(0);
    expect(cliWarn.stderr).toContain("warning");
    expect(cliWarn.stderr).toContain("LongPathsEnabled");

    const cliWarnJson = runGuard(["--warn-only", "--json", "--platform", "win32", "--root", deepWin, "--long-paths", "0"]);
    expect(cliWarnJson.status).toBe(0);
    expect(JSON.parse(cliWarnJson.stdout)).toMatchObject({ ok: true, warned: true, reason: "win_max_path_warn" });

    const cliLongPaths = runGuard(["--json", "--platform", "win32", "--root", deepWin, "--long-paths", "1"]);
    expect(cliLongPaths.status).toBe(0);
    expect(JSON.parse(cliLongPaths.stdout)).toMatchObject({ ok: true, reason: "long_paths_enabled", long_paths_enabled: true });

    const cliBypass = runGuard(["--json", "--platform", "win32", "--root", deepWin, "--long-paths", "0"], {
      YGL_ALLOW_LONG_WIN_PATH: "1",
    });
    expect(cliBypass.status).toBe(0);
    expect(JSON.parse(cliBypass.stdout)).toMatchObject({ ok: true, reason: "env_bypass", bypass: true });

    const cliUnknownFlag = runGuard(["--nope"]);
    expect(cliUnknownFlag.status).toBe(2);
  });

  it("parses Windows reg query LongPathsEnabled strictly as hex REG_DWORD === 1 and fails closed on non-1 or unreadable values", () => {
    expect(parseLongPathsRegOutput("HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\FileSystem\r\n    LongPathsEnabled    REG_DWORD    0x1\r\n")).toBe(true);
    expect(parseLongPathsRegOutput("    LongPathsEnabled    REG_DWORD    0x00000001\n")).toBe(true);
    expect(parseLongPathsRegOutput("    LongPathsEnabled    REG_DWORD    0x0\r\n")).toBe(false);
    // Pin exact value === 1 and hex parsing: 0x2/0x10 kill `val !== 0`, and 0x1a kills base-10 parseInt("1a", 10) === 1.
    expect(parseLongPathsRegOutput("    LongPathsEnabled    REG_DWORD    0x2\r\n")).toBe(false);
    expect(parseLongPathsRegOutput("    LongPathsEnabled    REG_DWORD    0x10\r\n")).toBe(false);
    expect(parseLongPathsRegOutput("    LongPathsEnabled    REG_DWORD    0x1a\r\n")).toBe(false);
    expect(parseLongPathsRegOutput("ERROR: The system was unable to find the specified registry key or value.")).toBeNull();
    expect(parseLongPathsRegOutput("")).toBeNull();
  });

  it("measures longest relative path across all packages in node_modules/.pnpm and enforces exact 259/260 dynamic boundary", () => {
    mkdirSync(join(REPO, "tmp"), { recursive: true });
    const scratch = mkdtempSync(join(REPO, "tmp/win-path-budget-"));
    cleanups.push(scratch);
    const deepSubdir = join(
      scratch,
      "node_modules",
      ".pnpm",
      "@scope+deep-pkg@1.2.3_" + "p".repeat(120),
      "node_modules",
      "@scope",
      "deep-pkg",
      "dist"
    );
    mkdirSync(deepSubdir, { recursive: true });
    writeFileSync(join(deepSubdir, "index.d.ts.map"), "");
    const measured = measurePnpmStoreMaxRelLen(scratch);
    expect(measured).toBeGreaterThan(DEFAULT_PNPM_REL_BUDGET);

    // Exact dynamic boundary: root_len + measured + 1 === 259 passes; === 260 fails.
    const safeRootLen = WIN_MAX_USABLE_PATH - (measured + 1);
    const safeRoot = "C:\\" + "x".repeat(safeRootLen - 3);
    const okDyn = evaluateWinClonePath({
      root: safeRoot,
      platform: "win32",
      longPathsEnabled: false,
      measuredPnpmRelLen: measured,
    });
    expect(okDyn).toMatchObject({ ok: true, pnpm_rel_budget: measured + 1, projected_max_path: WIN_MAX_USABLE_PATH });

    const failDyn = evaluateWinClonePath({
      root: safeRoot + "z",
      platform: "win32",
      longPathsEnabled: false,
      measuredPnpmRelLen: measured,
    });
    expect(failDyn).toMatchObject({ ok: false, pnpm_rel_budget: measured + 1, projected_max_path: WIN_MAX_PATH });
  });

  it("wires scripts/check-win-path.mjs as non-blocking --warn-only in pnpm:devPreinstall (not npm preinstall) and hard gate in pre-push", () => {
    const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
    expect(pkg.scripts["pnpm:devPreinstall"]).toBe("node scripts/check-win-path.mjs --warn-only");
    expect(pkg.scripts["gate:win-path"]).toBe("node scripts/check-win-path.mjs");
    // Published npm tarballs exclude scripts/; npm's generic preinstall must NOT reference scripts/.
    expect(pkg.scripts.preinstall).toBeUndefined();

    const hook = readFileSync(join(REPO, ".githooks", "pre-push"), "utf8");
    expect(hook).toContain("node scripts/check-win-path.mjs");
    expect(hook).not.toContain("#module-evaluator");
  });
});
