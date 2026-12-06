#!/usr/bin/env node
/**
 * #178: Windows clone-root MAX_PATH (260-char) pre-install & pre-push guard.
 *
 * Root cause (ygl-trees #178): On Windows without LongPathsEnabled, cloning or creating a
 * worktree under a deep directory pushes pnpm's nested vitest paths
 * (`node_modules/.pnpm/vitest@.../node_modules/vitest/dist/...`, empirically up to 162 chars)
 * past Win32's 260-char MAX_PATH limit, causing vitest to fail with `#module-evaluator` undefined.
 *
 * Strictly read-only: NEVER modifies Windows registry, git config, or any system setting.
 *
 * Usage:
 *   node scripts/check-win-path.mjs [--json] [--root <dir>] [--platform <p>] [--long-paths <0|1|unknown>]
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const WIN_MAX_PATH = 260;
/** Empirical vitest@5.0.5 longest relative path under node_modules/.pnpm (162 chars) + separator + cushion. */
export const DEFAULT_VITEST_REL_BUDGET = 165;
export const DEFAULT_MAX_SAFE_ROOT_LEN = WIN_MAX_PATH - DEFAULT_VITEST_REL_BUDGET; // 95

const DEFAULT_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

/** Parse read-only `reg query` output for HKLM\...\FileSystem\LongPathsEnabled. Returns true/false/null. */
export function parseLongPathsRegOutput(stdout) {
  const m = /\bLongPathsEnabled\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/i.exec(String(stdout || ""));
  if (!m) return null;
  const raw = m[1];
  const val = raw.toLowerCase().startsWith("0x") ? parseInt(raw.slice(2), 16) : parseInt(raw, 10);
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

/** Measure longest vitest file path relative to rootDir if node_modules/.pnpm already exists. */
export function measureVitestMaxRelLen(rootDir) {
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
    if (e.isDirectory() && !e.isSymbolicLink() && e.name.includes("vitest")) {
      walk(join(pnpmDir, e.name), 0);
    }
  }
  return maxLen;
}

/** Pure evaluation of whether a clone root is safe under Windows MAX_PATH (260 chars). */
export function evaluateWinClonePath({
  root = DEFAULT_ROOT,
  platform = process.platform,
  longPathsEnabled = null,
  measuredVitestRelLen = 0,
  allowLongPathEnv = false,
} = {}) {
  const normalizedRoot = String(root || "").replace(/[\\/]+$/, "") || String(root || "");
  const rootLen = normalizedRoot.length;
  const vitestRelBudget = Math.max(
    DEFAULT_VITEST_REL_BUDGET,
    measuredVitestRelLen > 0 ? measuredVitestRelLen + 1 : 0
  );
  const maxSafeRootLen = Math.max(0, WIN_MAX_PATH - vitestRelBudget);
  const projectedMaxPath = rootLen + vitestRelBudget;
  const base = {
    platform,
    root: normalizedRoot,
    root_len: rootLen,
    max_path: WIN_MAX_PATH,
    vitest_rel_budget: vitestRelBudget,
    max_safe_root_len: maxSafeRootLen,
    projected_max_path: projectedMaxPath,
    long_paths_enabled: longPathsEnabled,
    bypass: false,
  };

  if (platform !== "win32") {
    return { ok: true, skipped: true, reason: "non_win32", ...base };
  }
  if (projectedMaxPath <= WIN_MAX_PATH) {
    return { ok: true, skipped: false, reason: "within_max_path", ...base };
  }
  if (longPathsEnabled === true) {
    return { ok: true, skipped: false, reason: "long_paths_enabled", ...base };
  }
  if (allowLongPathEnv === true) {
    return { ok: true, skipped: false, reason: "env_bypass", ...base, bypass: true };
  }
  return { ok: false, skipped: false, reason: "win_max_path_exceeded", ...base };
}

/** Actionable human-readable diagnostic (read-only guidance; never modifies system settings). */
export function formatWinPathAdvice(res) {
  const lpState = res.long_paths_enabled === false ? "disabled (0)" : "unverified/disabled";
  return [
    `check-win-path (#178): clone root path is too deep for Windows MAX_PATH (${res.max_path} chars).`,
    `  root:                ${res.root} (${res.root_len} chars; recommended <= ${res.max_safe_root_len} chars)`,
    `  projected vitest:    ${res.projected_max_path} chars (exceeds ${res.max_path} by ${res.projected_max_path - res.max_path} chars)`,
    `  LongPathsEnabled:    ${lpState} (read-only check; system settings were NOT modified)`,
    `  why this matters:    pnpm's nested vitest paths exceed 260 chars on Windows and fail with "#module-evaluator" undefined.`,
    `  fix (choose one):`,
    `    1. Clone or create your worktree under a shorter root (<= ${res.max_safe_root_len} chars), e.g. C:\\ygl or D:\\work\\ygl`,
    `    2. Enable Windows Long Paths (HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem\\LongPathsEnabled = 1`,
    `       plus \`git config --global core.longpaths true\`), then open a new shell.`,
    `  deliberate bypass:   YGL_ALLOW_LONG_WIN_PATH=1`,
  ].join("\n");
}

function parseCliArgs(argv) {
  const opts = { json: false, root: DEFAULT_ROOT, platform: process.platform, longPathsOverride: undefined };
  const KNOWN = new Set(["--json", "--root", "--platform", "--long-paths"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!KNOWN.has(a)) return { error: `unknown argument: ${a}` };
    if (a === "--json") { opts.json = true; continue; }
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
  const measured = opts.platform === "win32" && existsSync(opts.root) ? measureVitestMaxRelLen(opts.root) : 0;
  // Only query registry on real win32 when root actually exceeds budget and no test override was given.
  const preCheck = evaluateWinClonePath({
    root: opts.root,
    platform: opts.platform,
    longPathsEnabled: opts.longPathsOverride ?? null,
    measuredVitestRelLen: measured,
    allowLongPathEnv: process.env.YGL_ALLOW_LONG_WIN_PATH === "1",
  });
  let result = preCheck;
  if (
    !preCheck.ok &&
    opts.platform === "win32" &&
    process.platform === "win32" &&
    opts.longPathsOverride === undefined
  ) {
    const regVal = readWindowsLongPathsEnabled();
    result = evaluateWinClonePath({
      root: opts.root,
      platform: opts.platform,
      longPathsEnabled: regVal,
      measuredVitestRelLen: measured,
      allowLongPathEnv: process.env.YGL_ALLOW_LONG_WIN_PATH === "1",
    });
  }

  if (opts.json) {
    console.log(JSON.stringify(result));
  } else if (!result.ok) {
    console.error(formatWinPathAdvice(result));
  } else if (result.reason === "env_bypass") {
    console.error(`check-win-path: YGL_ALLOW_LONG_WIN_PATH=1 bypass active (root=${result.root_len} chars, projected=${result.projected_max_path} > ${result.max_path})`);
  }
  process.exit(result.ok ? 0 : 1);
}
