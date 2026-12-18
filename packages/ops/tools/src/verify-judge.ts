/**
 * 判定核心单一实现（#518 S5）：CLI `verify run`（直跑与 `--instance` 租约跑）、
 * `verify tree run`（非 pinned 叶节点）与 HTTP `runViaHttp` 三条路径共用这一份
 * 「快照副本 → 引擎执行 → data_source/provenance/payload_sha256 → 落盘报告与扫描侧车 → 归档」管线。
 *
 * 契约边界：不改报告/归档/退出码/HTTP 语义（#94 第 2 项：只改 TS）。
 */
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import type { MeasurementProducer, VerifyReport, VerifySpec } from "../../../verify/core/src/contract";
import { payloadHash, runVerify, type FileScanRecord } from "../../../verify/core/src/engine";
import { SqliteRunner } from "../../../verify/core/src/sqlite-runner";
import { appendRegistry, ARCHIVE_WITH, buildArchive, retainSnapshot, type ArchiveWith } from "./archive";
import { updateListIndex } from "./verify-list-index";
import { attachProducer, producerBaseline } from "./verify-provenance";

const SNAPSHOT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const sha256Hex = (buf: Buffer | string): string => createHash("sha256").update(buf).digest("hex");

export interface SnapshotHandle {
  path: string;
  sha256: string;
  source: string;
  cleanup: () => void;
}

/** Snapshot copy failed before execution started (CLI reports rc 1; HTTP reports 422). */
export class SnapshotFailure extends Error {
  readonly rawMessage: string;
  constructor(rawMessage: string, prefix = "cannot snapshot --db") {
    super(`${prefix}: ${rawMessage}`);
    this.name = "SnapshotFailure";
    this.rawMessage = rawMessage;
  }
}

/** Opening the SQLite runner or running the verifier engine rejected/failed (working copy already cleaned up). */
export class JudgeExecutionError extends Error {
  readonly rawMessage: string;
  constructor(cause: unknown) {
    const raw = String((cause as any)?.message || cause);
    super(raw);
    this.name = "JudgeExecutionError";
    this.rawMessage = raw;
    if (cause instanceof Error) this.cause = cause;
  }
}

export function writeJson(path: string, value: unknown): void {
  // Atomic write: temp file in the same directory + rename. A killed process
  // must never leave a half-written frozen record behind — --schedule rewrites
  // graduations/*.json in place, and a truncated JSON there is unauditable
  // (issue #3). rename(2) is atomic on the same filesystem on POSIX and Windows.
  const tmp = `${path}.tmp-${process.pid}-${Date.now().toString(36)}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
  updateListIndex(path, value);
}

/** 清理过期快照副本（r11 R7）：只删自己目录里超过 7 天的文件。 */
function pruneSnapshots(dir: string): number {
  let removed = 0;
  const now = Date.now();
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    try {
      if (now - statSync(p).mtimeMs > SNAPSHOT_TTL_MS) {
        unlinkSync(p);
        removed++;
      }
    } catch {
      /* 并发删除/占用不影响本次 run */
    }
  }
  return removed;
}

/** run 只碰副本（裁定 A）：把快照复制到临时文件，报告记来源 + sha256。 */
export function snapshotCopy(dbPath: string): SnapshotHandle {
  const stat = statSync(dbPath);
  if (!stat.isFile()) throw new Error(`--db must point to a SQLite file (snapshot copy), not a directory: ${dbPath}`);
  const dir = join(process.env.TEMP || process.env.TMPDIR || ".", "ygl-verify-snapshots");
  mkdirSync(dir, { recursive: true });
  pruneSnapshots(dir);
  // #228 review: pid + random suffix prevents same-millisecond filename collisions.
  const target = join(dir, `${basename(dbPath)}.${Date.now()}.${process.pid}.${randomBytes(4).toString("hex")}.sqlite`);
  copyFileSync(dbPath, target);
  // #228: the working copy is single-run scratch; remove WAL/SHM/journal sidecars too.
  const cleanup = (): void => {
    for (const p of [target, `${target}-shm`, `${target}-wal`, `${target}-journal`]) {
      try {
        unlinkSync(p);
      } catch {
        /* absent or locked: a crashed run leaves it to the 7-day backstop */
      }
    }
  };
  return { path: target, sha256: `sha256:${sha256Hex(readFileSync(target))}`, source: basename(dbPath), cleanup };
}

export function archiveWithOf(raw: unknown): ArchiveWith[] {
  if (raw === undefined || raw === null || raw === true) return ["materials"];
  const parts = String(raw)
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  const out: ArchiveWith[] = [];
  for (const part of parts) {
    if (part === "all") {
      out.push(...ARCHIVE_WITH);
      continue;
    }
    if (!ARCHIVE_WITH.includes(part as ArchiveWith)) throw new Error(`unknown --with kind: ${part} (allowed: ${ARCHIVE_WITH.join("|")}|all)`);
    out.push(part as ArchiveWith);
  }
  return out.length ? out : ["materials"];
}

/** 默认归档；`--no-archive` 关闭。归档失败不回滚报告，只把 rc 置 1（过程错误）。 */
export function archiveRun(
  root: string,
  reportRunId: string,
  spec: { id: string; version: number },
  flags: Record<string, unknown>,
): { path: string; filename: string; archive_id: string; archive_sha256: string; zip_sha256: string } {
  const withKinds = archiveWithOf(flags.with);
  const built = buildArchive({ verifyRoot: root, runId: reportRunId, with: withKinds, out: flags.out ? String(flags.out) : undefined });
  appendRegistry(root, reportRunId, spec, {
    archive_id: built.manifest.archive_id,
    archive_sha256: built.manifest.archive_sha256,
    zip_sha256: built.zip_sha256,
    filename: built.filename,
    path: built.path,
    created: built.manifest.created,
    with: built.manifest.with,
  });
  return {
    path: built.path,
    filename: built.filename,
    archive_id: built.manifest.archive_id,
    archive_sha256: built.manifest.archive_sha256,
    zip_sha256: built.zip_sha256,
  };
}

export type ArchiveRunResult = ReturnType<typeof archiveRun>;

export interface JudgeSpecOptions {
  /** $YGL_HOME/verify */
  verifyRoot: string;
  /** Authoritative reports directory used for producerBaseline lookup (<verifyRoot>/reports). */
  reportsDir: string;
  /** Directory where this run's report JSON is written (defaults to reportsDir; leased runs use handback/). */
  reportDir?: string;
  spec: VerifySpec;
  /** Either pass dbPath (fresh single-run snapshotCopy + retainSnapshot, cleaned up automatically)
   *  OR pass a caller-managed snapshot handle (e.g. treeRun per-round snapshot cache). */
  dbPath?: string;
  snapshot?: SnapshotHandle;
  /** Engine version recorded in report.verifier.engine_version. */
  engineVersion?: string;
  /** Optional submission directory for file checkers (CLI only; HTTP rejects at boundary). */
  submissionDir?: string;
  /** Command checker allowlist (HTTP injects server allowlist; CLI omits -> engine default). */
  commandAllowlist?: string[];
  /** Hook invoked between VU checks (leased `--instance` keepAlive). */
  betweenChecks?: () => Promise<void>;
  /** Optional caller-supplied measurement producer provenance. */
  producer?: MeasurementProducer;
  /** Custom data_source.source override (HTTP uses `blob:<sha12>`; default uses snap.source). */
  dataSourceLabel?: string;
  /** Optional data_source.id (treeRun sets `snap.source || node.id` for Q8 target projection). */
  dataSourceId?: string;
  /** Archive policy after writing the report:
   *  - `false`/omitted: skip archiving (`--no-archive`, or `--instance` which archives after publish)
   *  - object: archive via `archiveRun`; `throwOnError: true` propagates (treeRun), `false` captures `archiveError`. */
  archive?: false | { flags?: Record<string, unknown>; throwOnError?: boolean };
}

export interface JudgeSpecResult {
  /** Raw report returned by `runVerify` before workspace enrichment. */
  report: VerifyReport;
  /** Persisted report with `data_source`, `provenance` (when applicable), and `payload_sha256`. */
  persisted: VerifyReport;
  /** Path where the persisted report JSON was written. */
  reportPath: string;
  /** Written submission-scans sidecar path, if any file checker scanned files. */
  scanFile?: string;
  /** Collected file scan records. */
  fileScans: FileScanRecord[];
  /** Snapshot metadata used for this judgment. */
  snapshot: { sha256: string; source: string };
  /** Archive receipt when archiving ran and succeeded. */
  archived?: ArchiveRunResult;
  /** Non-empty archive error message when archiving failed with `throwOnError: false`. */
  archiveError: string;
}

/**
 * Single verdict execution core shared by CLI `verify run`, `verify tree run` leaves, and HTTP `runViaHttp`.
 */
export async function executeSpecJudgment(opts: JudgeSpecOptions): Promise<JudgeSpecResult> {
  const owned = !opts.snapshot;
  let snap: SnapshotHandle;
  if (opts.snapshot) {
    snap = opts.snapshot;
  } else {
    if (!opts.dbPath) throw new SnapshotFailure("missing --db path");
    try {
      snap = snapshotCopy(opts.dbPath);
    } catch (e: any) {
      throw new SnapshotFailure(String(e?.message || e));
    }
    try {
      retainSnapshot(opts.verifyRoot, snap);
    } catch {
      // 快照留存失败不阻塞判定；只有 `--with snapshot` 归档会要求它
    }
  }

  const fileScans: FileScanRecord[] = [];
  let runner: SqliteRunner | undefined;
  let report: VerifyReport;
  try {
    runner = new SqliteRunner(snap.path);
    report = await runVerify(opts.spec, {
      runner,
      mode: "open",
      engineVersion: opts.engineVersion,
      ...(opts.submissionDir !== undefined ? { submissionDir: opts.submissionDir, onFileScan: (r) => fileScans.push(r) } : {}),
      ...(opts.commandAllowlist !== undefined ? { commandAllowlist: opts.commandAllowlist } : {}),
      ...(opts.betweenChecks ? { betweenChecks: opts.betweenChecks } : {}),
    });
  } catch (e) {
    throw new JudgeExecutionError(e);
  } finally {
    // #228/#327: close SQLite handle before any unlink attempt (Windows),
    // and always drop an owned single-run copy on both success and throw paths.
    try {
      runner?.close();
    } catch {
      /* already closed */
    }
    if (owned) snap.cleanup();
  }

  const dataSource: Record<string, unknown> = {
    kind: "sqlite-snapshot",
    ...(opts.dataSourceId !== undefined ? { id: opts.dataSourceId } : {}),
    sha256: snap.sha256,
    source: opts.dataSourceLabel ?? snap.source,
    captured_at: new Date().toISOString(),
  };
  const persisted = { ...report, data_source: dataSource } as VerifyReport;
  attachProducer(
    persisted,
    opts.producer,
    producerBaseline(opts.reportsDir, String(opts.spec.spec_id), report.verifier.spec_version),
  );
  persisted.payload_sha256 = payloadHash(persisted);

  const targetReportDir = opts.reportDir ?? opts.reportsDir;
  mkdirSync(targetReportDir, { recursive: true });
  const reportPath = join(targetReportDir, `${report.run_id}.json`);
  writeJson(reportPath, persisted);

  // #28: file-scan provenance (paths + per-file sha256). This is not
  // report evidence (contract 1.2 frozen); it rides as a workspace
  // sidecar and enters the archive as an item.
  let scanFile: string | undefined;
  if (fileScans.length) {
    mkdirSync(join(opts.verifyRoot, "submission-scans"), { recursive: true });
    scanFile = join(opts.verifyRoot, "submission-scans", `${report.run_id}.json`);
    writeJson(scanFile, {
      run_id: report.run_id,
      spec_id: report.spec_id,
      dir: opts.submissionDir,
      scans: fileScans,
    });
  }

  let archived: ArchiveRunResult | undefined;
  let archiveError = "";
  if (opts.archive) {
    const archiveSpec = { id: String(report.spec_id), version: report.verifier.spec_version };
    if (opts.archive.throwOnError) {
      archived = archiveRun(opts.verifyRoot, report.run_id, archiveSpec, opts.archive.flags ?? {});
    } else {
      try {
        archived = archiveRun(opts.verifyRoot, report.run_id, archiveSpec, opts.archive.flags ?? {});
      } catch (e: any) {
        archiveError = e?.message || String(e);
      }
    }
  }

  return {
    report,
    persisted,
    reportPath,
    scanFile,
    fileScans,
    snapshot: { sha256: snap.sha256, source: snap.source },
    archived,
    archiveError,
  };
}
