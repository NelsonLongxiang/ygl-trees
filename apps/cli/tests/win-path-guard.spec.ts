import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
// @ts-ignore — .mjs gate script in scripts/
import {
  DEFAULT_MAX_SAFE_ROOT_LEN,
  DEFAULT_VITEST_REL_BUDGET,
  WIN_MAX_PATH,
  evaluateWinClonePath,
  formatWinPathAdvice,
  measureVitestMaxRelLen,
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

describe("#178 Windows clone-root MAX_PATH guard", () => {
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

  it("enforces the exact 260-char boundary on win32 (95-char root passes; 96-char root fails without LongPathsEnabled)", () => {
    const exactOkRoot = "C:\\" + "a".repeat(DEFAULT_MAX_SAFE_ROOT_LEN - 3);
    expect(exactOkRoot.length).toBe(DEFAULT_MAX_SAFE_ROOT_LEN);
    const passRes = evaluateWinClonePath({ root: exactOkRoot, platform: "win32", longPathsEnabled: false });
    expect(passRes).toMatchObject({ ok: true, reason: "within_max_path", projected_max_path: WIN_MAX_PATH });

    const tooDeepRoot = "C:\\" + "a".repeat(DEFAULT_MAX_SAFE_ROOT_LEN - 2);
    expect(tooDeepRoot.length).toBe(DEFAULT_MAX_SAFE_ROOT_LEN + 1);
    const failDisabled = evaluateWinClonePath({ root: tooDeepRoot, platform: "win32", longPathsEnabled: false });
    expect(failDisabled).toMatchObject({ ok: false, reason: "win_max_path_exceeded", projected_max_path: WIN_MAX_PATH + 1 });

    // Unknown/unreadable LongPathsEnabled fails closed on deep Windows roots.
    const failUnknown = evaluateWinClonePath({ root: tooDeepRoot, platform: "win32", longPathsEnabled: null });
    expect(failUnknown).toMatchObject({ ok: false, reason: "win_max_path_exceeded" });

    // Actionable diagnostic names short root, LongPathsEnabled, #module-evaluator, and confirms read-only behavior.
    const msg = formatWinPathAdvice(failDisabled);
    expect(msg).toContain("LongPathsEnabled");
    expect(msg).toContain("#module-evaluator");
    expect(msg).toContain("shorter root");
    expect(msg).toContain("NOT modified");
  });

  it("allows deep win32 clone roots when LongPathsEnabled=1 or explicit YGL_ALLOW_LONG_WIN_PATH=1 bypass is set", () => {
    const deepWin = "C:\\Users\\Developer\\Documents\\workspace\\nested\\deep\\ygl-trees\\.worktrees\\0123456789abcdef0123456789abcdef";
    expect(deepWin.length).toBeGreaterThan(DEFAULT_MAX_SAFE_ROOT_LEN);

    const cliFail = runGuard(["--platform", "win32", "--root", deepWin, "--long-paths", "0"]);
    expect(cliFail.status).toBe(1);
    expect(cliFail.stderr).toContain("LongPathsEnabled");
    expect(cliFail.stderr).toContain("#module-evaluator");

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

  it("parses Windows reg query LongPathsEnabled output accurately and fails closed on unreadable values", () => {
    expect(parseLongPathsRegOutput("HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\FileSystem\r\n    LongPathsEnabled    REG_DWORD    0x1\r\n")).toBe(true);
    expect(parseLongPathsRegOutput("    LongPathsEnabled    REG_DWORD    0x00000001\n")).toBe(true);
    expect(parseLongPathsRegOutput("    LongPathsEnabled    REG_DWORD    0x0\r\n")).toBe(false);
    expect(parseLongPathsRegOutput("ERROR: The system was unable to find the specified registry key or value.")).toBeNull();
    expect(parseLongPathsRegOutput("")).toBeNull();
  });

  it("expands vitest relative budget dynamically when installed node_modules/.pnpm has a deeper vitest path", () => {
    mkdirSync(join(REPO, "tmp"), { recursive: true });
    const scratch = mkdtempSync(join(REPO, "tmp/win-path-budget-"));
    cleanups.push(scratch);
    const deepSubdir = join(
      scratch,
      "node_modules",
      ".pnpm",
      "vitest@5.9.9_" + "p".repeat(120),
      "node_modules",
      "vitest",
      "dist",
      "chunks"
    );
    mkdirSync(deepSubdir, { recursive: true });
    writeFileSync(join(deepSubdir, "module-evaluator.chunk.js"), "");
    const measured = measureVitestMaxRelLen(scratch);
    expect(measured).toBeGreaterThan(DEFAULT_VITEST_REL_BUDGET);

    const evalRes = evaluateWinClonePath({
      root: "C:\\work\\ygl-trees\\sub\\" + "x".repeat(55),
      platform: "win32",
      longPathsEnabled: false,
      measuredVitestRelLen: measured,
    });
    expect(evalRes.ok).toBe(false);
    expect(evalRes.vitest_rel_budget).toBe(measured + 1);
  });

  it("wires scripts/check-win-path.mjs into both pnpm:devPreinstall (not npm preinstall) and .githooks/pre-push", () => {
    const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
    expect(pkg.scripts["pnpm:devPreinstall"]).toBe("node scripts/check-win-path.mjs");
    expect(pkg.scripts["gate:win-path"]).toBe("node scripts/check-win-path.mjs");
    // Published npm tarballs exclude scripts/; npm's generic preinstall must NOT reference scripts/.
    expect(pkg.scripts.preinstall).toBeUndefined();

    const hook = readFileSync(join(REPO, ".githooks", "pre-push"), "utf8");
    expect(hook).toContain("node scripts/check-win-path.mjs");
  });
});
