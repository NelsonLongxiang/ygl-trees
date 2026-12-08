/**
 * #430: Actionable diagnostics when `better-sqlite3` was compiled for a different Node ABI
 * (`NODE_MODULE_VERSION`) than the currently running Node binary.
 *
 * Pure and DB-free so startup error formatting and `ygl-trees doctor` can run before any SQLite
 * file exists or when native addon loading fails.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { emitJson, head, out, type Ctx } from "../../text/src/fmt";

export const NATIVE_ABI_MISMATCH_CODE = "YGL_NATIVE_ABI_MISMATCH";

export interface ParsedAbiError {
  compiledAbi: string | null;
  requiredAbi: string | null;
}

export interface NativeAbiFormatOptions {
  nodeVersion?: string;
  runtimeAbi?: string;
  installDir?: string;
}

export interface NativeAbiCheck {
  name: "native-abi";
  status: "pass" | "fail";
  detail: string;
}

function collectErrorText(err: unknown): string {
  const parts: string[] = [];
  let cur: any = err;
  for (let depth = 0; cur && depth < 5; depth++) {
    const msg = typeof cur === "string" ? cur : typeof cur?.message === "string" ? cur.message : "";
    if (msg) parts.push(msg);
    cur = typeof cur === "object" ? cur.cause : null;
  }
  return parts.join("\n");
}

/** Extract compiled and required ABI numbers from a V8/Node `NODE_MODULE_VERSION` error. */
export function parseNodeModuleVersionError(err: unknown): ParsedAbiError | null {
  const text = collectErrorText(err);
  if (!text || !text.includes("NODE_MODULE_VERSION")) return null;
  const matches = [...text.matchAll(/NODE_MODULE_VERSION\s+(\d+)/g)].map((m) => m[1]);
  return {
    compiledAbi: matches[0] ?? null,
    requiredAbi: matches[1] ?? null,
  };
}

/** Locate the ygl-trees installation directory where `npm rebuild better-sqlite3` should run. */
export function resolveYglInstallDir(startDir = __dirname): string {
  let dir = path.resolve(startDir);
  for (let i = 0; i < 8; i++) {
    const pkgFile = path.join(dir, "package.json");
    if (fs.existsSync(pkgFile)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
        if (pkg?.name === "ygl-trees" || pkg?.name === "@nelsonlongxiang/ygl-trees") return dir;
      } catch {
        /* keep climbing */
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  try {
    const driverPkg = require.resolve("better-sqlite3/package.json");
    const nm = path.dirname(path.dirname(driverPkg));
    if (path.basename(nm) === "node_modules") return path.dirname(nm);
    return path.dirname(driverPkg);
  } catch {
    return process.cwd();
  }
}

/**
 * Format an actionable single-line hint for a `better-sqlite3` `NODE_MODULE_VERSION` failure.
 * Returns `null` for any error that is not a native ABI mismatch.
 */
export function formatNativeAbiError(err: unknown, opts: NativeAbiFormatOptions = {}): string | null {
  if (err && typeof err === "object" && (err as any).code === NATIVE_ABI_MISMATCH_CODE && typeof (err as any).message === "string") {
    return (err as any).message;
  }
  const parsed = parseNodeModuleVersionError(err);
  if (!parsed) return null;
  const nodeVersion = opts.nodeVersion ?? process.version;
  const runtimeAbi = opts.runtimeAbi ?? parsed.requiredAbi ?? String(process.versions.modules || "unknown");
  const compiledAbi = parsed.compiledAbi ?? "unknown";
  const installDir = opts.installDir ?? resolveYglInstallDir();
  return (
    `better-sqlite3 native ABI mismatch: current Node ${nodeVersion} (NODE_MODULE_VERSION ${runtimeAbi}), ` +
    `module compiled for NODE_MODULE_VERSION ${compiledAbi} — rebuild in the ygl-trees install dir with the current Node: ` +
    `cd "${installDir}" && npm rebuild better-sqlite3`
  );
}

/** Wrap a `NODE_MODULE_VERSION` error with the actionable message while preserving `cause`. */
export function wrapNativeAbiError<T>(err: T, opts?: NativeAbiFormatOptions): T | Error {
  const hint = formatNativeAbiError(err, opts);
  if (!hint) return err;
  if (err && typeof err === "object" && (err as any).code === NATIVE_ABI_MISMATCH_CODE) return err;
  const wrapped: any = new Error(hint, { cause: err });
  wrapped.code = NATIVE_ABI_MISMATCH_CODE;
  return wrapped;
}

/** DB-free native ABI check for `ygl-trees doctor` (#430). */
export function checkNativeAbi(
  opts: NativeAbiFormatOptions & { probe?: () => void } = {},
): NativeAbiCheck {
  const nodeVersion = opts.nodeVersion ?? process.version;
  const runtimeAbi = opts.runtimeAbi ?? String(process.versions.modules || "unknown");
  const probe =
    opts.probe ??
    (() => {
      const Native = require("better-sqlite3");
      const mem = new Native(":memory:");
      mem.close();
    });
  try {
    probe();
    return {
      name: "native-abi",
      status: "pass",
      detail: `better-sqlite3 matches Node ${nodeVersion} (NODE_MODULE_VERSION ${runtimeAbi})`,
    };
  } catch (e: any) {
    const abiHint = formatNativeAbiError(e, opts);
    if (abiHint) return { name: "native-abi", status: "fail", detail: abiHint };
    const installDir = opts.installDir ?? resolveYglInstallDir();
    const raw = String(e?.message || e || "load failed").replace(/\s+/g, " ").trim();
    return {
      name: "native-abi",
      status: "fail",
      detail: `better-sqlite3 failed to load under Node ${nodeVersion} (NODE_MODULE_VERSION ${runtimeAbi}): ${raw} — run: cd "${installDir}" && npm rebuild better-sqlite3`,
    };
  }
}

export interface SimpleCheck {
  name: string;
  status: "pass" | "warn" | "fail" | "skip";
  detail: string;
}

/** #54 / #57: ORM SQLite driver resolution check (DB-free, pure require.resolve). */
export function checkSqliteDriver(): SimpleCheck {
  try {
    const typeormDir = path.dirname(require.resolve("typeorm"));
    const theirsPkg = require.resolve("better-sqlite3/package.json", { paths: [typeormDir] });
    const oursPkg = require.resolve("better-sqlite3/package.json");
    const theirVersion = require(theirsPkg).version;
    const ourVersion = require(oursPkg).version;
    const sameCopy = fs.realpathSync(theirsPkg) === fs.realpathSync(oursPkg);
    if (!sameCopy) {
      return {
        name: "sqlite_driver",
        status: "warn",
        detail: `split better-sqlite3 tree: ygl-trees ${ourVersion} vs typeorm ${theirVersion} — run npm dedupe (or reinstall); see CHANGELOG 0.114.14 upgrade note`,
      };
    }
    return { name: "sqlite_driver", status: "pass", detail: `better-sqlite3 ${theirVersion} resolves for typeorm (single copy)` };
  } catch {
    return {
      name: "sqlite_driver",
      status: "fail",
      detail: "typeorm cannot resolve better-sqlite3 — run: npm dedupe (or reinstall) so the driver resolves; see CHANGELOG 0.114.14 upgrade note",
    };
  }
}

/** #430: DB-free doctor face so `ygl-trees doctor` can diagnose native-abi even before `db init` or when ABI is broken. */
export function runDbFreeDoctor(ctx: Ctx, file: string, args: any, openErr?: unknown): number {
  const checks: SimpleCheck[] = [
    checkNativeAbi(openErr ? { probe: () => { throw openErr; } } : undefined),
    checkSqliteDriver(),
    openErr
      ? { name: "workspace_db", status: "skip", detail: `skipped: cannot open ${file} until better-sqlite3 matches Node ${process.version}` }
      : { name: "workspace_db", status: "warn", detail: `no database at ${file} — run: ygl-trees db init` },
  ];
  const failed = checks.filter((c) => c.status === "fail").length;
  const warned = checks.filter((c) => c.status === "warn").length;
  if (ctx.json) {
    emitJson(ctx, checks, 2);
  } else {
    head(ctx, "doctor — environment check (no workspace db)");
    for (const c of checks) {
      out(ctx, (c.status === "pass" ? "  ✓ " : c.status === "warn" ? "  · " : c.status === "skip" ? "  - " : "  ✗ ") + c.name + ": " + c.detail);
    }
  }
  if (failed > 0 || (args?.flags?.strict && warned > 0)) return 1;
  return 0;
}
