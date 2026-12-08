import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
// @ts-ignore — .mjs gate script in scripts/
import {
  DEFAULT_MAX_SAFE_ROOT_LEN,
  DEFAULT_MAX_SAFE_VITEST_ROOT_LEN,
  DEFAULT_PNPM_REL_BUDGET,
  DEFAULT_VITEST_REL_BUDGET,
  WIN_MAX_PATH,
  WIN_MAX_USABLE_PATH,
  evaluateWinClonePath,
  formatWinPathAdvice,
  measurePnpmStoreMaxRelLen,
  measureVitestPnpmMaxRelLen,
  parseLongPathsRegOutput,
} from "../../../scripts/check-win-path.mjs";

const REPO = resolve(__dirname, "../../..");
const SCRIPT = join(REPO, "scripts", "check-win-path.mjs");

// #377 那条「97..111 roots」用例要把 scratch 垫到恰好 FIXTURE_ROOT_LEN 字符，
// 因此隐含要求仓库自身路径足够短。两处表达（padLen 下界、注释里的「约 84 字符」）
// 由这一组具名常量统一，避免将来改夹具宽度时两处漂移（PR #451 复核建议第 2 条）。
const FIXTURE_ROOT_LEN = 108; // 刻意落在 97..111 区间内
const MIN_PAD_LEN = 4; // 垫出的名字至少要有 4 个字符可读，否则夹具名无意义
// 由上面两项反推的仓库根长度上限：baseScratch = REPO + "/tmp/win-cli-XXXXXX"，
// padLen = FIXTURE_ROOT_LEN - baseScratch.length - 1，要求 padLen >= MIN_PAD_LEN。
const SCRATCH_SUFFIX_LEN = "/tmp/win-cli-XXXXXX".length;
const MAX_REPO_LEN_FOR_FIXTURE = FIXTURE_ROOT_LEN - 1 - SCRATCH_SUFFIX_LEN - MIN_PAD_LEN;
// 夹具能否成立：仓库根过长时 padLen 会不足，本条用例只能 skip（同 gates.spec 的 hasTags 口径）。
const fixtureFits = (scratchLen: number) => FIXTURE_ROOT_LEN - scratchLen - 1 >= MIN_PAD_LEN;

// #96 元测试用：记录 「#377 97..111 roots」是否因环境（仓库路径过长）跳过。
// 记录目标用例走到哪一步：skipped=因环境跳过；completed=全部断言跑完。
// completed 是关键——只看 skipped 抓不到「条件被改歪、用例走了错路径」的变异。
const padDecisions: Array<{ name: string; skipped: boolean; completed: boolean }> = [];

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

  it("#377: blocks Windows roots exceeding the vitest subpath budget (111->112 and 65 vs 165) even when LongPathsEnabled=1, while allowing --warn-only and env bypass", () => {
    expect(DEFAULT_VITEST_REL_BUDGET).toBe(148);
    expect(DEFAULT_MAX_SAFE_VITEST_ROOT_LEN).toBe(111);

    // #377 short root (65 chars): 65 + 148 = 213 <= 259 -> within_max_path
    const short65 = "F:\\" + "a".repeat(62);
    expect(short65.length).toBe(65);
    expect(evaluateWinClonePath({ root: short65, platform: "win32", longPathsEnabled: true })).toMatchObject({
      ok: true,
      reason: "within_max_path",
      projected_vitest_path: 213,
    });

    // Exact boundary with LongPathsEnabled=1: 111 chars passes (259), 112 chars fails (260)
    const ok111 = "C:\\" + "a".repeat(108);
    expect(ok111.length).toBe(111);
    expect(evaluateWinClonePath({ root: ok111, platform: "win32", longPathsEnabled: true })).toMatchObject({
      ok: true,
      reason: "long_paths_enabled",
      projected_vitest_path: WIN_MAX_USABLE_PATH,
    });

    const fail112 = "C:\\" + "a".repeat(109);
    expect(fail112.length).toBe(112);
    const res112 = evaluateWinClonePath({ root: fail112, platform: "win32", longPathsEnabled: true });
    expect(res112).toMatchObject({
      ok: false,
      reason: "win_vitest_path_exceeded",
      projected_vitest_path: WIN_MAX_PATH,
      long_paths_enabled: true,
    });
    const advice = formatWinPathAdvice(res112);
    expect(advice).toContain("#377");
    expect(advice).toContain("#module-evaluator");
    expect(advice).toContain("conservative");
    expect(advice).toContain("interval untested");
    expect(advice).toContain("did NOT prevent");
    expect(advice).toContain("<= 111 chars");

    // #377 long root (165 chars) with LongPathsEnabled=1: CLI exits 1; --warn-only exits 0 with warning; env bypass exits 0
    const long165 = "C:\\" + "w".repeat(162);
    expect(long165.length).toBe(165);
    const cliFail = runGuard(["--json", "--platform", "win32", "--root", long165, "--long-paths", "1"]);
    expect(cliFail.status).toBe(1);
    expect(JSON.parse(cliFail.stdout)).toMatchObject({
      ok: false,
      reason: "win_vitest_path_exceeded",
      projected_vitest_path: 313,
    });

    const cliWarn = runGuard(["--warn-only", "--json", "--platform", "win32", "--root", long165, "--long-paths", "1"]);
    expect(cliWarn.status).toBe(0);
    expect(JSON.parse(cliWarn.stdout)).toMatchObject({
      ok: true,
      warned: true,
      reason: "win_vitest_path_warn",
      projected_vitest_path: 313,
    });

    // Pin N8/N11: human-readable --warn-only emits the vitest-specific warning with <= 111 fix guidance (not generic MAX_PATH advice).
    const cliWarnText = runGuard(["--warn-only", "--platform", "win32", "--root", long165, "--long-paths", "1"]);
    expect(cliWarnText.status).toBe(0);
    expect(cliWarnText.stderr).toContain("vitest subpath");
    // 按行断言：root 行和 fix 行都带这串，只查「出现过」时 fix 行写错也照样通过。
    expect(cliWarnText.stderr).toMatch(/^\s*root:.*<= 111 chars/m);
    expect(cliWarnText.stderr).toMatch(/^\s*fix:.*<= 111 chars/m);
    expect(cliWarnText.stderr).not.toContain("Enable Windows Long Paths");

    const cliBypass = runGuard(["--json", "--platform", "win32", "--root", long165, "--long-paths", "1"], {
      YGL_ALLOW_LONG_WIN_PATH: "1",
    });
    expect(cliBypass.status).toBe(0);
    expect(JSON.parse(cliBypass.stdout)).toMatchObject({ ok: true, reason: "env_bypass", bypass: true });
  });

  it("#377: measureVitestPnpmMaxRelLen measures vitest/dist/chunks/index*.js only (ignores .d.ts and unrelated chunks) and enforces exact 259/260 boundary", () => {
    mkdirSync(join(REPO, "tmp"), { recursive: true });
    const scratch = mkdtempSync(join(REPO, "tmp/win-vitest-budget-"));
    cleanups.push(scratch);
    const vitestChunks = join(
      scratch,
      "node_modules",
      ".pnpm",
      "vitest@5.0.5_" + "h".repeat(80),
      "node_modules",
      "vitest",
      "dist",
      "chunks"
    );
    mkdirSync(vitestChunks, { recursive: true });
    writeFileSync(join(vitestChunks, "index.1TqnEahn.js"), "");
    writeFileSync(join(vitestChunks, "evaluatedModules.d.BxJ5omdx.d.ts"), "");
    writeFileSync(join(vitestChunks, "module-dependencies.CwNPkcV4.js"), "");
    const measured = measureVitestPnpmMaxRelLen(scratch);
    expect(measured).toBe(
      "node_modules/.pnpm/vitest@5.0.5_".length + 80 + "/node_modules/vitest/dist/chunks/index.1TqnEahn.js".length
    );
    expect(measured).toBeGreaterThan(DEFAULT_VITEST_REL_BUDGET);

    const safeRootLen = WIN_MAX_USABLE_PATH - (measured + 1);
    const safeRoot = "C:\\" + "v".repeat(safeRootLen - 3);
    expect(evaluateWinClonePath({
      root: safeRoot,
      platform: "win32",
      longPathsEnabled: true,
      measuredVitestRelLen: measured,
    })).toMatchObject({ ok: true, reason: "long_paths_enabled", projected_vitest_path: WIN_MAX_USABLE_PATH });

    expect(evaluateWinClonePath({
      root: safeRoot + "z",
      platform: "win32",
      longPathsEnabled: true,
      measuredVitestRelLen: measured,
    })).toMatchObject({ ok: false, reason: "win_vitest_path_exceeded", projected_vitest_path: WIN_MAX_PATH });

    // Measured vitest budget also feeds pnpmRelBudget when LongPathsEnabled=0.
    expect(evaluateWinClonePath({
      root: "C:\\" + "a".repeat(77),
      platform: "win32",
      longPathsEnabled: false,
      measuredVitestRelLen: 180,
    })).toMatchObject({ ok: false, reason: "win_max_path_exceeded", pnpm_rel_budget: 181, projected_max_path: 261 });
  });

  it("#377: CLI allows installed 97..111 roots despite longer non-runtime .d.ts/unrelated chunks, and blocks when index*.js itself pushes past 259", (ctx) => {
    const tmpRoot = join(REPO, "tmp");
    mkdirSync(tmpRoot, { recursive: true });
    const baseScratch = mkdtempSync(join(tmpRoot, "win-cli-"));
    cleanups.push(baseScratch);
    const TARGET_ROOT_LEN = FIXTURE_ROOT_LEN;
    const padLen = TARGET_ROOT_LEN - baseScratch.length - 1;
    // #96 既有红归因（克隆路径过长）：本例要把 scratch 垫到恰好 108 字符，前提是仓库本身位于
    // ≤ 约 84 字符的路径下。深嵌套的工单目录里 padLen 为负，被测 CLI 的 --root 语义无从构造——
    // 这是用例对「仓库在短路径」的隐含前提，与被测代码无关。同 gates.spec 的 hasTags 口径：
    // 环境不满足时显式 skip 并断言原因，不许静默绿；换短路径根克隆即恢复全测。
    if (!fixtureFits(baseScratch.length)) {
      const decision = { name: "#377 97..111 roots", skipped: true, completed: false };
      padDecisions.push(decision);
      ctx.skip(`clone root too long for the ${FIXTURE_ROOT_LEN}-char fixture: padLen=${padLen} (repo ${REPO.length} chars, limit ~${MAX_REPO_LEN_FOR_FIXTURE}; clone into a shorter path to run)`);
      return;
    }
    const decision = { name: "#377 97..111 roots", skipped: false, completed: false };
    padDecisions.push(decision);
    expect(padLen).toBeGreaterThanOrEqual(MIN_PAD_LEN);

    // Case 1: Exact locked vitest@5.0.5 layout (index.1TqnEahn.js=147, plus longer .d.ts=162 and module-dependencies.js=161).
    const installedOk = join(baseScratch, "a" + "p".repeat(padLen - 1));
    expect(installedOk.length).toBe(TARGET_ROOT_LEN);
    const lockedChunks = join(
      installedOk,
      "node_modules",
      ".pnpm",
      "vitest@5.0.5_@types+node@20.19.43_vite@6.4.4_@types+node@20.19.43_tsx@4.23.15_",
      "node_modules",
      "vitest",
      "dist",
      "chunks"
    );
    mkdirSync(lockedChunks, { recursive: true });
    writeFileSync(join(lockedChunks, "index.1TqnEahn.js"), "");
    writeFileSync(join(lockedChunks, "evaluatedModules.d.BxJ5omdx.d.ts"), "");
    writeFileSync(join(lockedChunks, "module-dependencies.CwNPkcV4.js"), "");

    const cliOk = runGuard(["--json", "--platform", "win32", "--root", installedOk, "--long-paths", "1"]);
    expect(cliOk.status).toBe(0);
    expect(JSON.parse(cliOk.stdout)).toMatchObject({
      ok: true,
      reason: "long_paths_enabled",
      root_len: TARGET_ROOT_LEN,
      vitest_rel_budget: DEFAULT_VITEST_REL_BUDGET,
      max_safe_vitest_root_len: DEFAULT_MAX_SAFE_VITEST_ROOT_LEN,
      projected_vitest_path: TARGET_ROOT_LEN + DEFAULT_VITEST_REL_BUDGET,
    });

    // Case 2: Deeper vitest@5.0.5_<long> where index.1TqnEahn.js itself is 165 chars (108 + 166 = 274 > 259).
    // Pins real CLI invocation of measureVitestPnpmMaxRelLen (kills setting measuredVitest = 0 in CLI).
    const installedDeep = join(baseScratch, "b" + "p".repeat(padLen - 1));
    expect(installedDeep.length).toBe(TARGET_ROOT_LEN);
    const deepChunks = join(
      installedDeep,
      "node_modules",
      ".pnpm",
      "vitest@5.0.5_" + "q".repeat(85),
      "node_modules",
      "vitest",
      "dist",
      "chunks"
    );
    mkdirSync(deepChunks, { recursive: true });
    writeFileSync(join(deepChunks, "index.1TqnEahn.js"), "");

    const cliDeep = runGuard(["--json", "--platform", "win32", "--root", installedDeep, "--long-paths", "1"]);
    expect(cliDeep.status).toBe(1);
    const deepJson = JSON.parse(cliDeep.stdout);
    expect(deepJson).toMatchObject({
      ok: false,
      reason: "win_vitest_path_exceeded",
      root_len: TARGET_ROOT_LEN,
    });
    expect(deepJson.vitest_rel_budget).toBeGreaterThan(DEFAULT_VITEST_REL_BUDGET);
    expect(deepJson.projected_vitest_path).toBeGreaterThan(WIN_MAX_USABLE_PATH);

    // 全部断言跑完才置 completed——元测试据此判断「真跑到底」而非只看「没 skip」。
    // 判词（E）要求：置的是本条自己登记的那一行，不用「末项」这种位置耦合。
    decision.completed = true;
  });
});

// #96 元测试：钉住「#377 97..111 roots」在夹具成立时**确实跑了**。
// 为什么需要（PR #451 复核 446ce672 判词非阻断建议第 1 条）：把 `padLen < 4` 放宽成
// `padLen < 100` 后，该用例在正常短路径下也被跳过，而套件仍全绿、无人抓。本用例补上这条自证。
describe("#96 skip-guard: 97..111 roots 用例在夹具成立时必须真跑", () => {
  it("夹具成立时不该被 skip（仓库路径过长时本用例自身 skip）", (ctx) => {
    // 前提判断刻意**不调用 fixtureFits**：那个函数正是本用例要守护的对象，
    // 一旦它被改歪，用它做前提会让元测试自己也跟着失真（变异自证时实测到过）。
    const baseScratchLen = join(REPO, "tmp/win-cli-XXXXXX").length;
    const padFits = FIXTURE_ROOT_LEN - baseScratchLen - 1 >= MIN_PAD_LEN;
    if (!padFits) {
      ctx.skip(`clone root too long for the ${FIXTURE_ROOT_LEN}-char fixture (repo ${REPO.length} chars, limit ~${MAX_REPO_LEN_FOR_FIXTURE})；本条自证无从成立`);
      return;
    }
    expect(
      padDecisions,
      "本条要和同文件里的 #377 用例一起跑（只挑本条 -t 'skip-guard' 会假红：登记表为空）。用 pnpm vitest run apps/cli/tests/win-path-guard.spec.ts 全文件跑。",
    ).toHaveLength(1);
    const d = padDecisions[0];
    // 两条都要满足：不许因环境跳过（抓「无条件 skip」类变异），
    // 且必须跑到最后一条断言（抓「条件被改歪、用例走了错路径」类变异，如 padLen < 100）。
    expect(
      d.skipped,
      `夹具成立时该用例被跳过了，说明 skip 条件被放宽：${d.name}`,
    ).toBe(false);
    expect(
      d.completed,
      `夹具成立时该用例没跑到最后一条断言（走了错路径或中途失败）：${d.name}`,
    ).toBe(true);
  });
});
