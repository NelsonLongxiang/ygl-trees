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

/**
 * #96 G8 preflight: is `ygl-trees@<version>` actually published to npm?
 *
 * G8 is the POST-release re-run. Its first real step used to be `npm install`, and
 * when that failed (tag pushed, package never published) the script carried on to a
 * full tag clone + `pnpm test` (~30 min on the release box) before reporting the
 * failure. Asking the registry first makes that case fail in seconds.
 *
 * Only a definite "not published" answer short-circuits:
 *   - { published: true }  — the registry names exactly this version;
 *   - { published: false } — npm answered E404 for this exact version.
 * Anything else (network down, registry 5xx, auth, a private registry that is
 * unreachable, npm itself missing) is { published: null }: UNKNOWN, and the caller
 * must NOT refuse on it — the existing npm-bootstrap step then surfaces the real
 * error. A preflight that guessed "unpublished" from any non-zero exit would turn
 * an offline release box into a false G8 failure.
 */
export function npmVersionPublished(version, { run, env, packageName = "ygl-trees", timeout = 60_000 } = {}) {
  const spawn = run ?? (() => ({ status: null, stdout: "", stderr: "" }));
  const spec = `${packageName}@${version}`;
  const r = spawn("npm", ["view", spec, "version", "--json"], { env, encoding: "utf8", timeout });
  const out = String(r?.stdout ?? "").trim();
  const err = String(r?.stderr ?? "");
  if (r?.status === 0) {
    // `npm view <pkg>@<ver> version --json` prints the version as a JSON string ("0.130.0",
    // observed on npm 11). A bare unquoted token is what npm prints WITHOUT --json; since this
    // call always passes --json, anything other than that exact JSON string is an answer we do
    // not understand (a mirror, a proxy, a future format) and is UNKNOWN, never "unpublished".
    let named = null;
    try { named = JSON.parse(out); } catch {}
    if (named === version) return { published: true, detail: `${spec} is on npm` };
    return { published: null, detail: `registry answered ${JSON.stringify(out.slice(0, 80))} for ${spec} — not a definite yes` };
  }
  // E404 is the only exit we treat as a fact. It is matched on npm's own error line
  // so an unrelated failure that happens to print "404" in a URL path is not confused.
  if (/^npm error code E404\b/m.test(err) || /^npm ERR! code E404\b/m.test(err)) {
    return { published: false, detail: `${spec} is not published to npm (E404)` };
  }
  const why = r?.error ? String(r.error.message) : r?.signal ? `signal=${r.signal}` : `rc=${r?.status}`;
  return { published: null, detail: `npm view ${spec} failed (${why}) — not treated as unpublished` };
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
