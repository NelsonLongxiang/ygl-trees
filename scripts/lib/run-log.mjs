/**
 * Log handle for G8's child processes (#178).
 *
 * G8 (`scripts/post-release-check.mjs`) wires a child's stdout and stderr
 * straight to a log file descriptor. That fd used to come from
 * `openSync(file, "a")`. On Windows, libuv opens O_APPEND files with
 * FILE_APPEND_DATA access only (no FILE_WRITE_DATA). Node and cmd write to
 * such a handle fine, but MSYS/Git-bash builtins fail on it silently, rc 1.
 * In the tag-clone `pnpm test` chain the first bash builtin to write stdout is
 * `examples/demo.sh`'s opening `echo`, under `set -e`, so demo died before its
 * first line, with no error text (that write failed too). Every test was
 * green and the chain still exited 1.
 *
 * Each G8 log name is used once per run inside a fresh mkdtemp WORK
 * directory, so truncating is safe: open with "w".
 */
import { createHash } from "node:crypto";
import { openSync, readFileSync } from "node:fs";

/** A write-mode fd every child (node, cmd, MSYS bash) can write to. */
export function openLog(file) {
  return openSync(file, "w");
}

/**
 * Caller toolchain & workspace-targeting keys that must not leak into G8 child steps (#178).
 * Leaking YGL_DB_URL/YGL_PG_URL causes `db init` and `verify meta` to fail with rc=2 (PG mode);
 * leaking B8_TEST_PG_ADMIN_URL / B8_SQLITE_BASELINE_BIN alters tag-clone test execution.
 */
export const G8_DROP_ENV_RE =
  /^(npm_|pnpm_|PNPM_|YGL_|INIT_CWD$|B8_TEST_PG_ADMIN_URL$|B8_SQLITE_BASELINE_BIN$)/i;

/**
 * Build a sanitized child environment for G8 steps (#178).
 * - Drops caller toolchain and YGL/B8 override keys.
 * - Optionally preserves `npm_config_registry` (call-scoped registry override for npm-bootstrap).
 * - Optionally pins an isolated `YGL_HOME`.
 */
export function sanitizeG8Env(sourceEnv = process.env, { keepNpmRegistry = false, yglHome } = {}) {
  const env = {};
  const dropped = [];
  for (const [k, v] of Object.entries(sourceEnv || {})) {
    if (v === undefined) continue;
    if (keepNpmRegistry && k.toLowerCase() === "npm_config_registry") {
      env[k] = v;
      continue;
    }
    if (G8_DROP_ENV_RE.test(k)) {
      dropped.push(k);
    } else {
      env[k] = v;
    }
  }
  if (yglHome) env.YGL_HOME = yglHome;
  dropped.sort();
  return { env, dropped };
}

/**
 * True only when Windows needs `cmd /c` to launch a batch shim (npm/pnpm/corepack/*.cmd/*.bat).
 * Native executables (process.execPath / node.exe / git.exe) must be spawned directly on Windows
 * so `cmd /c` never strips outer quotes when both executable and WORK paths contain spaces.
 */
export function needsCmdShim(cmd, platform = process.platform) {
  if (platform !== "win32") return false;
  const base = String(cmd ?? "").split(/[\\/]/).pop() || "";
  return /^(npm|pnpm|corepack)(\.cmd|\.bat)?$|\.(cmd|bat)$/i.test(base);
}

/** SHA-256 hex digest of a file, or null if absent/unreadable (pure fs, for G8 diagnostics). */
export function hashFileSha256(file) {
  try {
    return createHash("sha256").update(readFileSync(file)).digest("hex");
  } catch {
    return null;
  }
}
