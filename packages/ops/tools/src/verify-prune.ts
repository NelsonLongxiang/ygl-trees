/**
 * Verify prune preserves reports, archive registrations, ZIPs and replay snapshots.
 * The retention rules classify reports for diagnostics. Deletion is limited to
 * superseded self-check history generated under a verifier repository's work/results/.
 * A dry run writes nothing, and --apply journals the entire deletion plan first.
 */
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Ctx } from "../../../core/database/src/types";
import { emitJson, bad, C, head, out, paint, table } from "../../../core/text/src/fmt";

export const PRUNE_FLAGS = ["keep-last", "keep-flips", "keep-runs-in", "min-age-minutes", "repo", "apply", "check-budget", "max-reports", "max-bytes"];
export const USAGE_PRUNE = "usage: verify prune [--repo <verifier-repo>]... [--keep-last N] [--keep-flips N] [--keep-runs-in <file|dir>]... [--min-age-minutes M] [--apply] | --check-budget [--repo <verifier-repo>]... [--max-reports N] [--max-bytes B]";
export const PRUNE_DEFAULTS = { keepLast: 10, keepFlips: 10, minAgeMinutes: 60 };
/** #259 C3: fleet storage leaf defaults — 2,000 report files and 1 GiB verify/ root. */
export const STORAGE_BUDGET_DEFAULTS = { maxReports: 2000, maxBytes: 1024 ** 3 } as const;
export const KEEP_REASONS = ["recent", "flip", "first", "pinned", "cited", "young", "unreadable"] as const;
export type KeepReason = (typeof KEEP_REASONS)[number];

export type StorageBreach = "reports_files" | "verify_bytes";

export interface StorageBudgetResult {
  member: string;
  repo?: string;
  root: string;
  reports_files: number;
  archives_files: number;
  verify_bytes: number;
  prune_log_entries: number;
  last_pruned_at: string | null;
  budget: { max_reports: number; max_bytes: number };
  over_budget: boolean;
  breaches: StorageBreach[];
  /** Paths that could not be read (`<path>: <code>`). Present only when the numbers above are incomplete; the verdict
   *  is then FAIL whatever they say. */
  unreadable?: string[];
  verdict: "PASS" | "FAIL";
}

export interface PruneOptions {
  keepLast: number;
  keepFlips: number;
  minAgeMinutes: number;
  pins: string[];
  repos: string[];
  apply: boolean;
}

/** Self-check history written once per run; the newest per case is kept. */
const SELFCHECK_HISTORY = /^selfcheck-(.+)--run_[0-9a-f]{12,64}\.json$/;

const RUN_TOKEN = /run_[0-9a-f]{12,64}/g;
/** Directories a pin walk never enters, wherever they sit. */
const SKIP_DIRS = new Set(["node_modules", ".git"]);
const CHUNK = 8 * 1024 * 1024;

const list = (v: unknown): unknown[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

/** The archive entries a sidecar lists, typed: { path?, filename?, ... } as the verifier writes them. */
const archivesOf = (doc: unknown): Array<{ path?: unknown; filename?: unknown }> =>
  (list((doc as { archives?: unknown } | null)?.archives) as unknown[]).filter((a): a is { path?: unknown; filename?: unknown } => !!a && typeof a === "object");

/** Flag checks only; the one filesystem touch is that each --keep-runs-in path exists — a mistyped pin would
 *  otherwise drop its runs silently, so it is a usage error (rc=2), refused before the verify root is read. */
export function prunePreflight(flags: Record<string, unknown>): string | null {
  if (flags["check-budget"] !== undefined && flags["check-budget"] !== true) {
    return `--check-budget takes no value — ${USAGE_PRUNE}`;
  }
  const checkBudget = flags["check-budget"] === true;
  if (checkBudget) {
    for (const conflict of ["apply", "keep-last", "keep-flips", "keep-runs-in", "min-age-minutes"] as const) {
      if (flags[conflict] !== undefined) return `--${conflict} cannot be combined with --check-budget — ${USAGE_PRUNE}`;
    }
    for (const [flag, re] of [["max-reports", /^[1-9]\d{0,9}$/], ["max-bytes", /^[1-9]\d{0,14}$/]] as const) {
      const v = flags[flag];
      if (v === undefined) continue;
      if (typeof v !== "string" || !re.test(v) || !Number.isSafeInteger(Number(v))) {
        return `--${flag} needs a positive integer ≥ 1 (got ${JSON.stringify(v)}) — ${USAGE_PRUNE}`;
      }
    }
  } else {
    for (const flag of ["max-reports", "max-bytes"] as const) {
      if (flags[flag] !== undefined) return `--${flag} only applies with --check-budget — ${USAGE_PRUNE}`;
    }
    for (const [flag, min] of [["keep-last", 1], ["keep-flips", 0], ["min-age-minutes", 0]] as const) {
      const v = flags[flag];
      if (v === undefined) continue;
      if (typeof v !== "string" || !/^\d{1,6}$/.test(v) || Number(v) < min) return `--${flag} needs an integer ≥ ${min} (got ${JSON.stringify(v)}) — ${USAGE_PRUNE}`;
    }
    if (flags.apply !== undefined && flags.apply !== true) return `--apply takes no value — ${USAGE_PRUNE}`;
    for (const pin of list(flags["keep-runs-in"])) {
      if (typeof pin !== "string" || !pin.trim()) return `--keep-runs-in needs a file or folder path — ${USAGE_PRUNE}`;
      if (!existsSync(pin)) return `--keep-runs-in path not found: ${pin} (a missing pin would drop the runs it names)`;
    }
  }
  for (const repo of list(flags.repo)) {
    if (typeof repo !== "string" || !repo.trim()) return `--repo needs a verifier repository path — ${USAGE_PRUNE}`;
    for (const part of [["state", "home", "verify"], ["work", "results", "latest.json"]]) {
      if (!existsSync(join(repo, ...part))) return `--repo ${repo} is not a verifier repository: ${part.join("/")} is missing`;
    }
  }
  return null;
}

export function parsePruneOptions(flags: Record<string, unknown>): PruneOptions {
  const int = (k: string, d: number) => (flags[k] === undefined ? d : Number(flags[k]));
  return {
    keepLast: int("keep-last", PRUNE_DEFAULTS.keepLast),
    keepFlips: int("keep-flips", PRUNE_DEFAULTS.keepFlips),
    minAgeMinutes: int("min-age-minutes", PRUNE_DEFAULTS.minAgeMinutes),
    pins: list(flags["keep-runs-in"]).map((p) => resolve(String(p))),
    repos: list(flags.repo).map((p) => resolve(String(p))),
    apply: flags.apply === true,
  };
}

interface RunRecord {
  run_id: string;
  spec_id: string;
  spec_version: number;
  overall: string;
  finished: string;
  at: number;
  snapshot: string;
}

export interface PrunePlan {
  root: string;
  options: PruneOptions;
  reports: { total: number; keep: number; delete: number; unreadable: number };
  kept_by: Record<KeepReason, number>;
  pinned_runs: number;
  /** Files and folders scanned for pins beyond --keep-runs-in (a repo's results and ledger). */
  pin_paths: number;
  /** Report files outside every keep rule, oldest first. A report is a deletion candidate only when nothing
   *  retained still cites it: a newer run's snapshot naming it as an aggregate keeps it (see "cited"). */
  reports_delete: string[];
  /** A sidecar (archives/<run>.json) and its zips go only with their own superseded report. */
  archives: { sidecars: string[]; zips: string[] };
  snapshots: { total: number; keep: number; delete: string[]; orphan: number; orphan_bytes: number };
  bytes: { reports: number; archives: number; snapshots: number; total: number };
  specs: Array<{ spec_id: string; total: number; keep: number; delete: number; oldest_deleted: string; newest_deleted: string }>;
  /** Run ids outside the reporting retention window, oldest first (kept by name for older callers). */
  outsideRetention: string[];
  /** The run latest.json names as the verdict of the round: kept whatever the window says ("" when none). */
  root_run_id: string;
}

function size(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function names(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function hex(sha: unknown): string {
  const s = String(sha ?? "").replace(/^sha256:/, "");
  return /^[0-9a-f]{64}$/.test(s) ? s : "";
}

/** Compare archive paths by the file they reach, including aliases and relocated archives. */
function zipPath(p: string): string {
  try { return realpathSync(p); } catch { return resolve(p); }
}

/** Is `file` a regular file inside `dir`, once links on both sides are resolved? A zip reached through a link or
 *  junction that leaves `archives/` sits outside it, whatever the path says (8fa2844 P1-2). */
function insideRoot(dir: string, file: string): boolean {
  let realDir: string;
  let realFile: string;
  try {
    realDir = realpathSync(dir);
    realFile = realpathSync(file);
  } catch {
    return false;
  }
  const rel = relative(realDir, realFile);
  return !!rel && !rel.startsWith("..") && !isAbsolute(rel);
}

/** Every run id a text names, plus the 16- and 12-hex prefixes of each token: an id glued to more hex (a binary
 *  neighbour, a longer token) is still that id. Over-pinning only keeps a superseded report longer; a missed pin deletes evidence. */
function addRunTokens(text: string, into: Set<string>): void {
  for (const m of text.matchAll(RUN_TOKEN)) {
    into.add(m[0]);
    into.add(m[0].slice(0, 20));
    into.add(m[0].slice(0, 16));
  }
}

/** A pin source that cannot be read stops the whole prune before anything is deleted: an unread pin could name a
 *  run that must stay, so "could not read" never means "no pins" (dfcf886 review P1). */
export class PinSourceError extends Error {}
const pinFail = (path: string, e: any): never => {
  throw new PinSourceError(`cannot read pin source ${path}: ${e?.code || e?.message || e} — nothing was deleted; fix the file's permissions or remove it, then rerun`);
};

/** Scan one file of any type and size for run ids: bytes read as latin1 in chunks (ids inside SQLite ledgers and
 *  zips count), with an overlap so a token split across chunks is still seen. A file that cannot be opened or read
 *  throws PinSourceError. */
export function scanFileForRunIds(file: string, into: Set<string>): void {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch (e) {
    return pinFail(file, e);
  }
  try {
    const buf = Buffer.alloc(CHUNK);
    let carry = "";
    for (;;) {
      let n: number;
      try {
        n = readSync(fd, buf, 0, CHUNK, null);
      } catch (e) {
        return pinFail(file, e);
      }
      if (n <= 0) break;
      const text = carry + buf.toString("latin1", 0, n);
      addRunTokens(text, into);
      carry = text.slice(-80);
    }
  } finally {
    closeSync(fd);
  }
}

/** Every run id named in the given files and folders (recursively, any file type, symlinks followed once).
 *  `skip` leaves out paths the caller knows are not evidence (the verify root itself, self-check working copies).
 *  Anything in scope that cannot be resolved, listed or read — a broken link, a folder or file without permission —
 *  throws PinSourceError; only an entry that disappeared between listing and reading (gone, not even a link) is passed. */
export function pinnedRunIds(paths: string[], into = new Set<string>(), skip: (path: string) => boolean = () => false): Set<string> {
  const seen = new Set<string>();
  const visit = (p: string) => {
    if (skip(p)) return;
    let real: string;
    let st;
    try {
      real = realpathSync(p);
      st = statSync(real);
    } catch (e: any) {
      if (e?.code === "ENOENT") {
        try {
          lstatSync(p);
        } catch {
          return; // vanished between listing and reading: nothing left to pin from
        }
      }
      return pinFail(p, e);
    }
    if (seen.has(real)) return;
    seen.add(real);
    if (st.isFile()) return scanFileForRunIds(real, into);
    if (!st.isDirectory()) return;
    let entries: string[];
    try {
      entries = readdirSync(real);
    } catch (e) {
      return pinFail(p, e);
    }
    for (const name of entries) if (!SKIP_DIRS.has(name)) visit(join(p, name));
  };
  for (const p of paths) visit(p);
  return into;
}

function readReport(file: string): RunRecord | null {
  try {
    const r = JSON.parse(readFileSync(file, "utf8"));
    const runId = basename(file, ".json");
    if (r?.run_id !== runId || typeof r.spec_id !== "string") return null;
    const finished = String(r.finished ?? r.started ?? "");
    const at = Date.parse(finished);
    return {
      run_id: runId,
      spec_id: r.spec_id,
      spec_version: Number(r.verifier?.spec_version ?? r.spec_version ?? 0),
      overall: String(r.overall ?? ""),
      finished,
      at: Number.isFinite(at) ? at : statSync(file).mtimeMs,
      snapshot: hex(r.data_source?.sha256),
    };
  } catch {
    return null;
  }
}

export function planPrune(root: string, options: PruneOptions, extraPins: Iterable<string> = [], now = Date.now(), pinPaths: string[] = [], skip?: (path: string) => boolean, finalRunIds: Iterable<string> = []): PrunePlan {
  const reportsDir = join(root, "reports");
  const snapsDir = join(root, "snapshots");

  const pins = pinnedRunIds([...options.pins, ...pinPaths], new Set(extraPins), skip);
  for (const dir of ["graduations", "tree-reports"]) {
    for (const n of names(join(root, dir)).filter((f) => f.endsWith(".json"))) {
      const text = readFileSync(join(root, dir, n), "utf8");
      addRunTokens(text, pins);
    }
  }

  const reasons = new Map<string, Set<KeepReason>>();
  const keep = (id: string, why: KeepReason) => {
    let s = reasons.get(id);
    if (!s) reasons.set(id, (s = new Set()));
    s.add(why);
  };
  const bySpec = new Map<string, RunRecord[]>();
  const all: RunRecord[] = [];
  const byId = new Map<string, RunRecord>();
  let unreadable = 0;
  const youngBefore = now - options.minAgeMinutes * 60_000;
  for (const n of names(reportsDir).filter((f) => f.endsWith(".json"))) {
    const rec = readReport(join(reportsDir, n));
    if (!rec) {
      unreadable++;
      keep(basename(n, ".json"), "unreadable");
      // Retain the pin diagnostic even when a report cannot be parsed.
      try {
        const text = readFileSync(join(reportsDir, n), "latin1");
        addRunTokens(text, pins);
      } catch {
        /* vanished between listing and reading */
      }
      continue;
    }
    all.push(rec);
    byId.set(rec.run_id, rec);
    if (!bySpec.has(rec.spec_id)) bySpec.set(rec.spec_id, []);
    bySpec.get(rec.spec_id)!.push(rec);
    if (rec.at > youngBefore) keep(rec.run_id, "young");
  }
  for (const rec of all) if (pins.has(rec.run_id)) keep(rec.run_id, "pinned");

  for (const runs of bySpec.values()) {
    runs.sort((a, b) => a.at - b.at || a.run_id.localeCompare(b.run_id));
    for (const r of runs.slice(-options.keepLast)) keep(r.run_id, "recent");
    const flips: number[] = [];
    for (let i = 1; i < runs.length; i++) if (runs[i].overall !== runs[i - 1].overall) flips.push(i);
    for (const i of options.keepFlips ? flips.slice(-options.keepFlips) : []) {
      keep(runs[i - 1].run_id, "flip");
      keep(runs[i].run_id, "flip");
    }
    const seen = new Set<number>();
    for (const r of runs) if (!seen.has(r.spec_version)) (seen.add(r.spec_version), keep(r.run_id, "first"));
  }

  // The round's verdict run (latest.json root_run_id) is the report a reader is sent to. Keep it whatever the
  // window says, then let the cited chain below carry whatever it aggregates.
  let rootRunId = "";
  for (const id of finalRunIds) if (byId.has(id)) keep((rootRunId = id), "pinned");

  // cited: a kept run's retained snapshot names the runs it aggregates; keep them, and what they cite, transitively
  const scanned = new Set<string>();
  const queue = all.filter((r) => reasons.has(r.run_id));
  while (queue.length) {
    const r = queue.pop()!;
    if (!r.snapshot || scanned.has(r.snapshot)) continue;
    scanned.add(r.snapshot);
    const cited = new Set<string>();
    for (const f of [join(snapsDir, `${r.snapshot}.sqlite`), join(snapsDir, `${r.snapshot.slice(0, 12)}.sqlite`)]) if (existsSync(f)) scanFileForRunIds(f, cited);
    for (const id of cited) {
      const child = byId.get(id);
      if (!child || reasons.has(id)) continue;
      keep(id, "cited");
      queue.push(child);
    }
  }

  const outsideRetention = all.filter((r) => !reasons.has(r.run_id)).sort((a, b) => a.at - b.at || a.run_id.localeCompare(b.run_id));

  const referenced = new Set(all.map((r) => r.snapshot).filter(Boolean));
  // retainSnapshot names files by the full sha; older homes may hold 12-hex short names (archive.ts reads both)
  const byShort = new Map([...referenced].map((s) => [s.slice(0, 12), s]));
  const snapFiles = names(snapsDir).filter((f) => f.endsWith(".sqlite"));
  let orphan = 0;
  let orphanBytes = 0;
  for (const f of snapFiles) {
    const stem = basename(f, ".sqlite");
    const full = stem.length === 64 ? stem : byShort.get(stem) ?? "";
    if (!full || !referenced.has(full)) {
      orphan++;
      orphanBytes += size(join(snapsDir, f));
    }
  }

  const kept_by = Object.fromEntries(KEEP_REASONS.map((k) => [k, 0])) as Record<KeepReason, number>;
  for (const s of reasons.values()) for (const k of s) kept_by[k]++;
  const keptRuns = new Set(reasons.keys());

  // Reclaim: a superseded report goes with the sidecar that lists its archives, those zips and its snapshot —
  // but only what no kept report still needs. Archives outside the verify root, shared by a kept sidecar, or
  // named by an unreadable report's sidecar stay: a zip is sealed evidence and may live in another home.
  const archivesDir = join(root, "archives");
  const sidecars = names(archivesDir).filter((n) => n.endsWith(".json")).map((n) => join(archivesDir, n));
  const keptSidecars = sidecars.filter((p) => keptRuns.has(basename(p, ".json")) || !byId.has(basename(p, ".json")));
  const retainedZips = new Set<string>();
  for (const p of keptSidecars) {
    try {
      const doc = JSON.parse(readFileSync(p, "utf8"));
      for (const a of archivesOf(doc)) {
        if (typeof a?.path !== "string") continue;
        retainedZips.add(zipPath(a.path));
        // A kept run may name a zip of this archives/ by a path from another machine: match it by filename here.
        if (typeof a?.filename === "string" && a.filename) retainedZips.add(zipPath(join(archivesDir, a.filename)));
      }
    } catch { /* unreadable sidecar: its zips are protected below by name */ }
  }
  // A sidecar whose run has no readable report cannot be classed: what it lists is never a candidate, because a
  // missed pin deletes evidence. (Superseded runs with a readable report are handled by the reclaim loop below.)
  const unreadableSidecars = sidecars.filter((p) => !byId.has(basename(p, ".json")) && !keptSidecars.includes(p));
  for (const p of unreadableSidecars) {
    try {
      const doc = JSON.parse(readFileSync(p, "utf8"));
      for (const a of archivesOf(doc)) {
        if (typeof a?.path === "string") retainedZips.add(zipPath(a.path));
        if (typeof a?.filename === "string" && a.filename) retainedZips.add(zipPath(join(archivesDir, a.filename)));
      }
    } catch { /* an unreadable sidecar: keep every zip by run prefix below */ }
  }
  const reclaim = outsideRetention.map((r) => r.run_id);
  const sidecarsDelete: string[] = [];
  const zipsDelete: string[] = [];
  let archiveBytes = 0;
  for (const id of reclaim) {
    const sidecar = join(archivesDir, `${id}.json`);
    if (!existsSync(sidecar)) continue;
    sidecarsDelete.push(sidecar);
    archiveBytes += size(sidecar);
    let doc: any;
    try { doc = JSON.parse(readFileSync(sidecar, "utf8")); } catch { continue; }
    for (const a of archivesOf(doc)) {
      if (typeof a?.path !== "string" || !a.path) continue;
      let p = resolve(a.path);
      // A copied verify root can retain absolute paths from the original host.
      if (!existsSync(p) && typeof a.filename === "string" && /^[^/\\:]+\.zip$/i.test(a.filename)) {
        p = join(archivesDir, a.filename);
      }
      if (retainedZips.has(zipPath(p))) continue;
      if (!insideRoot(archivesDir, p)) continue; // stored elsewhere, or reached through a link that leaves: not ours
      if (!lstatSync(p, { throwIfNoEntry: false })?.isFile()) continue; // a link or a directory is never a zip to remove
      if (zipsDelete.includes(p)) continue;
      zipsDelete.push(p);
      archiveBytes += size(p);
    }
  }
  const snapKeep = new Set(all.filter((r) => keptRuns.has(r.run_id)).map((r) => r.snapshot).filter(Boolean));
  const snapsDelete: string[] = [];
  let snapBytes = 0;
  for (const id of reclaim) {
    const s = byId.get(id)?.snapshot ?? "";
    if (!s || snapKeep.has(s)) continue;
    for (const file of [`${s}.sqlite`, `${s.slice(0, 12)}.sqlite`]) {
      const p = join(snapsDir, file);
      if (!snapsDelete.includes(p) && existsSync(p)) { snapsDelete.push(p); snapBytes += size(p); }
    }
  }
  const reportsDelete = reclaim.map((id) => join(reportsDir, `${id}.json`));
  const reportBytes = reportsDelete.reduce((n, p) => n + (existsSync(p) ? size(p) : 0), 0);
  const deletedBySpec = new Map<string, string[]>();
  for (const id of reclaim) (deletedBySpec.get(byId.get(id)!.spec_id) ?? deletedBySpec.set(byId.get(id)!.spec_id, []).get(byId.get(id)!.spec_id)!).push(id);
  const specs = [...bySpec.entries()].map(([spec_id, runs]) => {
    const gone = (deletedBySpec.get(spec_id) ?? []).sort((x, y) => byId.get(x)!.at - byId.get(y)!.at);
    return { spec_id, total: runs.length, keep: runs.length - gone.length, delete: gone.length, oldest_deleted: gone[0] ?? "", newest_deleted: gone[gone.length - 1] ?? "" };
  }).sort((a, b) => a.spec_id.localeCompare(b.spec_id));
  // Evidence an interrupted earlier attempt left behind joins the plan here (its report is gone, so no rule
  // above could see the run): the dry run lists it, --apply removes it, the journal records it — one list.
  for (const p of orphanedEvidence(root, safeText(join(root, "prune-log.jsonl")))) {
    const kind = p.endsWith(".json") ? sidecarsDelete : p.endsWith(".zip") ? zipsDelete : snapsDelete;
    if (!kind.includes(p)) { kind.push(p); archiveBytes += size(p); }
  }

  return {
    root,
    options,
    reports: { total: all.length + unreadable, keep: all.length + unreadable - reclaim.length, delete: reclaim.length, unreadable },
    root_run_id: rootRunId,
    kept_by,
    pinned_runs: pins.size,
    pin_paths: pinPaths.length,
    reports_delete: reportsDelete,
    archives: { sidecars: sidecarsDelete, zips: zipsDelete },
    snapshots: { total: snapFiles.length, keep: snapFiles.length - orphan, delete: snapsDelete, orphan, orphan_bytes: orphanBytes },
    bytes: { reports: reportBytes, archives: archiveBytes, snapshots: snapBytes, total: reportBytes + archiveBytes + snapBytes },
    specs,
    outsideRetention: reclaim,
  };
}

export interface VerifyStorageSnapshot {
  reports_files: number;
  archives_files: number;
  verify_bytes: number;
}

export interface PruneResult {
  deleted: { reports: number; sidecars: number; zips: number; snapshots: number; selfcheck_history: number };
  failed: string[];
  log: string;
  storage_before: VerifyStorageSnapshot;
  storage_after: VerifyStorageSnapshot;
}

type PruneFiles = { reports: string[]; sidecars: string[]; zips: string[]; snapshots: string[]; selfcheck_history: string[] };
/** The evidence kinds a plan may delete, in the order they are removed: a report first, then what only it used. */
const EVIDENCE_KINDS = ["reports", "sidecars", "zips", "snapshots"] as const;
type PruneTarget = { plan: PrunePlan; history?: HistoryPlan | null; repo?: string | null };
type PruneJournal = {
  path: string;
  fd: number;
  attempt_id: string;
  storage_before: VerifyStorageSnapshot;
  files: PruneFiles;
  bytesWritten: number;
};

function writePruneRecord(journal: PruneJournal, record: Record<string, unknown>, prefix = ""): void {
  const line = prefix + JSON.stringify({ attempt_id: journal.attempt_id, ...record }) + "\n";
  try {
    appendFileSync(journal.fd, line, "utf8");
    fsyncSync(journal.fd);
    journal.bytesWritten += Buffer.byteLength(line);
  } catch (e) {
    throw new Error(`prune journal write failed for ${journal.path}: ${String(e)}`, { cause: e });
  }
}

type PendingDeletion = { attempt_id: string; kind: keyof PruneResult["deleted"]; path: string };

function pendingPruneDeletions(log: string): PendingDeletion[] {
  const pending = new Map<string, PendingDeletion>();
  for (const line of log.split("\n")) {
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; } // An interrupted append can leave a torn line.
    if (typeof record?.attempt_id !== "string" || typeof record.path !== "string") continue;
    const key = JSON.stringify([record.attempt_id, record.kind, record.path]);
    switch (record.event) {
      case "deleting":
        pending.set(key, { attempt_id: record.attempt_id, kind: record.kind, path: record.path });
        break;
      case "deleted":
      case "delete_failed":
      case "reconciled":
        pending.delete(key);
        break;
    }
  }
  return [...pending.values()];
}
/** Every earlier plan record in the journal, in order: each names the files that attempt meant to remove. */
function earlierPlans(log: string): Array<{ attempt_id: string; files: Record<string, unknown> }> {
  const plans: Array<{ attempt_id: string; files: Record<string, unknown> }> = [];
  for (const line of log.split("\n")) {
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; } // An interrupted append can leave a torn line.
    if (record?.event === "plan" && typeof record.attempt_id === "string" && record.files && typeof record.files === "object") plans.push(record);
  }
  return plans;
}

const asFiles = (v: unknown): string[] => (Array.isArray(v) ? v.filter((p): p is string => typeof p === "string") : []);

/** Evidence an interrupted earlier attempt listed but never removed, left behind once its report is gone: an
 *  attempt that stopped right after unlinking a report leaves that run's sidecar, its zip and its snapshot on disk,
 *  and the next plan no longer knows the run. Only files that are on disk right now are named — what a completed
 *  attempt removed is history, not a candidate — and apply re-checks each one against what is on disk then. */
function orphanedEvidence(root: string, log: string): string[] {
  const live = new Set(names(join(root, "reports")).filter((n) => n.endsWith(".json")).map((n) => basename(n, ".json")));
  const out: string[] = [];
  for (const plan of earlierPlans(log)) {
    const files = plan.files;
    const reached = asFiles(files.reports).some((p) => !live.has(basename(p, ".json")));
    if (!reached) continue; // none of its reports is gone: that attempt never got as far as deleting
    for (const kind of ["sidecars", "zips", "snapshots"]) {
      for (const p of asFiles(files[kind])) {
        if (out.includes(p) || !insideRoot(root, p)) continue;
        if (lstatSync(p, { throwIfNoEntry: false })?.isFile()) out.push(p);
      }
    }
  }
  return out;
}

/** A sidecar read as JSON, or null when it is gone or unreadable: nothing more to add from it. */
const safeJson = (file: string): unknown => {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
};

/** The journal as text, or "" when there is none yet: a first prune has nothing left behind to pick up. */
const safeText = (file: string): string => {
  try { return readFileSync(file, "utf8"); } catch { return ""; }
};

function reconcilePruneJournal(target: PruneTarget, journal: PruneJournal, pending: PendingDeletion[], at: string): void {
  if (!pending.length) return;
  const { root } = target.plan;
  const dirs = new Map<keyof PruneResult["deleted"], string>([
    ["reports", join(root, "reports")],
    ["sidecars", join(root, "archives")],
    ["zips", join(root, "archives")],
    ["snapshots", join(root, "snapshots")],
  ]);
  if (target.repo) dirs.set("selfcheck_history", join(target.repo, "work", "results"));
  for (const entry of pending) {
    const dir = dirs.get(entry.kind);
    if (!dir || !isAbsolute(entry.path)) continue;
    let directory = dir;
    try { directory = realpathSync(dir); } catch (e: any) { if (e?.code !== "ENOENT") throw e; }
    let parent = dirname(entry.path);
    try { parent = realpathSync(parent); } catch (e: any) { if (e?.code !== "ENOENT") throw e; }
    const rel = relative(directory, join(parent, basename(entry.path)));
    if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) continue;
    const observed = lstatSync(entry.path, { throwIfNoEntry: false }) ? "present" : "missing";
    writePruneRecord(journal, { event: "reconciled", ...entry, at, observed });
  }
}

function withPruneJournals<T>(targets: PruneTarget[], now: Date, apply: (journals: PruneJournal[]) => T): T {
  const journals: PruneJournal[] = [];
  try {
    for (const { plan, history } of targets) {
      const path = join(plan.root, "prune-log.jsonl");
      const storage_before = snapshotVerifyStorage(plan.root);
      const entry = lstatSync(path, { throwIfNoEntry: false });
      if (entry && !entry.isFile()) throw new Error(`prune journal is not a regular file: ${path}`);
      const fd = openSync(path, "a+");
      journals.push({ path, fd, attempt_id: randomUUID(), storage_before, bytesWritten: 0, files: {
        reports: plan.reports_delete, sidecars: plan.archives.sidecars, zips: plan.archives.zips, snapshots: plan.snapshots.delete,
        selfcheck_history: history?.delete ?? [],
      } });
      if (!fstatSync(fd).isFile()) throw new Error(`prune journal is not a regular file: ${path}`);
    }
    const at = now.toISOString();
    const pending = journals.map((journal) => {
      // Read before appending, which advances the descriptor's offset. Separate any torn tail from the new plan.
      const previous = readFileSync(journal.fd, "utf8");
      const prefix = previous && !previous.endsWith("\n") ? "\n" : "";
      writePruneRecord(journal, { event: "plan", at, files: journal.files }, prefix);
      return pendingPruneDeletions(previous);
    });
    for (const [i, target] of targets.entries()) reconcilePruneJournal(target, journals[i], pending[i], at);
    return apply(journals);
  } finally {
    for (const { fd } of journals) closeSync(fd);
  }
}

/** Reports and archives are evidence. Each phase sees the files still on disk after the preceding phase,
 *  including failed deletions and files written after planning. A surviving reference protects its evidence. */
function stillReclaimable(plan: PrunePlan, kind: (typeof EVIDENCE_KINDS)[number], file: string): boolean {
  const { root } = plan;
  const dir = kind === "reports" ? "reports" : kind === "snapshots" ? "snapshots" : "archives";
  if (!insideRoot(join(root, dir), file)) return false;
  if (kind === "reports") return true;
  const liveReports = new Set<string>();
  const cited = new Set<string>();
  let reportNames: string[];
  try {
    reportNames = readdirSync(join(root, "reports"));
  } catch (e: any) {
    // An unreadable reports directory is not an empty one. Keep every planned sidecar, ZIP and snapshot.
    throw Object.assign(new Error("cannot enumerate surviving reports"), { code: "PRUNE_ENUM", enumerationError: e, listed: join(root, "reports") });
  }
  for (const n of reportNames) {
    if (!n.endsWith(".json")) continue;
    liveReports.add(basename(n, ".json"));
    const report = join(root, "reports", n);
    const r = readReport(report);
    // A planned report that survived deletion may no longer be readable. Preserve snapshots until
    // its references can be determined, even if some unrelated reports were successfully removed.
    if (!r && kind === "snapshots" && plan.reports_delete.includes(report)) return false;
    if (r?.snapshot) for (const s of [r.snapshot, r.snapshot.slice(0, 12)]) cited.add(join(root, "snapshots", s + ".sqlite"));
  }
  if (kind === "sidecars") return !liveReports.has(basename(file, ".json"));
  if (kind === "snapshots") return !cited.has(resolve(file));
  let archiveNames: string[];
  try {
    archiveNames = readdirSync(join(root, "archives"));
  } catch (e: any) {
    throw Object.assign(new Error("cannot enumerate surviving archives"), { code: "PRUNE_ENUM", enumerationError: e, listed: join(root, "archives") });
  }
  for (const n of archiveNames) {
    if (!n.endsWith(".json")) continue;
    const p = join(root, "archives", n);
    try {
      for (const a of archivesOf(JSON.parse(readFileSync(p, "utf8")))) {
        if (typeof a?.path !== "string") continue;
        cited.add(zipPath(a.path));
        if (typeof a?.filename === "string" && a.filename) cited.add(zipPath(join(root, "archives", a.filename)));
      }
    } catch {
      // An unreadable sidecar that was supposed to be deleted can still own a planned ZIP.
      if (plan.archives.sidecars.includes(p)) return false;
    }
  }
  return !cited.has(zipPath(file));
}

/** Carry out a plan: superseded reports with their own sidecar, zips and snapshot, then the self-check history. */
export function applyPrune(plan: PrunePlan, history?: HistoryPlan, now = new Date()): PruneResult {
  const target = { plan, history, repo: history?.repo };
  return withPruneJournals([target], now, ([journal]) => executePrune(target, journal, now));
}

function executePrune({ plan, history }: PruneTarget, journal: PruneJournal, now: Date): PruneResult {
  const { root } = plan;
  const { path: log, storage_before, files } = journal;
  const deleted = { reports: 0, sidecars: 0, zips: 0, snapshots: 0, selfcheck_history: 0 };
  const failed: string[] = [];
  const enumerationFailed = new Set<string>();
  let reportsUnreadable = false;
  const noteReportsUnreadable = (e: any) => {
    reportsUnreadable = true;
    const error = String(e?.code || e?.message || e);
    const failure = join(root, "reports") + ": " + error;
    if (!failed.includes(failure)) failed.push(failure);
  };
  const results = history && selfcheckResults(history.repo);
  for (const kind of EVIDENCE_KINDS) {
    for (const file of files[kind]) {
      if (!reportsUnreadable) {
        try { readdirSync(join(root, "reports")); }
        catch (e: any) { noteReportsUnreadable(e); }
      }
      if (reportsUnreadable) { writePruneRecord(journal, { event: "kept", kind, path: file, reason: "enumeration failed" }); continue; }
      let reclaimable: boolean;
      try {
        reclaimable = stillReclaimable(plan, kind, file);
      } catch (e: any) {
        if (e?.code !== "PRUNE_ENUM") throw e;
        const error = String(e.enumerationError?.code || e.enumerationError?.message || e.message);
        const listed = e.listed;
        const failure = listed + ": " + error;
        if (!enumerationFailed.has(failure)) {
          enumerationFailed.add(failure);
          failed.push(failure);
        }
        writePruneRecord(journal, { event: "kept", kind, path: file, reason: "enumeration failed: " + error });
        continue;
      }
      if (!reclaimable) {
        writePruneRecord(journal, { event: "kept", kind, path: file, reason: "cited after planning" });
        continue;
      }
      const entry = { kind, path: file };
      writePruneRecord(journal, { event: "deleting", ...entry });
      try {
        unlinkSync(file);
      } catch (e: any) {
        const error = String(e?.code || e?.message || e);
        if (e?.code !== "ENOENT") failed.push(file + ": " + error);
        writePruneRecord(journal, { event: "delete_failed", ...entry, error });
        continue;
      }
      deleted[kind]++;
      writePruneRecord(journal, { event: "deleted", ...entry });
    }
  }
  for (const file of files.selfcheck_history) {
    const dir = dirname(file);
    if (!results || dir !== results || !SELFCHECK_HISTORY.test(basename(file))) {
      failed.push(file + ": outside self-check results");
      continue;
    }
    const entry = { kind: "selfcheck_history", path: file };
    writePruneRecord(journal, { event: "deleting", ...entry });
    try {
      unlinkSync(file);
    } catch (e: any) {
      const error = String(e?.code || e?.message || e);
      if (e?.code !== "ENOENT") failed.push(file + ": " + error);
      writePruneRecord(journal, { event: "delete_failed", ...entry, error });
      continue;
    }
    deleted.selfcheck_history++;
    writePruneRecord(journal, { event: "deleted", ...entry });
  }
  // The list index mirrors reports/ and archives/. This command stays free of the index module (a --repo node may
  // have no database at all), so it only leaves the dirty marker that module defines: the next `verify list`
  // reconciles first and never names a run whose files are gone; until then reads refuse the stale index.
  if (deleted.reports) {
    try {
      writeFileSync(join(root, ".list-index-dirty"), process.pid + ":" + Date.now() + ":" + Math.random(), { mode: 0o600 });
    } catch { /* no index was ever built here, or the root is read-only: nothing to reconcile */ }
  }
  let storage_after: VerifyStorageSnapshot;
  try {
    const storageUnread = new Set<string>();
    storage_after = snapshotVerifyStorage(root, storageUnread);
    for (const line of storageUnread) if (!failed.includes(line)) failed.push(line);
  } catch (e: any) {
    failed.push(root + ": " + String(e?.code || e?.message || e));
    storage_after = storage_before;
  }
  // Keep the cleaning delta comparable to earlier summaries by excluding this attempt's log growth.
  storage_after.verify_bytes -= journal.bytesWritten;
  writePruneRecord(journal, {
    event: "complete",
    at: now.toISOString(),
    policy: { keep_last: plan.options.keepLast, keep_flips: plan.options.keepFlips, min_age_minutes: plan.options.minAgeMinutes, pins: plan.options.pins },
    deleted,
    bytes: plan.bytes.total + (history?.bytes ?? 0),
    storage_before,
    storage_after,
    specs: plan.specs.filter((s) => s.delete).map(({ spec_id, delete: n, oldest_deleted, newest_deleted }) => ({ spec_id, deleted: n, oldest_deleted, newest_deleted })),
    run_ids_sha256: createHash("sha256").update(files.reports.map((p) => basename(p, ".json")).sort().join("\n")).digest("hex"),
    failed: failed.length,
  });
  return { deleted, failed, log, storage_before, storage_after };
}

/** The JSON face of a plan (sets and absolute file lists stay out; counts and bytes go in). */
export function planView(plan: PrunePlan) {
  return {
    root: plan.root,
    policy: { keep_last: plan.options.keepLast, keep_flips: plan.options.keepFlips, min_age_minutes: plan.options.minAgeMinutes, pins: plan.options.pins, pin_paths: plan.pin_paths, pinned_runs: plan.pinned_runs },
    reports: plan.reports,
    kept_by: plan.kept_by,
    root_run_id: plan.root_run_id || null,
    archives: { sidecars_delete: plan.archives.sidecars.length, zips_delete: plan.archives.zips.length },
    snapshots: { total: plan.snapshots.total, keep: plan.snapshots.keep, delete: plan.snapshots.delete.length, orphan: plan.snapshots.orphan, orphan_bytes: plan.snapshots.orphan_bytes },
    bytes: plan.bytes,
    specs: plan.specs,
  };
}

export interface RepoTarget {
  repo: string;
  /** The repo's verify root, `state/home/verify`. */
  root: string;
  /** Pin sources: the whole repository, filtered by `skip`. */
  pinPaths: string[];
  /** Leaves out `state/` (the verify root itself), self-check working copies under `work/` and the self-check history. */
  skip: (path: string) => boolean;
  /** latest.json's root_run_id: the report the round's verdict names, kept whatever the retention window says. */
  finalRunIds: string[];
}

/** The fleet layout of a verifier repository (contract ygl-verifier-latest/1). Throws when latest.json says otherwise. */
export function repoTarget(repo: string): RepoTarget {
  const results = join(repo, "work", "results");
  let contract: unknown;
  let latest: any;
  try {
    latest = JSON.parse(readFileSync(join(results, "latest.json"), "utf8"));
    contract = latest?.contract;
  } catch (e: any) {
    throw new Error(`${repo}: work/results/latest.json is unreadable (${e?.message || e})`);
  }
  if (contract !== "ygl-verifier-latest/1") throw new Error(`${repo}: work/results/latest.json is not ygl-verifier-latest/1 (contract ${JSON.stringify(contract)})`);
  const rootRun = latest?.root_run_id;
  const finalRunIds = typeof rootRun === "string" && rootRun ? [rootRun] : [];
  const state = join(repo, "state");
  const work = join(repo, "work") + sep;
  const skip = (p: string) => {
    if (p === state) return true;
    if (!p.startsWith(work)) return false;
    const name = basename(p);
    // self-check rounds write their raw/snap/results under selfcheck-*; the per-case latest file and the fixture
    // summary in results are files, kept as pins unless they are history (one file per run)
    return SELFCHECK_HISTORY.test(name) || (name.startsWith("selfcheck-") && !name.endsWith(".json"));
  };
  return { repo, root: join(repo, "state", "home", "verify"), pinPaths: [repo], skip, finalRunIds };
}

export interface HistoryPlan {
  repo: string;
  total: number;
  keep: number;
  delete: string[];
  bytes: number;
}

/** Only direct work/results directories belong to this verifier's build outputs. */
function selfcheckResults(repo: string): string | undefined {
  const work = join(repo, "work");
  const results = join(work, "results");
  if (lstatSync(work, { throwIfNoEntry: false })?.isDirectory()
    && lstatSync(results, { throwIfNoEntry: false })?.isDirectory()) return results;
  return undefined;
}

/** Self-check history in work/results: keep the newest regular file of each case. */
export function planSelfcheckHistory(repo: string): HistoryPlan {
  const results = selfcheckResults(repo);
  if (!results) return { repo, total: 0, keep: 0, delete: [], bytes: 0 };
  const byCase = new Map<string, Array<{ file: string; mtime: number }>>();
  for (const n of names(results)) {
    const m = SELFCHECK_HISTORY.exec(n);
    if (!m) continue;
    const file = join(results, n);
    let mtime: number;
    try {
      const st = lstatSync(file);
      if (!st.isFile()) continue;
      mtime = st.mtimeMs;
    } catch {
      continue;
    }
    if (!byCase.has(m[1])) byCase.set(m[1], []);
    byCase.get(m[1])!.push({ file, mtime });
  }
  const del: string[] = [];
  let total = 0;
  for (const files of byCase.values()) {
    total += files.length;
    files.sort((a, b) => b.mtime - a.mtime || b.file.localeCompare(a.file));
    for (const f of files.slice(1)) del.push(f.file);
  }
  return { repo, total, keep: total - del.length, delete: del, bytes: del.reduce((n, f) => n + size(f), 0) };
}

/** The registry's run ids, read from the workspace SQLite file read-only (never migrated). A missing file or a
 *  workspace without the registry table pins nothing; a file that exists but cannot be read is an error, never a
 *  silent "no pins". */
export function registryPins(home: string): string[] {
  const file = join(home, "ygl-trees.db");
  if (!existsSync(file) || statSync(file).size === 0) return [];
  // @ts-ignore — existing runtime dependency has no in-repo type declarations.
  const Sqlite = require("better-sqlite3");
  let db: any;
  try {
    db = new Sqlite(file, { readonly: true, fileMustExist: true });
    const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='verifier_runs'").get();
    return has ? db.prepare("SELECT id FROM verifier_runs").all().map((r: any) => String(r.id)) : [];
  } catch (e: any) {
    throw new Error(`cannot read the registry's run ids from ${file} (read-only): ${e?.message || e}`);
  } finally {
    db?.close();
  }
}

const gib = (n: number) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(2)} GiB` : `${(n / 1024 ** 2).toFixed(1)} MiB`);

/** A path that is gone is simply not there; any other failure leaves a hole in the measurement. Without a collector
 *  the caller keeps the old behaviour. */
function noteUnread(unread: Set<string> | undefined, path: string, e: any): void {
  if (e?.code !== "ENOENT") unread?.add(`${path}: ${e?.code || e?.message || e}`);
}

/** Budget entry directories must be measured without following links. An absent path contributes zero. */
function canMeasureDirectory(dir: string, unread: Set<string>): boolean {
  try {
    const entry = lstatSync(dir);
    if (entry.isDirectory()) return true;
    unread.add(`${dir}: ${entry.isSymbolicLink() ? "symbolic link" : "ENOTDIR"}`);
  } catch (e) {
    noteUnread(unread, dir, e);
  }
  return false;
}

/** Count direct regular files. An audit records unreadable paths, including linked entry directories. */
function countRegularFiles(dir: string, unread?: Set<string>): number {
  if (unread && !canMeasureDirectory(dir, unread)) return 0;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (e: any) {
    if (e?.code === "ENOENT") return 0;
    if (!unread) throw e;
    noteUnread(unread, dir, e);
    return 0;
  }
  let count = 0;
  for (const name of entries) {
    try {
      if (lstatSync(join(dir, name)).isFile()) count++;
    } catch (e: any) {
      noteUnread(unread, join(dir, name), e);
    }
  }
  return count;
}

/** Recursively sum regular file bytes under `dir` without following symlinks (prevents loops / escapes). */
function sumRegularBytes(dir: string, unread?: Set<string>): number {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop()!;
    let entries: string[];
    try {
      entries = readdirSync(cur);
    } catch (e: any) {
      noteUnread(unread, cur, e);
      continue;
    }
    for (const name of entries) {
      const full = join(cur, name);
      try {
        const st = lstatSync(full);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) stack.push(full);
        else if (st.isFile()) total += st.size;
      } catch (e: any) {
        noteUnread(unread, full, e);
      }
    }
  }
  return total;
}

/** Read-only summary of the verify root's own regular journal. */
function readPruneLogSummary(root: string, unread: Set<string>): { entries: number; lastAt: string | null } {
  const file = join(root, "prune-log.jsonl");
  const empty = { entries: 0, lastAt: null };
  let contents: string;
  try {
    const entry = lstatSync(file);
    if (!entry.isFile()) {
      unread.add(`${file}: ${entry.isSymbolicLink() ? "symbolic link" : "not a regular file"}`);
      return empty;
    }
    // Where supported, reject a replacement link or FIFO at open time without blocking.
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const fd = openSync(file, flags);
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino) {
        unread.add(`${file}: changed while opening`);
        return empty;
      }
      contents = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    noteUnread(unread, file, error);
    return empty;
  }
  let entries = 0;
  let lastAt: string | null = null;
  for (const line of contents.split("\n")) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line);
      // Older logs contain one untagged summary per completed prune.
      if ((record?.event === undefined || record.event === "complete") && typeof record?.at === "string" && record.at) {
        entries++;
        lastAt = record.at;
      }
    } catch { /* An interrupted write may leave a partial record. */ }
  }
  return { entries, lastAt };
}

/** #259 C2/C3/D3: pure read-only snapshot of a verify root's regular files and byte size (never follows symlinks). */
export function snapshotVerifyStorage(root: string, unread?: Set<string>): VerifyStorageSnapshot {
  return {
    reports_files: countRegularFiles(join(root, "reports"), unread),
    archives_files: countRegularFiles(join(root, "archives"), unread),
    verify_bytes: sumRegularBytes(root, unread),
  };
}

/** #259 C3/D3: pure read-only storage budget measurement for one verify root (`reports/` count + `verify/` bytes). */
export function measureVerifyStorage(
  root: string,
  opts: { maxReports?: number; maxBytes?: number; repo?: string | null } = {}
): StorageBudgetResult {
  const maxReports = opts.maxReports ?? STORAGE_BUDGET_DEFAULTS.maxReports;
  const maxBytes = opts.maxBytes ?? STORAGE_BUDGET_DEFAULTS.maxBytes;
  const absRoot = resolve(root);
  const absRepo = opts.repo ? resolve(opts.repo) : null;
  const member = absRepo ? basename(absRepo) : basename(resolve(absRoot, ".."));
  const unread = new Set<string>();
  const canMeasure = canMeasureDirectory(absRoot, unread);
  const { reports_files, archives_files, verify_bytes } = canMeasure
    ? snapshotVerifyStorage(absRoot, unread)
    : { reports_files: 0, archives_files: 0, verify_bytes: 0 };
  const log = canMeasure ? readPruneLogSummary(absRoot, unread) : { entries: 0, lastAt: null };
  const breaches: StorageBreach[] = [];
  if (reports_files > maxReports) breaches.push("reports_files");
  if (verify_bytes > maxBytes) breaches.push("verify_bytes");
  const over_budget = breaches.length > 0;
  return {
    member,
    ...(absRepo ? { repo: absRepo } : {}),
    root: absRoot,
    reports_files,
    archives_files,
    verify_bytes,
    prune_log_entries: log.entries,
    last_pruned_at: log.lastAt,
    budget: { max_reports: maxReports, max_bytes: maxBytes },
    over_budget,
    breaches,
    ...(unread.size ? { unreadable: [...unread].sort() } : {}),
    verdict: over_budget || unread.size ? "FAIL" : "PASS",
  };
}

/** `verify prune` (#222 / #259 C3). Runs before the CLI boots a workspace: no database is opened, created or migrated.
 *  With `--check-budget`, runs a pure read-only storage budget audit (no files deleted; rc=0 PASS, rc=1 FAIL).
 *  Without `--repo` it targets `<home>/verify`; with `--repo` it targets each verifier repository. */
export function runPruneCommand(ctx: Ctx, home: string, rest: string[], flags: Record<string, unknown>): number {
  const usage = rest.length ? `verify prune takes no positional arguments (got ${rest.join(" ")})` : prunePreflight(flags);
  if (usage) {
    bad(ctx, usage);
    return 2;
  }
  if (flags["check-budget"] === true) {
    const maxReports = flags["max-reports"] === undefined ? STORAGE_BUDGET_DEFAULTS.maxReports : Number(flags["max-reports"]);
    const maxBytes = flags["max-bytes"] === undefined ? STORAGE_BUDGET_DEFAULTS.maxBytes : Number(flags["max-bytes"]);
    const repos = list(flags.repo).map((p) => resolve(String(p)));
    const results: StorageBudgetResult[] = repos.length
      ? repos.map((repo) => measureVerifyStorage(join(repo, "state", "home", "verify"), { maxReports, maxBytes, repo }))
      : [measureVerifyStorage(join(home, "verify"), { maxReports, maxBytes })];
    const over_budget_members = results.filter((r) => r.over_budget).map((r) => r.member);
    const unmeasured_members = results.filter((r) => r.unreadable).map((r) => r.member);
    const overall: "PASS" | "FAIL" = results.some((r) => r.verdict === "FAIL") ? "FAIL" : "PASS";
    const totals = {
      reports_files: results.reduce((n, r) => n + r.reports_files, 0),
      archives_files: results.reduce((n, r) => n + r.archives_files, 0),
      verify_bytes: results.reduce((n, r) => n + r.verify_bytes, 0),
    };
    if (ctx.json) {
      const body = repos.length
        ? { mode: "check-budget", overall, budget: { max_reports: maxReports, max_bytes: maxBytes }, over_budget_members, unmeasured_members, totals, repos: results }
        : { mode: "check-budget", overall, ...results[0] };
      emitJson(ctx, body, 2);
      return overall === "PASS" ? 0 : 1;
    }
    head(ctx, `Verify storage budget (${overall} · max ${maxReports} reports · ${gib(maxBytes)})`);
    table(
      ctx,
      results.map((r) => ({
        member: r.member,
        reports: String(r.reports_files),
        archives: String(r.archives_files),
        size: gib(r.verify_bytes),
        prunes: String(r.prune_log_entries),
        verdict: r.verdict,
        breaches: [...r.breaches, ...(r.unreadable ? ["unreadable"] : [])].join(",") || "—",
      })),
      ["member", "reports", "archives", "size", "prunes", "verdict", "breaches"],
      ["member", "reports", "archives", "size", "prunes", "verdict", "breaches"]
    );
    if (over_budget_members.length) {
      out(ctx, paint(C.red, `  ✗ over budget: ${over_budget_members.join(", ")}`, ctx.color));
    }
    for (const r of results.filter((x) => x.unreadable)) {
      out(ctx, paint(C.red, `  ✗ could not measure ${r.member}: ${r.unreadable!.length} unreadable path(s), the numbers above are incomplete`, ctx.color));
      for (const line of r.unreadable!.slice(0, 10)) out(ctx, paint(C.red, `      ${line}`, ctx.color));
    }
    return overall === "PASS" ? 0 : 1;
  }
  const opts = parsePruneOptions(flags);
  type Target = { repo: string | null; plan: PrunePlan; history: HistoryPlan | null };
  const targets: Target[] = [];
  try {
    if (!opts.repos.length) targets.push({ repo: null, plan: planPrune(join(home, "verify"), opts, registryPins(home)), history: null });
    for (const repo of opts.repos) {
      const t = repoTarget(repo);
      targets.push({ repo, plan: planPrune(t.root, opts, [], Date.now(), t.pinPaths, t.skip, t.finalRunIds), history: planSelfcheckHistory(repo) });
    }
  } catch (e: any) {
    bad(ctx, `verify prune: ${e?.message || e}`);
    return 1;
  }
  const now = new Date();
  const describeTargets = (journals?: PruneJournal[]) => targets.map((t, i) => {
    const view = planView(t.plan);
    const history = t.history ? { total: t.history.total, keep: t.history.keep, delete: t.history.delete.length, bytes: t.history.bytes } : null;
    const result = journals ? executePrune(t, journals[i], now) : null;
    return { repo: t.repo, view, history, result, bytes: view.bytes.total + (history?.bytes ?? 0) };
  });
  const rows = opts.apply ? withPruneJournals(targets, now, describeTargets) : describeTargets();
  const failed = rows.some((r) => r.result?.failed.length);
  const face = (r: (typeof rows)[number]) => ({
    ...(r.repo ? { repo: r.repo } : {}),
    ...r.view,
    ...(r.history ? { selfcheck_history: r.history } : {}),
    ...(r.result ? { deleted: r.result.deleted, failed: r.result.failed, log: r.result.log, storage_before: r.result.storage_before, storage_after: r.result.storage_after } : {}),
  });
  if (ctx.json) {
    const body = opts.repos.length ? { apply: opts.apply, repos: rows.map(face), bytes_total: rows.reduce((n, r) => n + r.bytes, 0) } : { apply: opts.apply, ...face(rows[0]) };
    emitJson(ctx, body, 2);
    return failed ? 1 : 0;
  }
  head(ctx, opts.apply ? "Verify prune — applied" : "Verify prune — dry run (nothing deleted; pass --apply to delete)");
  for (const { repo, view, history, result } of rows) {
    const k = view.kept_by;
    if (repo) out(ctx, paint(C.bold, `  ${repo}`, ctx.color));
    out(ctx, `  root       ${view.root}`);
    out(ctx, `  reports    ${view.reports.total} total · keep ${view.reports.keep} · delete ${view.reports.delete}${view.reports.unreadable ? ` · unreadable ${view.reports.unreadable}` : ""}`);
    out(ctx, `  kept by    recent ${k.recent} · flip ${k.flip} · first ${k.first} · pinned ${k.pinned} (${view.policy.pinned_runs} pinned ids) · cited ${k.cited} · young ${k.young}`);
    out(ctx, `  archives   delete ${view.archives.sidecars_delete} sidecars · ${view.archives.zips_delete} zips`);
    out(ctx, `  snapshots  ${view.snapshots.total} total · keep ${view.snapshots.keep} · delete ${view.snapshots.delete}${view.snapshots.orphan ? ` · orphan ${view.snapshots.orphan} (${gib(view.snapshots.orphan_bytes)}, kept)` : ""}`);
    if (history) out(ctx, `  self-check history  ${history.total} files · keep ${history.keep} (newest per case) · delete ${history.delete} (${gib(history.bytes)})`);
    if (view.root_run_id) out(ctx, `  verdict    ${view.root_run_id} kept as the round's verdict (latest.json)`);
    const evidence = view.archives.sidecars_delete + view.archives.zips_delete + view.snapshots.delete;
    out(ctx, `  reclaims   ${view.reports.delete} reports · ${view.archives.sidecars_delete} sidecars · ${view.archives.zips_delete} zips · ${view.snapshots.delete} snapshots${view.reports.delete + evidence ? "" : " (nothing is outside every keep rule)"}`);
    if (!view.reports.delete && evidence) out(ctx, "             (evidence an interrupted earlier prune left behind; its plan is in prune-log.jsonl)");
    out(ctx, `  ${opts.apply ? "freed" : "frees"}      ${gib(view.bytes.total + (history?.bytes ?? 0))} (reports ${gib(view.bytes.reports)} · archives ${gib(view.bytes.archives)} · snapshots ${gib(view.bytes.snapshots)}${history ? ` · self-check history ${gib(history.bytes)}` : ""})`);
    const specs = view.specs.slice(0, repo ? 5 : 20);
    if (specs.length) { const cols = ["spec_id", "total", "keep", "delete", "oldest_deleted", "newest_deleted"]; table(ctx, specs, cols, cols); }
    if (result) {
      out(ctx, `  deleted    ${result.deleted.reports} reports · ${result.deleted.sidecars} sidecars · ${result.deleted.zips} zips · ${result.deleted.snapshots} snapshots${history ? ` · ${result.deleted.selfcheck_history} self-check history files` : ""} — logged to ${result.log}`);
      out(ctx, `  storage    before ${result.storage_before.reports_files} reports (${gib(result.storage_before.verify_bytes)}) → after ${result.storage_after.reports_files} reports (${gib(result.storage_after.verify_bytes)})`);
      for (const f of result.failed.slice(0, 10)) out(ctx, paint(C.red, `  ✗ ${f}`, ctx.color));
    }
  }
  if (rows.length > 1) out(ctx, `  total ${opts.apply ? "freed" : "frees"} ${gib(rows.reduce((n, r) => n + r.bytes, 0))} across ${rows.length} repositories`);
  return failed ? 1 : 0;
}
