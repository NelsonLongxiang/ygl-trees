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
import { mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** A write-mode fd every child (node, cmd, MSYS bash) can write to. */
export function openLog(file) {
  return openSync(file, "w");
}

/**
 * Caller toolchain & workspace-targeting keys that must not leak into G8 child steps (#178, #96).
 * Leaking YGL_DB_URL/YGL_PG_URL causes `db init` and `verify meta` to fail with rc=2 (PG mode);
 * leaking AI_GATEWAY_API_KEY / B8_TEST_PG_ADMIN_URL / B8_SQLITE_BASELINE_BIN alters tag-clone test execution.
 */
export const G8_DROP_ENV_RE =
  /^(npm_|pnpm_|PNPM_|YGL_|INIT_CWD$|AI_GATEWAY_API_KEY$|B8_TEST_PG_ADMIN_URL$|B8_SQLITE_BASELINE_BIN$)/i;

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

const RELEASE_SEMVER_RE =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/;

/** True iff `raw` is a bare exact SemVer release version (no leading `v`, ranges, dist-tags, or build metadata). */
export function isValidReleaseVersion(raw) {
  return typeof raw === "string" && RELEASE_SEMVER_RE.test(raw);
}

function runNpmProbe(args, { run, env, cwd, platform = process.platform }) {
  const options = { cwd, env, encoding: "utf8", timeout: 60_000 };
  return needsCmdShim("npm", platform)
    ? run("cmd", ["/c", "npm", ...args], options)
    : run("npm", args, options);
}

function parseRegistry(value) {
  try {
    const url = new URL(value);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.search || url.hash) return null;
    return url;
  } catch { return null; }
}

/** Confirm the full registry endpoint. Only the origin is safe to include in diagnostics. */
export function confirmedReleaseRegistry(expected, options) {
  const release = parseRegistry(expected);
  if (!release || release.username || release.password || release.hostname.replace(/\.$/, "") === "registry.npmjs.org") return null;
  const result = runNpmProbe(["config", "get", "registry"], options);
  if (result.status !== 0) return null;
  const effective = parseRegistry(result.stdout);
  if (!effective || effective.origin !== release.origin) return null;
  if (effective.pathname.replace(/\/$/, "") !== release.pathname.replace(/\/$/, "")) return null;
  return release.origin;
}

/** Query the exact G8 release version. An ambiguous response leaves the regular bootstrap in charge. */
export function npmVersionPublished(version, options) {
  const spec = `ygl-trees@${version}`;
  const result = runNpmProbe(["view", spec, "version", "--json"], options);
  let data;
  try { data = JSON.parse(result.stdout); } catch {}
  if (result.status === 0) return data === version ? true : null;
  if (result.error || result.signal) return null;
  const missing = `No match found for version ${version}`;
  if (data?.error?.code === "E404" && data.error.summary === missing) return false;
  // Older npm versions may only report the version-specific error on stderr.
  const lines = String(result.stderr ?? "").split(/\r?\n/);
  for (const prefix of ["npm error", "npm ERR!"]) {
    if (lines.includes(`${prefix} code E404`) && lines.includes(`${prefix} 404 ${missing}`)) return false;
  }
  return null;
}


/** Verify that `<pkgDir>/package.json` exists and matches the expected package name and exact version. */
export function assertPackageVersion(pkgDir, expectedVersion, expectedName = "ygl-trees") {
  const pkgPath = join(pkgDir, "package.json");
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(pkgPath, "utf8"));
  } catch (err) {
    throw new Error(`cannot read ${pkgPath}: ${String(err?.message || err)}`);
  }
  if (!parsed || typeof parsed !== "object" || parsed.name !== expectedName || parsed.version !== expectedVersion) {
    throw new Error(
      `package version mismatch at ${pkgPath}: expected ${expectedName}@${expectedVersion}, got ${String(parsed?.name ?? "<missing>")}@${String(parsed?.version ?? "<missing>")}`
    );
  }
  return { name: parsed.name, version: parsed.version };
}

/** Write a G8 receipt atomically (temp file + rename), cleaning up the temp file on failure. */
export function writeReceiptAtomic(filePath, text) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 10)}.tmp`;
  try {
    writeFileSync(tmp, text, "utf8");
    renameSync(tmp, filePath);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}
