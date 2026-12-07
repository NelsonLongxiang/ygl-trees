#!/usr/bin/env node
/**
 * Preventive Windows clone-root Win32 MAX_PATH (260-char / 259 usable-char) guard.
 *
 * On Windows without LongPathsEnabled, cloning or creating a worktree under a deep directory
 * can push nested `node_modules/.pnpm` file paths past Win32's 259-char usable path limit
 * (MAX_PATH=260 including the terminating NUL).
 *
 * Hook modes:
 *  - Pre-install (`pnpm:devPreinstall --warn-only`): non-blocking warning (rc=0) using a
 *    conservative static relative budget, because `node_modules/.pnpm` does not exist yet and
 *    Windows pnpm uses a shorter `virtual-store-dir-max-length` (60) than Unix (120).
 *  - Post-install (`gate:win-path` / `.githooks/pre-push`): measures the actual longest file
 *    path under `node_modules/.pnpm` when present on Windows and exits 1 if the projected
 *    path reaches 260+ chars without LongPathsEnabled=1 (or explicit bypass).
 *
 * Strictly read-only: NEVER modifies Windows registry, git config, or any system setting.
 *
 * Usage:
 *   node scripts/check-win-path.mjs [--warn-only] [--json] [--root <dir>] [--platform <p>] [--long-paths <0|1|unknown>]
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const WIN_MAX_PATH = 260;
/** Win32 MAX_PATH (260) includes the terminating NUL byte, leaving 259 usable characters. */
export const WIN_MAX_USABLE_PATH = WIN_MAX_PATH - 1; // 259
/** Conservative pre-install relative path budget under node_modules/.pnpm (separator included). */
export const DEFAULT_PNPM_REL_BUDGET = 165;
export const DEFAULT_MAX_SAFE_ROOT_LEN = WIN_MAX_USABLE_PATH - DEFAULT_PNPM_REL_BUDGET; // 94
/**
 * #377 Windows controlled observations (LongPathsEnabled=1 + core.longpaths=true):
 * vitest/dist/chunks/index.*.js adds 148 chars relative to clone root (213-65=148, 313-165=148, separator included).
 * Measured points: imported chunk 213 chars passed, 313 chars failed with ERR_PACKAGE_IMPORT_NOT_DEFINED (#module-evaluator)
 * (#377 comment 7473808863); dist/chunks dir <=239 passed, 291 failed (#377 comment 7469299855).
 * The 259-char bound is a conservative MAX_PATH-derived threshold (the 213..313 interval was not finely bisected).
 */
export const DEFAULT_VITEST_REL_BUDGET = 148;
export const DEFAULT_MAX_SAFE_VITEST_ROOT_LEN = WIN_MAX_USABLE_PATH - DEFAULT_VITEST_REL_BUDGET; // 111

const DEFAULT_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

/** Parse read-only `reg query` output for HKLM\...\FileSystem\LongPathsEnabled. Returns true/false/null. */
export function parseLongPathsRegOutput(stdout) {
  const m = /\bLongPathsEnabled\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/i.exec(String(stdout || ""));
  if (!m) return null;
  const raw = m[1];
  const val = raw.toLowerCase().startsWith("0x") ? Number.parseInt(raw.slice(2), 16) : Number.parseInt(raw, 10);
  if (!Number.isFinite(val)) return null;
  return val === 1;
}

/** Read-only query of Windows LongPathsEnabled registry value (never writes or alters system settings). */
export function readWindowsLongPathsEnabled(runReg = spawnSync) {
  try {
    const r = runReg(
      "reg",
      ["query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem", "/v", "LongPathsEnabled"],
      { encoding: "utf8", timeout: 5000, windowsHide: true }
    );
    if (r.status !== 0) return null;
    return parseLongPathsRegOutput(r.stdout);
  } catch {
    return null;
  }
}

/** Measure the longest file path relative to rootDir under node_modules/.pnpm if installed. */
export function measurePnpmStoreMaxRelLen(rootDir) {
  const pnpmDir = join(rootDir, "node_modules", ".pnpm");
  if (!existsSync(pnpmDir)) return 0;
  let maxLen = 0;
  let topEntries;
  try { topEntries = readdirSync(pnpmDir, { withFileTypes: true }); } catch { return 0; }
  const walk = (dir, depth) => {
    if (depth > 10) return;
    let ents;
    try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.isSymbolicLink()) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else {
        const len = relative(rootDir, p).length;
        if (len > maxLen) maxLen = len;
      }
    }
  };
  for (const e of topEntries) {
    if (e.isDirectory() && !e.isSymbolicLink() && e.name !== "node_modules") {
      walk(join(pnpmDir, e.name), 0);
    }
  }
  return maxLen;
}

/**
 * #377: Measure the longest vitest startup entry chunk (`vitest/dist/chunks/index*.{js,mjs}`)
 * relative to rootDir under `node_modules/.pnpm/vitest@*` if installed.
 * Ignores non-runtime `.d.ts` declarations and unrelated longer chunks so installed checkouts
 * stay aligned with the #377 entry budget (148 chars / safe root <= 111 chars) while still
 * catching deeper `.pnpm/vitest@<hash>/.../dist/chunks/index*.js` layouts.
 */
export function measureVitestPnpmMaxRelLen(rootDir) {
  const pnpmDir = join(rootDir, "node_modules", ".pnpm");
  if (!existsSync(pnpmDir)) return 0;
  let maxLen = 0;
  let topEntries;
  try { topEntries = readdirSync(pnpmDir, { withFileTypes: true }); } catch { return 0; }
  for (const e of topEntries) {
    if (!e.isDirectory() || e.isSymbolicLink() || !e.name.startsWith("vitest@")) continue;
    const chunksDir = join(pnpmDir, e.name, "node_modules", "vitest", "dist", "chunks");
    if (!existsSync(chunksDir)) continue;
    let files;
    try { files = readdirSync(chunksDir, { withFileTypes: true }); } catch { continue; }
    for (const f of files) {
      if (f.isSymbolicLink() || !f.isFile()) continue;
      if (!/^index(?:\.[^.]+)*\.m?js$/i.test(f.name)) continue;
      const len = relative(rootDir, join(chunksDir, f.name)).length;
      if (len > maxLen) maxLen = len;
    }
  }
  return maxLen;
}

/** Pure evaluation of whether a clone root stays within Win32 usable MAX_PATH (259 chars, < 260) and #377 vitest subpath budget. */
export function evaluateWinClonePath({
  root = DEFAULT_ROOT,
  platform = process.platform,
  longPathsEnabled = null,
  measuredPnpmRelLen = 0,
  measuredVitestRelLen = 0,
  allowLongPathEnv = false,
  warnOnly = false,
} = {}) {
  const normalizedRoot = String(root || "").replace(/[\\/]+$/, "") || String(root || "");
  const rootLen = normalizedRoot.length;
  const vitestRelBudget = Math.max(
    DEFAULT_VITEST_REL_BUDGET,
    measuredVitestRelLen > 0 ? measuredVitestRelLen + 1 : 0
  );
  const maxSafeVitestRootLen = Math.max(0, WIN_MAX_USABLE_PATH - vitestRelBudget);
  const projectedVitestPath = rootLen + vitestRelBudget;
  const pnpmRelBudget = Math.max(
    DEFAULT_PNPM_REL_BUDGET,
    measuredPnpmRelLen > 0 ? measuredPnpmRelLen + 1 : 0,
    vitestRelBudget
  );
  const maxSafeRootLen = Math.max(0, WIN_MAX_USABLE_PATH - pnpmRelBudget);
  const projectedMaxPath = rootLen + pnpmRelBudget;
  const base = {
    platform,
    root: normalizedRoot,
    root_len: rootLen,
    max_path: WIN_MAX_PATH,
    max_usable_path: WIN_MAX_USABLE_PATH,
    pnpm_rel_budget: pnpmRelBudget,
    max_safe_root_len: maxSafeRootLen,
    projected_max_path: projectedMaxPath,
    vitest_rel_budget: vitestRelBudget,
    max_safe_vitest_root_len: maxSafeVitestRootLen,
    projected_vitest_path: projectedVitestPath,
    long_paths_enabled: longPathsEnabled,
    bypass: false,
    warned: false,
  };

  if (platform !== "win32") {
    return { ok: true, skipped: true, reason: "non_win32", ...base };
  }
  if (projectedMaxPath <= WIN_MAX_USABLE_PATH) {
    return { ok: true, skipped: false, reason: "within_max_path", ...base };
  }
  if (longPathsEnabled === true) {
    if (projectedVitestPath <= WIN_MAX_USABLE_PATH) {
      return { ok: true, skipped: false, reason: "long_paths_enabled", ...base };
    }
    if (allowLongPathEnv === true) {
      return { ok: true, skipped: false, reason: "env_bypass", ...base, bypass: true };
    }
    if (warnOnly === true) {
      return { ok: true, skipped: false, reason: "win_vitest_path_warn", ...base, warned: true };
    }
    return { ok: false, skipped: false, reason: "win_vitest_path_exceeded", ...base };
  }
  if (allowLongPathEnv === true) {
    return { ok: true, skipped: false, reason: "env_bypass", ...base, bypass: true };
  }
  if (warnOnly === true) {
    return { ok: true, skipped: false, reason: "win_max_path_warn", ...base, warned: true };
  }
  return { ok: false, skipped: false, reason: "win_max_path_exceeded", ...base };
}

/** Actionable human-readable diagnostic (read-only guidance; never modifies system settings). */
export function formatWinPathAdvice(res) {
  const prefix = res.warned ? "check-win-path (warning):" : "check-win-path:";
  if (res.reason === "win_vitest_path_exceeded" || res.reason === "win_vitest_path_warn") {
    return [
      `${prefix} clone root path exceeds conservative Windows vitest subpath bound (${res.max_usable_path} chars, derived from MAX_PATH; #377 observed ERR_PACKAGE_IMPORT_NOT_DEFINED #module-evaluator at 313 chars vs ok at 213 chars even with LongPathsEnabled=1, interval untested).`,
      `  root:                  ${res.root} (${res.root_len} chars; conservative limit <= ${res.max_safe_vitest_root_len} chars for vitest)`,
      `  projected vitest path: ${res.projected_vitest_path} chars (exceeds conservative bound ${res.max_usable_path} by ${res.projected_vitest_path - res.max_usable_path} chars)`,
      `  LongPathsEnabled:      enabled (1) — did NOT prevent #377 vitest #module-evaluator failure on a 165-char clone root (read-only check; system settings were NOT modified)`,
      `  fix:                   Clone or create your worktree under a shorter root (<= ${res.max_safe_vitest_root_len} chars), e.g. C:\\ygl or D:\\work\\ygl`,
      `  deliberate bypass:     YGL_ALLOW_LONG_WIN_PATH=1`,
    ].join("\n");
  }
  const lpState = res.long_paths_enabled === false ? "disabled (0)" : "unverified/disabled";
  return [
    `${prefix} clone root path may exceed Windows usable MAX_PATH (${res.max_usable_path} chars; Win32 MAX_PATH=${res.max_path} includes NUL).`,
    `  root:                ${res.root} (${res.root_len} chars; recommended <= ${res.max_safe_root_len} chars)`,
    `  projected max path:  ${res.projected_max_path} chars (exceeds ${res.max_usable_path} by ${res.projected_max_path - res.max_usable_path} chars)`,
    `  LongPathsEnabled:    ${lpState} (read-only check; system settings were NOT modified)`,
    `  why this matters:    deep clone roots can push nested node_modules/.pnpm paths past Win32's 259-char usable path limit.`,
    `  fix (choose one):`,
    `    1. Clone or create your worktree under a shorter root (<= ${res.max_safe_root_len} chars), e.g. C:\\ygl or D:\\work\\ygl`,
    `    2. Enable Windows Long Paths (HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem\\LongPathsEnabled = 1`,
    `       plus \`git config --global core.longpaths true\`), then open a new shell (only covers roots <= ${res.max_safe_vitest_root_len} chars).`,
    `  deliberate bypass:   YGL_ALLOW_LONG_WIN_PATH=1`,
  ].join("\n");
}

function parseCliArgs(argv) {
  const opts = { json: false, warnOnly: false, root: DEFAULT_ROOT, platform: process.platform, longPathsOverride: undefined };
  const KNOWN = new Set(["--json", "--warn-only", "--root", "--platform", "--long-paths"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!KNOWN.has(a)) return { error: `unknown argument: ${a}` };
    if (a === "--json") { opts.json = true; continue; }
    if (a === "--warn-only") { opts.warnOnly = true; continue; }
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) return { error: `${a} requires a value` };
    i++;
    if (a === "--root") opts.root = next;
    else if (a === "--platform") opts.platform = next;
    else if (a === "--long-paths") {
      if (next === "1" || next === "true") opts.longPathsOverride = true;
      else if (next === "0" || next === "false") opts.longPathsOverride = false;
      else if (next === "unknown") opts.longPathsOverride = null;
      else return { error: `--long-paths must be 0 | 1 | unknown, got: ${next}` };
    }
  }
  return { opts };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.error) {
    if (process.argv.includes("--json")) {
      console.log(JSON.stringify({ ok: false, error: parsed.error }));
    } else {
      console.error(`check-win-path: ${parsed.error}`);
    }
    process.exit(2);
  }
  const { opts } = parsed;
  const measured = opts.platform === "win32" && existsSync(opts.root) ? measurePnpmStoreMaxRelLen(opts.root) : 0;
  const measuredVitest = opts.platform === "win32" && existsSync(opts.root) ? measureVitestPnpmMaxRelLen(opts.root) : 0;
  // Only query registry on real win32 when root actually exceeds budget and no test override was given.
  const preCheck = evaluateWinClonePath({
    root: opts.root,
    platform: opts.platform,
    longPathsEnabled: opts.longPathsOverride ?? null,
    measuredPnpmRelLen: measured,
    measuredVitestRelLen: measuredVitest,
    allowLongPathEnv: process.env.YGL_ALLOW_LONG_WIN_PATH === "1",
    warnOnly: opts.warnOnly,
  });
  let result = preCheck;
  if (
    (!preCheck.ok || preCheck.warned) &&
    opts.platform === "win32" &&
    process.platform === "win32" &&
    opts.longPathsOverride === undefined
  ) {
    const regVal = readWindowsLongPathsEnabled();
    result = evaluateWinClonePath({
      root: opts.root,
      platform: opts.platform,
      longPathsEnabled: regVal,
      measuredPnpmRelLen: measured,
      measuredVitestRelLen: measuredVitest,
      allowLongPathEnv: process.env.YGL_ALLOW_LONG_WIN_PATH === "1",
      warnOnly: opts.warnOnly,
    });
  }

  if (opts.json) {
    console.log(JSON.stringify(result));
  } else if (!result.ok || result.warned) {
    console.error(formatWinPathAdvice(result));
  } else if (result.reason === "env_bypass") {
    console.error(`check-win-path: YGL_ALLOW_LONG_WIN_PATH=1 bypass active (root=${result.root_len} chars, projected=${result.projected_max_path} > ${result.max_usable_path})`);
  }
  process.exit(result.ok ? 0 : 1);
}
