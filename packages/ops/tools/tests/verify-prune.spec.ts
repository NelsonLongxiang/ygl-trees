/**
 * Verify prune retains evidence and removes superseded self-check build outputs.
 * A dry run changes no file. Usage errors precede verify-root I/O.
 */
import { describe, it, expect, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { applyPrune, measureVerifyStorage, parsePruneOptions, planPrune, planSelfcheckHistory, prunePreflight, PRUNE_DEFAULTS, repoTarget, snapshotVerifyStorage, STORAGE_BUDGET_DEFAULTS, type PruneOptions } from "../src/verify-prune";
import { listIndexPath, prepareListIndex, readListIndex } from "../src/verify-list-index";
// @ts-ignore — existing runtime dependency has no in-repo type declarations.
import Sqlite from "better-sqlite3";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");
const NOW = Date.parse("2026-11-05T00:00:00Z");
const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const rid = (n: number) => "run_" + n.toString(16).padStart(16, "0");
const sha = (n: number) => createHash("sha256").update(String(n)).digest("hex");
const day = (d: number, h = 0) => new Date(Date.UTC(2026, 9, d, h)).toISOString();
const opts = (o: Partial<PruneOptions> = {}): PruneOptions => ({ ...PRUNE_DEFAULTS, pins: [], repos: [], apply: false, ...o });

function home(): string {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const h = mkdtempSync(join(ROOT, "tmp/verify-prune-"));
  made.push(h);
  for (const d of ["reports", "archives", "snapshots"]) mkdirSync(join(h, "verify", d), { recursive: true });
  return h;
}

/** One run: report + retained snapshot + sidecar listing one zip (all inside the verify root). */
function addRun(root: string, n: number, spec: string, at: string, overall = "PASS", o: { ver?: number; snap?: string; zip?: boolean } = {}) {
  const id = rid(n);
  const snap = o.snap ?? sha(n);
  writeFileSync(join(root, "reports", `${id}.json`), JSON.stringify({ run_id: id, spec_id: spec, finished: at, overall, verifier: { spec_version: o.ver ?? 1 }, data_source: { kind: "sqlite-snapshot", sha256: "sha256:" + snap } }));
  writeFileSync(join(root, "snapshots", `${snap}.sqlite`), "snapshot-bytes");
  if (o.zip !== false) {
    const filename = `yglverify-${spec}-${id}.yglverify.zip`;
    writeFileSync(join(root, "archives", filename), "zip-bytes");
    writeFileSync(join(root, "archives", `${id}.json`), JSON.stringify({ run_id: id, spec_id: spec, spec_version: o.ver ?? 1, archives: [{ archive_id: "arc_" + n, filename, path: join(root, "archives", filename), created: at, with: ["materials"] }] }));
  }
  return id;
}

/** A series of runs of one spec, one per day from Oct 1, PASS unless listed in `fails`. */
function series(root: string, spec: string, from: number, count: number, fails: number[] = []) {
  return Array.from({ length: count }, (_, i) => addRun(root, from + i, spec, day(1 + i), fails.includes(i) ? "FAIL" : "PASS"));
}

const pruneJournal = (root: string) => readFileSync(join(root, "prune-log.jsonl"), "utf8")
  .trim().split("\n").map((line) => JSON.parse(line));

const tree = (dir: string): string[] => {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = join(d, e.name);
      if (e.isDirectory()) (out.push(`${p}/`), walk(p));
      else {
        const s = statSync(p);
        out.push(`${p}|${s.size}|${s.mtimeMs}`);
      }
    }
  };
  walk(dir);
  return out;
};

describe("verify prune — keep rules", () => {
  it("recent and first keep their reports; what is outside every rule is reclaimed with its own evidence", () => {
    const v = join(home(), "verify");
    const ids = series(v, "spec_a", 1, 15);
    const gone = ids.slice(1, 5);
    const kept = ids.filter((id) => !gone.includes(id));
    const read = (dir: string, file: string) => readFileSync(join(v, dir, file));
    const keptBefore = kept.flatMap((id) => [["reports", `${id}.json`], ["archives", `${id}.json`], ["snapshots", `${sha(Number.parseInt(id.slice(4), 16))}.sqlite`]]).map(([d, n]) => read(d, n));
    const plan = planPrune(v, opts({ keepFlips: 0 }), [], NOW);
    expect(plan.outsideRetention).toEqual(gone);
    expect(plan.reports).toMatchObject({ total: 15, keep: 11, delete: 4 });
    expect(plan.kept_by).toMatchObject({ recent: 10, first: 1, flip: 0, pinned: 0, young: 0, unreadable: 0 });
    expect(plan.archives.sidecars.map((p) => basename(p))).toEqual(gone.map((id) => `${id}.json`));
    expect(plan.archives.zips).toHaveLength(4);
    expect(plan.snapshots.delete).toHaveLength(4);
    expect(plan.bytes.total).toBeGreaterThan(0);
    expect(applyPrune(plan).deleted).toEqual({ reports: 4, sidecars: 4, zips: 4, snapshots: 4, selfcheck_history: 0 });
    for (const id of gone) {
      expect(existsSync(join(v, "reports", `${id}.json`)), id).toBe(false);
      expect(existsSync(join(v, "archives", `${id}.json`)), id).toBe(false);
      expect(existsSync(join(v, "snapshots", `${sha(Number.parseInt(id.slice(4), 16))}.sqlite`)), id).toBe(false);
    }
    // kept evidence is byte for byte what it was
    expect(kept.flatMap((id) => [["reports", `${id}.json`], ["archives", `${id}.json`], ["snapshots", `${sha(Number.parseInt(id.slice(4), 16))}.sqlite`]]).map(([d, n]) => read(d, n))).toEqual(keptBefore);
    expect(readdirSync(join(v, "archives")).filter((n) => n.endsWith(".zip"))).toHaveLength(11);
    expect(pruneJournal(v)[0].files).toMatchObject({ reports: expect.any(Array), sidecars: expect.any(Array), zips: expect.any(Array), snapshots: expect.any(Array) });
  }, 20000);

  it("flip: keeps both sides of the last F verdict changes, and --keep-flips 0 turns that off", () => {
    const v = join(home(), "verify");
    const ids = series(v, "spec_f", 1, 20, [3]); // PASS…PASS FAIL(3) PASS… → flips at 3 and 4
    const gone = new Set(planPrune(v, opts({ keepLast: 1 }), [], NOW).outsideRetention);
    for (const i of [2, 3, 4]) expect(gone.has(ids[i]), `run ${i}`).toBe(false);
    expect(gone.has(ids[5])).toBe(true);
    const off = new Set(planPrune(v, opts({ keepLast: 1, keepFlips: 0 }), [], NOW).outsideRetention);
    for (const i of [2, 3, 4]) expect(off.has(ids[i])).toBe(true);
    // only the last F flips count
    const one = new Set(planPrune(v, opts({ keepLast: 1, keepFlips: 1 }), [], NOW).outsideRetention);
    expect(one.has(ids[2])).toBe(true);
    expect(one.has(ids[3]) || one.has(ids[4])).toBe(false);
  });

  it("first: keeps the first report of every spec_version", () => {
    const v = join(home(), "verify");
    const a = addRun(v, 1, "spec_v", day(1), "PASS", { ver: 1 });
    const b = addRun(v, 2, "spec_v", day(2), "PASS", { ver: 1 });
    const c = addRun(v, 3, "spec_v", day(3), "PASS", { ver: 2 });
    const d = addRun(v, 4, "spec_v", day(4), "PASS", { ver: 2 });
    addRun(v, 5, "spec_v", day(5), "PASS", { ver: 2 });
    const plan = planPrune(v, opts({ keepLast: 1, keepFlips: 0 }), [], NOW);
    expect(plan.outsideRetention).toEqual([b, d]);
    expect(plan.outsideRetention).not.toContain(a);
    expect(plan.outsideRetention).not.toContain(c);
  });

  it("pinned: run ids named in a pin file, a pin folder, a graduation, a tree report or the registry are kept", () => {
    const h = home();
    const v = join(h, "verify");
    const ids = series(v, "spec_p", 1, 12);
    const pinFile = join(h, "latest.json");
    writeFileSync(pinFile, JSON.stringify({ root_run_id: ids[1] }));
    mkdirSync(join(h, "results", "deep"), { recursive: true });
    writeFileSync(join(h, "results", "deep", "round.json"), `{"root_run_id":"${ids[2]}","tree":["${ids[3]}"]}`);
    writeFileSync(join(h, "results", "ledger.sql"), Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(`INSERT … '${ids[4]}' …`), Buffer.from([255])])); // any file type counts (8fa2844 review P1-1)
    mkdirSync(join(v, "graduations"));
    writeFileSync(join(v, "graduations", "spec_p.json"), JSON.stringify({ run_ids: [ids[5]] }));
    mkdirSync(join(v, "tree-reports"));
    writeFileSync(join(v, "tree-reports", "tr_x.json"), JSON.stringify({ nodes: [{ run_id: ids[6] }] }));
    const plan = planPrune(v, opts({ keepLast: 1, keepFlips: 0, pins: [pinFile, join(h, "results")] }), [ids[7]], NOW);
    const gone = new Set(plan.outsideRetention);
    for (const i of [1, 2, 3, 4, 5, 6, 7]) expect(gone.has(ids[i]), `pinned run ${i}`).toBe(false);
    expect(gone.has(ids[8])).toBe(true);
    expect(plan.kept_by.pinned).toBe(7);
  });

  it("young: runs that finished within --min-age-minutes stay, so a probe in flight is never cut", () => {
    const v = join(home(), "verify");
    const old = addRun(v, 1, "spec_y", day(1));
    addRun(v, 2, "spec_y", day(2));
    const fresh = addRun(v, 3, "spec_y", new Date(NOW - 30 * 60_000).toISOString());
    addRun(v, 4, "spec_y", new Date(NOW - 5 * 60_000).toISOString());
    const plan = planPrune(v, opts({ keepLast: 1, keepFlips: 0, minAgeMinutes: 60 }), [], NOW);
    expect(plan.outsideRetention).toEqual([rid(2)]);
    expect(plan.outsideRetention).not.toContain(fresh);
    expect(plan.outsideRetention).not.toContain(old); // first of version
    expect(planPrune(v, opts({ keepLast: 1, keepFlips: 0, minAgeMinutes: 0 }), [], NOW).outsideRetention).toEqual([rid(2), fresh]);
  });

  it("unreadable: a report that does not parse, or names another run, is never deleted itself", () => {
    const v = join(home(), "verify");
    series(v, "spec_u", 1, 3);
    // two unreadable reports, each with a sidecar of its own listing a zip: none of that may ever be a candidate
    addRun(v, 50, "spec_u", day(1), "PASS");
    addRun(v, 51, "spec_u", day(1), "PASS");
    writeFileSync(join(v, "reports", `${rid(50)}.json`), `{"run_id":"${rid(50)}", broken ${sha(2)}`);
    writeFileSync(join(v, "reports", `${rid(51)}.json`), JSON.stringify({ run_id: rid(99), spec_id: "spec_u" }));
    const plan = planPrune(v, opts({ keepLast: 1, keepFlips: 0 }), [], NOW);
    expect(plan.reports.unreadable).toBe(2);
    expect(plan.kept_by.unreadable).toBe(2);
    expect(plan.outsideRetention).toEqual([rid(2)]);
    // run 2 is outside every rule and is reclaimed with its sidecar, zip and snapshot. A snapshot is cited only
    // through a report's parsed data_source: a bare sha inside text that does not parse names no run, so it is
    // not a citation (pins are run ids). The two unreadable reports themselves are never candidates.
    expect(plan.snapshots.delete).toEqual([join(v, "snapshots", `${sha(2)}.sqlite`)]);
    const r = applyPrune(plan);
    expect(r.deleted).toEqual({ reports: 1, sidecars: 1, zips: 1, snapshots: 1, selfcheck_history: 0 });
    expect(existsSync(join(v, "snapshots", `${sha(2)}.sqlite`))).toBe(false);
    for (const n of [50, 51]) {
      expect(existsSync(join(v, "reports", `${rid(n)}.json`)), `unreadable ${n}`).toBe(true);
      expect(existsSync(join(v, "archives", `${rid(n)}.json`)), `unreadable sidecar ${n}`).toBe(true);
    }
    // a run id inside a pin file still protects a report that is outside every window: its own spec, three runs,
    // 59 the first and 61 the last (each kept by a rule), 60 outside every window unless pinned
    addRun(v, 59, "spec_pin", new Date(Date.parse("2026-10-31T00:00:00Z")).toISOString()); // the first: kept by rule
    addRun(v, 60, "spec_pin", new Date(Date.parse("2026-11-01T00:00:00Z")).toISOString());
    addRun(v, 61, "spec_pin", new Date(Date.parse("2026-11-02T00:00:00Z")).toISOString());
    writeFileSync(join(v, "pins.txt"), rid(60));
    const later = Date.parse("2026-12-01T00:00:00Z");
    const unpinned = planPrune(v, opts({ keepLast: 1, keepFlips: 0 }), [], later);
    expect(unpinned.outsideRetention).toContain(rid(60)); // without the pin it would go
    const pinned = planPrune(v, opts({ keepLast: 1, keepFlips: 0, pins: [join(v, "pins.txt")] }), [], later);
    expect(pinned.outsideRetention).not.toContain(rid(60));
    expect(pinned.kept_by.pinned).toBe(1);
    expect(applyPrune(pinned).deleted.reports).toBe(0);
    expect(existsSync(join(v, "reports", `${rid(60)}.json`))).toBe(true);
  });

describe("verify prune — what it deletes", () => {
  it("shared, unshared and orphan replay snapshots all survive", () => {
    const v = join(home(), "verify");
    const shared = sha(900);
    addRun(v, 1, "spec_s", day(1), "PASS", { snap: sha(901) });
    addRun(v, 2, "spec_s", day(2), "PASS", { snap: shared });
    addRun(v, 3, "spec_s", day(3), "PASS", { snap: sha(903) });
    addRun(v, 4, "spec_s", day(4), "PASS", { snap: shared });
    writeFileSync(join(v, "snapshots", `${sha(999)}.sqlite`), "orphan");
    const plan = planPrune(v, opts({ keepLast: 1, keepFlips: 0 }), [], NOW);
    expect(plan.outsideRetention).toEqual([rid(2), rid(3)]);
    expect(plan.snapshots.delete.map((p) => basename(p))).toEqual([`${sha(903)}.sqlite`]); // shared is cited by kept run 4, 901 by kept run 1
    expect(plan.snapshots.orphan).toBe(1);
    applyPrune(plan);
    // shared by a kept run (run 4), unshared but kept (run 1 is the first), orphan: all three survive
    expect(existsSync(join(v, "snapshots", `${shared}.sqlite`))).toBe(true);
    expect(existsSync(join(v, "snapshots", `${sha(901)}.sqlite`))).toBe(true); // run 1 is the first report: kept, so its snapshot stays
    expect(existsSync(join(v, "snapshots", `${sha(999)}.sqlite`))).toBe(true);
    expect(existsSync(join(v, "snapshots", `${sha(903)}.sqlite`))).toBe(false);
  });

  it("legacy 12-hex snapshot names match their report and survive", () => {
    const v = join(home(), "verify");
    addRun(v, 1, "spec_l", day(1));
    const id2 = addRun(v, 2, "spec_l", day(2), "PASS", { snap: sha(702) });
    addRun(v, 3, "spec_l", day(3), "PASS", { snap: sha(703) });
    for (const n of [702, 703]) renameSync(join(v, "snapshots", `${sha(n)}.sqlite`), join(v, "snapshots", `${sha(n).slice(0, 12)}.sqlite`));
    const plan = planPrune(v, opts({ keepLast: 1, keepFlips: 0 }), [], NOW);
    expect(plan.outsideRetention).toEqual([id2]);
    expect(plan.snapshots.orphan).toBe(0);
    applyPrune(plan);
    expect(existsSync(join(v, "snapshots", `${sha(702).slice(0, 12)}.sqlite`))).toBe(false); // run 2 is superseded
    expect(existsSync(join(v, "snapshots", `${sha(703).slice(0, 12)}.sqlite`))).toBe(true);
  });

  it("preserves archives shared by multiple sidecars and archives stored elsewhere", () => {
    const h = home();
    const v = join(h, "verify");
    addRun(v, 1, "spec_z", day(1));
    const outside = join(h, "elsewhere.zip");
    writeFileSync(outside, "zip");
    const sharedZip = join(v, "archives", "shared.yglverify.zip");
    writeFileSync(sharedZip, "zip");
    const id2 = addRun(v, 2, "spec_z", day(2), "PASS", { zip: false });
    writeFileSync(join(v, "archives", `${id2}.json`), JSON.stringify({ run_id: id2, archives: [{ filename: "x.zip", path: outside }, { filename: "shared.yglverify.zip", path: sharedZip }] }));
    const id3 = addRun(v, 3, "spec_z", day(3), "PASS", { zip: false });
    writeFileSync(join(v, "archives", `${id3}.json`), JSON.stringify({ run_id: id3, archives: [{ filename: "shared.yglverify.zip", path: "/Users/someone-else/old-home/verify/archives/shared.yglverify.zip" }] }));
    const plan = planPrune(v, opts({ keepLast: 1, keepFlips: 0 }), [], NOW);
    expect(plan.outsideRetention).toEqual([id2]);
    expect(plan.archives.zips).toEqual([]); // one outside the verify root, one a path in someone else's home
    applyPrune(plan);
    expect(existsSync(outside)).toBe(true);
    expect(existsSync(sharedZip)).toBe(true);
    expect(existsSync(join(v, "archives", `${id2}.json`))).toBe(false);
  });

  it("a report written after planning is never deleted and keeps its snapshot", () => {
    const v = join(home(), "verify");
    series(v, "spec_r", 1, 3);
    const plan = planPrune(v, opts({ keepLast: 1, keepFlips: 0 }), [], NOW);
    expect(plan.outsideRetention).toEqual([rid(2)]);
    // a new run lands between plan and apply and reuses run 2's snapshot
    writeFileSync(join(v, "reports", `${rid(60)}.json`), JSON.stringify({ run_id: rid(60), spec_id: "spec_r", finished: day(20), overall: "PASS", data_source: { sha256: "sha256:" + sha(2) } }));
    const r = applyPrune(plan);
    // the new run cites run 2's snapshot, so that snapshot is no longer reclaimable; run 2's report still goes
    expect(r.deleted).toMatchObject({ reports: 1, snapshots: 0 });
    expect(existsSync(join(v, "snapshots", `${sha(2)}.sqlite`))).toBe(true);
    expect(existsSync(join(v, "reports", `${rid(2)}.json`))).toBe(false);
    expect(existsSync(join(v, "reports", `${rid(60)}.json`))).toBe(true);
  });

  it("apply leaves the list index to its own reconcile: a dirty marker, stale reads refused, then rows in step with the disk", async () => {
    const { dir, v, results } = repo();
    series(v, "spec_i", 1, 6);
    const [older] = selfcheckOutputs(results, 3);
    await prepareListIndex(join(dir, "state", "home"));
    const count = () => {
      const db = new Sqlite(listIndexPath(v), { readonly: true });
      try {
        return { reports: db.prepare("SELECT COUNT(*) n FROM reports").get().n, archives: db.prepare("SELECT COUNT(*) n FROM archives").get().n };
      } finally {
        db.close();
      }
    };
    expect(count()).toEqual({ reports: 6, archives: 6 });
    const plan = planPrune(v, opts({ keepLast: 2, keepFlips: 0 }), [], NOW);
    const r = applyPrune(plan, planSelfcheckHistory(dir));
    expect(r.deleted).toEqual({ reports: 3, sidecars: 3, zips: 3, snapshots: 3, selfcheck_history: 2 });
    // prune stays free of the index module: it marks the root dirty, and the index itself is untouched until reconciled
    expect(count()).toEqual({ reports: 6, archives: 6 });
    expect(existsSync(join(v, ".list-index-dirty"))).toBe(true);
    expect(() => readListIndex(v)).toThrow(/not prepared|needs reconciliation/); // stale data is never served
    await prepareListIndex(join(dir, "state", "home"));
    expect(count()).toEqual({ reports: 3, archives: 3 });
    expect(existsSync(join(v, ".list-index-dirty"))).toBe(false);
    for (const n of [1, 5, 6]) expect(existsSync(join(v, "reports", `${rid(n)}.json`)), `kept ${n}`).toBe(true);
    for (const n of [2, 3, 4]) expect(existsSync(join(v, "reports", `${rid(n)}.json`)), `reclaimed ${n}`).toBe(false);
    const [planned, ...entries] = pruneJournal(v);
    const complete = entries.pop();
    expect(planned).toMatchObject({ event: "plan", attempt_id: expect.any(String) });
    expect(planned.files.selfcheck_history).toHaveLength(2);
    expect(planned.files.selfcheck_history).toContain(older);
    expect(planned.files.reports).toHaveLength(3);
    // 3 reports, 3 sidecars, 3 zips and 3 snapshots, each as a deleting/deleted pair, then the 2 history files
    expect(entries).toHaveLength(28);
    const deletedPaths = entries.filter((e) => e.event === "deleted").map((e) => e.path).sort();
    expect(deletedPaths).toEqual([...planned.files.reports, ...planned.files.sidecars, ...planned.files.zips, ...planned.files.snapshots, ...planned.files.selfcheck_history].sort());
    for (let i = 0; i < entries.length; i += 2) {
      expect(entries[i].event).toBe("deleting");
      expect(entries[i + 1]).toEqual({ ...entries[i], event: "deleted" });
      expect(entries[i].attempt_id).toBe(planned.attempt_id);
    }
    expect(complete).toMatchObject({ event: "complete", attempt_id: planned.attempt_id, failed: 0, specs: [expect.objectContaining({ spec_id: "spec_i", deleted: 3 })] });
    expect(complete.run_ids_sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("verify prune — usage and CLI", () => {
  it("preflight names usage problems; parse applies the defaults", () => {
    for (const [flags, re] of [
      [{ "keep-last": "abc" }, /--keep-last needs an integer ≥ 1/],
      [{ "keep-last": "0" }, /--keep-last needs an integer ≥ 1/],
      [{ "keep-last": true }, /--keep-last needs an integer/],
      [{ "keep-flips": "-1" }, /--keep-flips needs an integer ≥ 0/],
      [{ "min-age-minutes": "1.5" }, /--min-age-minutes needs an integer/],
      [{ apply: "yes" }, /--apply takes no value/],
      [{ "keep-runs-in": true }, /--keep-runs-in needs a file or folder path/],
      [{ "keep-runs-in": join(ROOT, "tmp", "no-such-pin-file.json") }, /--keep-runs-in path not found/],
    ] as Array<[Record<string, unknown>, RegExp]>) expect(prunePreflight(flags), JSON.stringify(flags)).toMatch(re);
    expect(prunePreflight({ "keep-flips": "0", "min-age-minutes": "0", apply: true })).toBeNull();
    expect(parsePruneOptions({})).toEqual({ keepLast: 10, keepFlips: 10, minAgeMinutes: 60, pins: [], repos: [], apply: false });
    const notRepo = home();
    expect(prunePreflight({ repo: notRepo })).toMatch(/is not a verifier repository: state\/home\/verify is missing/);
    expect(prunePreflight({ repo: true })).toMatch(/--repo needs a verifier repository path/);
  });

  it("usage errors are rc=2 with one JSON object, before the verify root is created", () => {
    const h = join(ROOT, "tmp", `verify-prune-absent-${process.pid}`);
    rmSync(h, { recursive: true, force: true });
    for (const argv of [["--keep-last", "0"], ["--bogus"], ["extra"], ["--keep-runs-in", join(h, "missing.json")]]) {
      const r = spawnSync(process.execPath, [BIN, "verify", "prune", ...argv, "--json"], { cwd: ROOT, encoding: "utf8", env: { ...process.env, YGL_HOME: h, YGL_DB_URL: "", YGL_NO_UPDATE_CHECK: "1" } });
      expect(r.status, argv.join(" ") + r.stdout + r.stderr).toBe(2);
      expect(Object.keys(JSON.parse(r.stdout))).toEqual(["error"]);
      expect(existsSync(join(h, "verify"))).toBe(false);
    }
  });

  it("standalone CLI: the dry run changes nothing; --apply reclaims what is outside the window and a second pass finds nothing", () => {
    const h = home();
    const env = { ...process.env, YGL_HOME: h, YGL_DB_URL: "", YGL_NO_UPDATE_CHECK: "1" };
    expect(spawnSync(process.execPath, [BIN, "db", "init", "--json"], { cwd: ROOT, encoding: "utf8", env }).status).toBe(0);
    const v = join(h, "verify");
    for (const d of ["reports", "archives", "snapshots"]) mkdirSync(join(v, d), { recursive: true });
    series(v, "spec_c", 1, 14, [6]);
    const before = tree(v);
    const dry = spawnSync(process.execPath, [BIN, "verify", "prune", "--keep-last", "5", "--json"], { cwd: ROOT, encoding: "utf8", env });
    expect(dry.status, dry.stdout + dry.stderr).toBe(0);
    const view = JSON.parse(dry.stdout);
    // 14 runs, one FAIL at 6: the last 5, the flip pair and the first stay; 8 are outside every rule
    // 14 runs, one FAIL at 6: the last 5, the first, and both sides of that flip stay; 5 are outside every rule
    expect(view).toMatchObject({ apply: false, reports: { total: 14, keep: 9, delete: 5 }, archives: { sidecars_delete: 5, zips_delete: 5 }, snapshots: { delete: 5 }, root_run_id: null });
    expect(view.bytes.total).toBeGreaterThan(0);
    expect(tree(v)).toEqual(before);
    const applied = spawnSync(process.execPath, [BIN, "verify", "prune", "--keep-last", "5", "--apply", "--json"], { cwd: ROOT, encoding: "utf8", env });
    expect(applied.status, applied.stdout + applied.stderr).toBe(0);
    const a = JSON.parse(applied.stdout);
    expect(a).toMatchObject({ apply: true, reports: { delete: 5 }, deleted: { reports: 5, sidecars: 5, zips: 5, snapshots: 5, selfcheck_history: 0 }, failed: [] });
    expect(a.storage_after.reports_files).toBe(a.storage_before.reports_files - 5);
    expect(readdirSync(join(v, "reports")).filter((n) => n.endsWith(".json"))).toHaveLength(9);
    expect(readdirSync(join(v, "archives"))).toHaveLength(18);
    const ownProduct = (row: string) => /(list-index-dirty|prune-log\.jsonl)$/.test(row.split("|")[0]); // the command's own products
    const kept = tree(v).filter((row) => !ownProduct(row));
    for (const row of kept) expect(before, row).toContain(row); // every surviving file is the same file, size and mtime
    const unarchived = spawnSync(process.execPath, [BIN, "verify", "list", "--unarchived", "--json"], { cwd: ROOT, encoding: "utf8", env });
    expect(JSON.parse(unarchived.stdout)).toEqual([]);
    const again = JSON.parse(spawnSync(process.execPath, [BIN, "verify", "prune", "--keep-last", "5", "--json"], { cwd: ROOT, encoding: "utf8", env }).stdout);
    expect(again.reports.delete).toBe(0);
  }, 30000);
    const h = home();
    const env = { ...process.env, YGL_HOME: h, YGL_DB_URL: "", YGL_NO_UPDATE_CHECK: "1" };
    expect(spawnSync(process.execPath, [BIN, "db", "init", "--json"], { cwd: ROOT, encoding: "utf8", env }).status).toBe(0);
    const v = join(h, "verify");
    series(v, "spec_t239", 1, 8);
    const loose = addRun(v, 900, "spec_t239", day(20), "FAIL", { zip: false });
    mkdirSync(join(v, "specs", "spec_t239"), { recursive: true });
    writeFileSync(join(v, "specs", "spec_t239", "spec.json"), JSON.stringify({ spec_id: "spec_t239", spec_version: 3, title: "table rows", vu: [{}, {}] }));
    const cli = (...argv: string[]) => {
      const r = spawnSync(process.execPath, [BIN, "verify", ...argv], { cwd: ROOT, encoding: "utf8", env });
      expect(r.status, argv.join(" ") + r.stdout + r.stderr).toBe(0);
      return r.stdout.split("\n");
    };
    expect(cli("list").find((l) => l.includes("spec_t239"))).toMatch(/spec_t239\s+3\s+2\s+9\s+\S+\s+table rows/);
    expect(cli("list", "--unarchived").find((l) => l.includes(loose))).toMatch(/spec_t239\s+FAIL/);
    expect(cli("prune", "--keep-last", "5").find((l) => /^\s+spec_t239\s/.test(l))).toMatch(/spec_t239\s+9\s+\d+\s+\d+/);
  });
});

/** A verifier repository in the fleet layout: state/home/verify + work/results (latest.json) + ledger/. */
function repo(): { dir: string; v: string; results: string } {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const dir = mkdtempSync(join(ROOT, "tmp/verify-prune-repo-"));
  made.push(dir);
  const v = join(dir, "state", "home", "verify");
  for (const d of ["reports", "archives", "snapshots"]) mkdirSync(join(v, d), { recursive: true });
  const results = join(dir, "work", "results");
  mkdirSync(results, { recursive: true });
  mkdirSync(join(dir, "ledger"));
  return { dir, v, results };
}

function selfcheckOutputs(results: string, count: number): string[] {
  return Array.from({ length: count }, (_, i) => {
    const file = join(results, `selfcheck-case--${rid(100 + i)}.json`);
    writeFileSync(file, "{}");
    const time = new Date(day(1 + i));
    utimesSync(file, time, time);
    return file;
  });
}



describe("verify prune --repo — reclaim rebuildable history, keep the round's verdict (#259)", () => {
  const env = (): NodeJS.ProcessEnv => {
    const home = mkdtempSync(join(ROOT, "tmp/verify-prune-node-"));
    made.push(home); // a DB-free node: pruned by the suite's cleanup like every other scratch dir
    return { ...process.env, YGL_HOME: home, YGL_DB_URL: "", YGL_PG_URL: "", YGL_NO_UPDATE_CHECK: "1" };
  };
  const cli = (dir: string, extra: string[], e: NodeJS.ProcessEnv) =>
    spawnSync(process.execPath, [BIN, "verify", "prune", "--repo", dir, "--keep-flips", "0", "--json", ...extra], { cwd: ROOT, encoding: "utf8", env: e });
  const ok = (r: ReturnType<typeof spawnSync>) => { expect(r.status, r.stdout + r.stderr).toBe(0); return JSON.parse(r.stdout); };
  const zipOf = (spec: string, id: string) => `yglverify-${spec}-${id}.yglverify.zip`;

  it("the report latest.json names as root_run_id is kept with all its evidence, whatever the window says", () => {
    const { dir, v, results } = repo();
    // 6 runs, keepLast 2. The round's verdict is run 2: old, unflipped, pinned by nothing else.
    const ids = series(v, "spec_v", 1, 6);
    writeFileSync(join(results, "latest.json"), JSON.stringify({ contract: "ygl-verifier-latest/1", root_run_id: ids[1] }));
    const e = env();
    const dry = ok(cli(dir, ["--keep-last", "2"], e));
    expect(dry.repos[0]).toMatchObject({ reports: { total: 6, keep: 4, delete: 2 }, root_run_id: ids[1] });
    expect(dry.repos[0].reports.delete).toBe(2);
    const applied = ok(cli(dir, ["--keep-last", "2", "--apply"], e));
    expect(applied.repos[0]).toMatchObject({ deleted: { reports: 2, sidecars: 2, zips: 2, snapshots: 2, selfcheck_history: 0 }, failed: [] });
    // 1 the first, 2 the verdict, 5 and 6 the last two: every file of theirs is on disk, byte for byte untouched
    for (const n of [1, 2, 5, 6]) {
      expect(existsSync(join(v, "reports", `${rid(n)}.json`)), `report ${n}`).toBe(true);
      expect(existsSync(join(v, "archives", `${rid(n)}.json`)), `sidecar ${n}`).toBe(true);
      expect(existsSync(join(v, "archives", zipOf("spec_v", rid(n)))), `zip ${n}`).toBe(true);
      expect(existsSync(join(v, "snapshots", `${sha(n)}.sqlite`)), `snapshot ${n}`).toBe(true);
    }
    for (const n of [3, 4]) {
      expect(existsSync(join(v, "reports", `${rid(n)}.json`)), `report ${n}`).toBe(false);
      expect(existsSync(join(v, "archives", `${rid(n)}.json`)), `sidecar ${n}`).toBe(false);
      expect(existsSync(join(v, "snapshots", `${sha(n)}.sqlite`)), `snapshot ${n}`).toBe(false);
    }
    // without the verdict the same run would have gone: proves it is the verdict that keeps it
    writeFileSync(join(results, "latest.json"), JSON.stringify({ contract: "ygl-verifier-latest/1" }));
    const again = ok(cli(dir, ["--keep-last", "2"], e));
    expect(again.repos[0]).toMatchObject({ reports: { delete: 1 }, root_run_id: null });
    expect(JSON.stringify(again.repos[0]).includes(ids[1])).toBe(true);
  });

  it("a dry run removes nothing and opens no journal; --apply later removes exactly what it printed", () => {
    const { dir, v, results } = repo();
    series(v, "spec_d", 1, 5);
    writeFileSync(join(results, "latest.json"), JSON.stringify({ contract: "ygl-verifier-latest/1" }));
    const e = env();
    const before = tree(dir);
    const dry = ok(cli(dir, ["--keep-last", "1"], e));
    expect(dry.repos[0]).toMatchObject({ reports: { total: 5, keep: 2, delete: 3 }, archives: { sidecars_delete: 3, zips_delete: 3 }, snapshots: { delete: 3 } });
    expect(tree(dir)).toEqual(before);
    expect(existsSync(join(v, "prune-log.jsonl"))).toBe(false);
    const applied = ok(cli(dir, ["--keep-last", "1", "--apply"], e));
    expect(applied.repos[0].deleted).toEqual({ reports: 3, sidecars: 3, zips: 3, snapshots: 3, selfcheck_history: 0 });
    expect(readdirSync(join(v, "reports")).sort()).toEqual([1, 5].map((n) => `${rid(n)}.json`));
    const isMarker = (row: string) => /(list-index-dirty|prune-log\.jsonl)$/.test(row.split("|")[0]);
    const kept = tree(dir).filter((row) => !isMarker(row));
    for (const row of kept) expect(before, row).toContain(row); // every surviving file is the same file, size and mtime
    expect(tree(dir).filter((row) => row.split("|")[0].endsWith(".list-index-dirty"))).toHaveLength(1); // reports were reclaimed, so the index is marked
    expect(before.length - kept.length).toBe(12); // 3 reports, 3 sidecars, 3 zips, 3 snapshots: exactly what the dry run printed
    const again = ok(cli(dir, ["--keep-last", "1"], e));
    expect(again.repos[0].reports.delete).toBe(0);
  });

  it("what other kept runs share, and what is not stored under archives/, is never a candidate", () => {
    const { dir, v, results } = repo();
    const shared = sha(900);
    const id1 = addRun(v, 1, "spec_s", day(1), "PASS", { snap: shared, zip: false });
    const id2 = addRun(v, 2, "spec_s", day(2), "PASS", { snap: shared, zip: false });
    addRun(v, 3, "spec_s", day(3), "PASS");
    const keptZip = join(v, "archives", "kept.yglverify.zip");
    writeFileSync(keptZip, "zip");
    for (const id of [id1, id2]) writeFileSync(join(v, "archives", `${id}.json`), JSON.stringify({ run_id: id, archives: [{ filename: "kept.yglverify.zip", path: keptZip }] }));
    mkdirSync(join(dir, "elsewhere"));
    const outside = join(dir, "elsewhere", "out.zip");
    writeFileSync(outside, "zip");
    const plan = planPrune(v, opts({ keepLast: 1, keepFlips: 0 }), [], NOW);
    expect(plan.outsideRetention).toEqual([id2]);
    expect(plan.snapshots.delete).toEqual([]); // run 1, kept, cites the same snapshot
    expect(plan.archives.zips).toEqual([]); // kept run 1's sidecar names kept.yglverify.zip, so run 2 cannot take it
    expect(applyPrune(plan).deleted).toEqual({ reports: 1, sidecars: 1, zips: 0, snapshots: 0, selfcheck_history: 0 });
    for (const p of [join(v, "snapshots", `${shared}.sqlite`), keptZip, outside]) expect(existsSync(p), p).toBe(true);
    void results;
  });

  it("a retained sidecar naming a ZIP through a directory alias protects it byte for byte", () => {
    const { v } = repo();
    const ids = series(v, "spec_alias", 1, 5);
    const archives = join(v, "archives");
    symlinkSync(".", join(archives, "same"), "dir");
    const keptSidecar = join(archives, ids[4] + ".json");
    const keptDoc = JSON.parse(readFileSync(keptSidecar, "utf8"));
    const zip = join(archives, keptDoc.archives[0].filename as string);
    const before = readFileSync(zip);
    keptDoc.archives[0].path = join(archives, "same", keptDoc.archives[0].filename);
    writeFileSync(keptSidecar, JSON.stringify(keptDoc));
    const gone = join(archives, ids[2] + ".json");
    const goneDoc = JSON.parse(readFileSync(gone, "utf8"));
    rmSync(join(archives, goneDoc.archives[0].filename as string), { force: true });
    goneDoc.archives[0] = { ...goneDoc.archives[0], filename: keptDoc.archives[0].filename, path: zip };
    writeFileSync(gone, JSON.stringify(goneDoc));
    const plan = planPrune(v, opts({ keepLast: 1, keepFlips: 0 }), [], NOW);
    expect(plan.archives.zips).not.toContain(zip);
    const deleted = applyPrune(plan).deleted.zips;
    expect(deleted).toBe(plan.archives.zips.length);
    expect(existsSync(zip)).toBe(true);
    expect(readFileSync(zip)).toEqual(before);
  });
  it("a shared snapshot is planned and deleted once, matching the dry-run count", () => {
    const { v } = repo();
    const shared = sha(91);
    const ids = series(v, "spec_shared_snap", 1, 5);
    for (const id of ids.slice(1, 4)) {
      const file = join(v, "reports", id + ".json");
      const doc = JSON.parse(readFileSync(file, "utf8"));
      doc.data_source.sha256 = "sha256:" + shared;
      writeFileSync(file, JSON.stringify(doc));
    }
    const snapshot = join(v, "snapshots", shared + ".sqlite");
    writeFileSync(snapshot, "shared-snapshot");
    const plan = planPrune(v, opts({ keepLast: 1, keepFlips: 0 }), [], NOW);
    expect(plan.snapshots.delete).toEqual([snapshot]);
    expect(applyPrune(plan).deleted.snapshots).toBe(plan.snapshots.delete.length);
    expect(existsSync(snapshot)).toBe(false);
  });

  it("reclaims both the full-SHA snapshot and a legacy short-name copy of it", () => {
    const { v } = repo();
    const ids = series(v, "spec_short_snap", 1, 5);
    const full = sha(40);
    const report = join(v, "reports", ids[2] + ".json");
    const doc = JSON.parse(readFileSync(report, "utf8"));
    doc.data_source.sha256 = "sha256:" + full;
    writeFileSync(report, JSON.stringify(doc));
    const whole = join(v, "snapshots", full + ".sqlite");
    writeFileSync(whole, "snapshot-bytes");
    const old = join(v, "snapshots", full.slice(0, 12) + ".sqlite");
    writeFileSync(old, "legacy-snapshot");
    const plan = planPrune(v, opts({ keepLast: 1, keepFlips: 0 }), [], NOW);
    expect(plan.snapshots.delete).toEqual(expect.arrayContaining([whole, old]));
    expect(applyPrune(plan).deleted.snapshots).toBe(plan.snapshots.delete.length);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(whole)).toBe(false);
  });

  it("reclaims ZIPs after relocation and keeps the final verdict's ZIP", () => {
    const { v } = repo();
    const ids = series(v, "spec_m", 1, 5);
    const archives = join(v, "archives");
    const filenames = ids.map((id) => {
      const sidecar = join(archives, id + ".json");
      const doc = JSON.parse(readFileSync(sidecar, "utf8"));
      const entry = doc.archives[0];
      entry.path = join(v, "old-location", "archives", entry.filename);
      writeFileSync(sidecar, JSON.stringify(doc));
      return entry.filename as string;
    });
    const plan = planPrune(v, opts({ keepLast: 1, keepFlips: 0 }), [], NOW, [], undefined, [ids[2]]);
    expect(plan.archives.zips.sort()).toEqual([1, 3].map(i => join(archives, filenames[i])).sort());
    expect(applyPrune(plan).deleted.zips).toBe(2);
    expect(readdirSync(archives).filter(n => n.endsWith(".zip")).sort()).toEqual([0, 2, 4].map(i => filenames[i]).sort());
  });

  it("a run named only by the ledger, outside every window, stays", () => {
    const { dir, v, results } = repo();
    const ids = series(v, "spec_p", 1, 5);
    mkdirSync(join(dir, "ledger"), { recursive: true });
    writeFileSync(join(dir, "ledger", "ledger.sql"), `INSERT INTO runs VALUES('${ids[2]}');`);
    writeFileSync(join(results, "latest.json"), JSON.stringify({ contract: "ygl-verifier-latest/1" }));
    const e = env();
    const dry = ok(cli(dir, ["--keep-last", "1"], e));
    expect(JSON.parse(JSON.stringify(dry.repos[0])).kept_by?.pinned ?? 1).toBeGreaterThanOrEqual(1);
    const applied = ok(cli(dir, ["--keep-last", "1", "--apply"], e));
    expect(applied.repos[0].deleted.reports).toBe(2);
    expect(existsSync(join(v, "reports", `${ids[2]}.json`)), "ledger-pinned run").toBe(true);
    for (const id of [ids[1], ids[3]]) expect(existsSync(join(v, "reports", `${id}.json`)), `reclaimed ${id}`).toBe(false);
  });
});

describe("verify prune --repo — verifier repositories on any node", () => {
  it("pins come from results and ledger, never from the self-check history; the history keeps its newest file per case", () => {
    const { dir, v, results } = repo();
    const ids = series(v, "spec_r", 1, 14);
    writeFileSync(join(results, "latest.json"), JSON.stringify({ contract: "ygl-verifier-latest/1", root_run_id: ids[1] }));
    writeFileSync(join(results, `abc123--${ids[2]}.json`), JSON.stringify({ root_run_id: ids[2] }));
    writeFileSync(join(dir, "ledger", "round.md"), `registered ${ids[3]}`);
    writeFileSync(join(results, "selfcheck-case-a.json"), JSON.stringify({ root_run_id: ids[4] }));
    writeFileSync(join(results, "selfcheck-fixture.json"), JSON.stringify({ cases: 1, pass: 1 }));
    const old = join(results, `selfcheck-case-a--${ids[5]}.json`);
    const newer = join(results, `selfcheck-case-a--${ids[6]}.json`);
    const other = join(results, `selfcheck-case-b--${ids[7]}.json`);
    for (const [f, t] of [[old, 1], [newer, 2], [other, 3]] as const) {
      writeFileSync(f, JSON.stringify({ root_run_id: basename(f).slice(-25, -5) }));
      utimesSync(f, new Date(Date.UTC(2026, 9, t)), new Date(Date.UTC(2026, 9, t)));
    }
    const t = repoTarget(dir);
    expect(t.root).toBe(v);
    const plan = planPrune(t.root, opts({ keepLast: 1, keepFlips: 0 }), [], NOW, t.pinPaths, t.skip);
    const gone = new Set(plan.outsideRetention);
    for (const i of [1, 2, 3, 4]) expect(gone.has(ids[i]), `pinned run ${i}`).toBe(false);
    for (const i of [5, 6, 7]) expect(gone.has(ids[i]), `history-only run ${i}`).toBe(true);
    const history = planSelfcheckHistory(dir);
    expect(history).toMatchObject({ total: 3, keep: 2, delete: [old] });
    applyPrune(plan, history);
    expect(existsSync(old)).toBe(false);
    for (const kept of [newer, other, join(results, "selfcheck-case-a.json"), join(results, "selfcheck-fixture.json"), join(results, "latest.json")]) expect(existsSync(kept), kept).toBe(true);
  });

  it("a repo whose latest.json is not ygl-verifier-latest/1 is refused before anything is planned", () => {
    const { dir, results } = repo();
    writeFileSync(join(results, "latest.json"), JSON.stringify({ contract: "something-else" }));
    expect(() => repoTarget(dir)).toThrow(/not ygl-verifier-latest\/1/);
  });

  it("CLI: several repos in one call, DB-free on a node without a workspace, dry run untouched, apply logs per repo", () => {
    const a = repo();
    const b = repo();
    series(a.v, "spec_a", 1, 12);
    series(b.v, "spec_b", 100, 4);
    for (const r of [a, b]) writeFileSync(join(r.results, "latest.json"), JSON.stringify({ contract: "ygl-verifier-latest/1" }));
    writeFileSync(join(a.results, `selfcheck-x--${rid(900)}.json`), "{}");
    writeFileSync(join(a.results, `selfcheck-x--${rid(901)}.json`), "{}");
    utimesSync(join(a.results, `selfcheck-x--${rid(900)}.json`), new Date(Date.UTC(2026, 9, 1)), new Date(Date.UTC(2026, 9, 1)));
    const node = join(ROOT, "tmp", `verify-prune-node-${process.pid}`);
    rmSync(node, { recursive: true, force: true });
    mkdirSync(node, { recursive: true });
    made.push(node);
    const env = { ...process.env, YGL_HOME: node, YGL_DB_URL: "", YGL_NO_UPDATE_CHECK: "1" };
    // two --keep-runs-in files must both pin (a last-wins parse would drop the first and delete its run)
    const p1 = join(node, "pins-1.txt");
    const p2 = join(node, "pins-2.txt");
    writeFileSync(p1, rid(2));
    writeFileSync(p2, rid(3));
    const args = ["verify", "prune", "--repo", a.dir, "--repo", b.dir, "--keep-last", "3", "--keep-runs-in", p1, "--keep-runs-in", p2];
    const before = [...tree(a.dir), ...tree(b.dir)];
    const dry = spawnSync(process.execPath, [BIN, ...args, "--json"], { cwd: ROOT, encoding: "utf8", env });
    expect(dry.status, dry.stdout + dry.stderr).toBe(0);
    const view = JSON.parse(dry.stdout);
    expect(view.apply).toBe(false);
    // a: 12 runs, last 3 + first + the two pinned (2, 3) stay, 6 go; b: 4 runs, last 3 + first stay, 1 goes
    expect(view.repos.map((r: any) => [r.repo, r.reports.delete, r.selfcheck_history.delete])).toEqual([[a.dir, 6, 1], [b.dir, 0, 0]]);
    expect(view.bytes_total).toBeGreaterThan(0);
    expect([...tree(a.dir), ...tree(b.dir)]).toEqual(before);
    expect(existsSync(join(node, "ygl-trees.db"))).toBe(false);
    const applied = JSON.parse(spawnSync(process.execPath, [BIN, ...args, "--apply", "--json"], { cwd: ROOT, encoding: "utf8", env }).stdout);
    expect(applied.repos[0]).toMatchObject({ deleted: { reports: 6, sidecars: 6, zips: 6, snapshots: 6, selfcheck_history: 1 }, failed: [] });
    expect(applied.repos[1]).toMatchObject({ deleted: { reports: 0, sidecars: 0, zips: 0, snapshots: 0, selfcheck_history: 0 }, failed: [] });
    for (const n of [1, 2, 3, 10, 11, 12]) expect(existsSync(join(a.v, "reports", `${rid(n)}.json`)), `kept ${n}`).toBe(true);
    for (const n of [4, 5, 6, 7, 8, 9]) expect(existsSync(join(a.v, "reports", `${rid(n)}.json`)), `reclaimed ${n}`).toBe(false);
    expect(existsSync(join(b.v, "reports", `${rid(100)}.json`)), "b first").toBe(true);
    for (const n of [100, 101, 102, 103]) expect(existsSync(join(b.v, "reports", `${rid(n)}.json`)), `b kept ${n}`).toBe(true);
    expect(pruneJournal(a.v).filter((entry) => entry.event === "complete")).toHaveLength(1);
    expect(pruneJournal(b.v).map((entry) => entry.event)).toEqual(["plan", "complete"]);
    expect(existsSync(join(a.results, `selfcheck-x--${rid(901)}.json`))).toBe(true);
    const bad = spawnSync(process.execPath, [BIN, "verify", "prune", "--repo", join(node, "nope"), "--json"], { cwd: ROOT, encoding: "utf8", env });
    expect(bad.status).toBe(2);
    expect(JSON.parse(bad.stdout).error).toMatch(/not a verifier repository/);
  });
});

describe("verify prune — 8fa2844 review (P1-1, P1-2, P2-1, P2-2, P2-3) and cited runs", () => {
  it("P1-1: --repo pins from any file anywhere in the repository — SQL and database ledgers, data files, ids glued to hex", () => {
    const { dir, v, results } = repo();
    const ids = series(v, "spec_p1", 1, 10);
    writeFileSync(join(results, "latest.json"), JSON.stringify({ contract: "ygl-verifier-latest/1" }));
    writeFileSync(join(dir, "ledger", "ledger.sql"), `INSERT INTO evidence VALUES('x','layerfs-real: overall=NEEDS-MATERIAL run_id=${ids[1]} target=abc');`);
    writeFileSync(join(dir, "ledger", "ygl-trees.db"), Buffer.concat([Buffer.alloc(64, 7), Buffer.from(ids[2]), Buffer.alloc(64, 9)]));
    mkdirSync(join(dir, "data"));
    writeFileSync(join(dir, "data", "pr-verifications.json"), JSON.stringify({ note: `baseline ${ids[3]} 148/148` }));
    writeFileSync(join(dir, "outbox.bin"), Buffer.from(`${ids[4]}deadbeefcafe0123456789`)); // glued to more hex
    mkdirSync(join(dir, "work", "snap", "selfcheck-x"), { recursive: true });
    writeFileSync(join(dir, "work", "snap", "selfcheck-x", "snap.sqlite"), ids[5]); // self-check working copy: not a pin
    const t = repoTarget(dir);
    const gone = new Set(planPrune(t.root, opts({ keepLast: 1, keepFlips: 0 }), [], NOW, t.pinPaths, t.skip).outsideRetention);
    for (const i of [1, 2, 3, 4]) expect(gone.has(ids[i]), `cited run ${i}`).toBe(false);
    for (const i of [5, 6, 7, 8]) expect(gone.has(ids[i]), `uncited run ${i}`).toBe(true);
  });

  it("P1-2: a zip reached through a link or junction that leaves archives/ is never deleted", () => {
    const h = home();
    const v = join(h, "verify");
    addRun(v, 1, "spec_l2", day(1));
    const outsideDir = join(h, "outside");
    mkdirSync(outsideDir);
    const outsideZip = join(outsideDir, "real.yglverify.zip");
    writeFileSync(outsideZip, "real-target");
    symlinkSync(outsideDir, join(v, "archives", "bridge"), process.platform === "win32" ? "junction" : "dir");
    const id2 = addRun(v, 2, "spec_l2", day(2), "PASS", { zip: false });
    writeFileSync(join(v, "archives", `${id2}.json`), JSON.stringify({ run_id: id2, archives: [{ filename: "real.yglverify.zip", path: join(v, "archives", "bridge", "real.yglverify.zip") }] }));
    addRun(v, 3, "spec_l2", day(3));
    const plan = planPrune(v, opts({ keepLast: 1, keepFlips: 0 }), [], NOW);
    expect(plan.outsideRetention).toEqual([id2]);
    expect(plan.archives.zips).toEqual([]);
    applyPrune(plan);
    expect(existsSync(outsideZip)).toBe(true);
  });

  it("P2-1: a zip an unreadable report's sidecar lists survives, even when a pruned run lists it too", () => {
    const v = join(home(), "verify");
    addRun(v, 1, "spec_u2", day(1));
    const shared = join(v, "archives", "shared.yglverify.zip");
    writeFileSync(shared, "zip");
    const id2 = addRun(v, 2, "spec_u2", day(2), "PASS", { zip: false });
    writeFileSync(join(v, "archives", `${id2}.json`), JSON.stringify({ run_id: id2, archives: [{ filename: "shared.yglverify.zip", path: shared }] }));
    addRun(v, 3, "spec_u2", day(3));
    writeFileSync(join(v, "reports", `${rid(70)}.json`), "{ not json");
    writeFileSync(join(v, "archives", `${rid(70)}.json`), JSON.stringify({ run_id: rid(70), archives: [{ filename: "shared.yglverify.zip", path: shared }] }));
    const plan = planPrune(v, opts({ keepLast: 1, keepFlips: 0 }), [], NOW);
    expect(plan.outsideRetention).toEqual([id2]);
    expect(plan.archives.zips).toEqual([]);
    applyPrune(plan);
    expect(existsSync(shared)).toBe(true);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("an unwritable self-check output stays and a retry finishes the cleanup", () => {
    const { dir, v, results } = repo();
    const [old] = selfcheckOutputs(results, 2);
    const plan = planPrune(v, opts(), [], NOW);
    const history = planSelfcheckHistory(dir);
    chmodSync(results, 0o555);
    let result;
    try {
      result = applyPrune(plan, history);
    } finally {
      chmodSync(results, 0o755);
    }
    expect(result.failed).toHaveLength(1);
    expect(existsSync(old)).toBe(true);
    const again = applyPrune(plan, planSelfcheckHistory(dir));
    expect(again).toMatchObject({ failed: [], deleted: { reports: 0, selfcheck_history: 1 } });
    expect(existsSync(old)).toBe(false);
  });

  it("cited: a kept run's snapshot keeps the runs it aggregates, transitively", () => {
    // older runs of each spec, so neither "recent" nor "first" keeps the child and grandchild — only "cited" can
    const v2 = join(home(), "verify");
    addRun(v2, 10, "spec_leaf", day(1), "PASS", { ver: 1 });
    const gc = addRun(v2, 11, "spec_leaf", day(2), "PASS", { ver: 1 });
    addRun(v2, 12, "spec_leaf", day(9), "PASS", { ver: 1 });
    addRun(v2, 20, "spec_group", day(1), "PASS", { ver: 1 });
    const ch = addRun(v2, 21, "spec_group", day(2), "PASS", { ver: 1 });
    addRun(v2, 22, "spec_group", day(9), "PASS", { ver: 1 });
    const root = addRun(v2, 30, "spec_root", day(2), "PASS", { ver: 1 });
    writeFileSync(join(v2, "snapshots", `${sha(30)}.sqlite`), `children run_id ${ch}`);
    writeFileSync(join(v2, "snapshots", `${sha(21)}.sqlite`), `children run_id ${gc}`);
    const p2 = planPrune(v2, opts({ keepLast: 1, keepFlips: 0 }), [], NOW);
    expect(p2.outsideRetention).not.toContain(root);
    expect(p2.outsideRetention).not.toContain(ch);
    expect(p2.outsideRetention).not.toContain(gc);
    expect(p2.kept_by.cited).toBe(2);
  });

  it("P2-3: prune never boots a workspace — a corrupt workspace DB fails the registry read loudly; --repo never opens one", () => {
    const h = home();
    writeFileSync(join(h, "ygl-trees.db"), "this is not a sqlite database at all, just bytes");
    series(join(h, "verify"), "spec_db", 1, 3);
    const env = { ...process.env, YGL_HOME: h, YGL_DB_URL: "", YGL_NO_UPDATE_CHECK: "1" };
    const own = spawnSync(process.execPath, [BIN, "verify", "prune", "--json"], { cwd: ROOT, encoding: "utf8", env });
    expect(own.status, own.stdout + own.stderr).toBe(1);
    expect(JSON.parse(own.stdout).error).toMatch(/cannot read the registry's run ids .*read-only/);
    const r = repo();
    series(r.v, "spec_dr", 1, 3);
    writeFileSync(join(r.results, "latest.json"), JSON.stringify({ contract: "ygl-verifier-latest/1" }));
    writeFileSync(join(r.dir, "state", "home", "ygl-trees.db"), "also not a database");
    const viaRepo = spawnSync(process.execPath, [BIN, "verify", "prune", "--repo", r.dir, "--json"], { cwd: ROOT, encoding: "utf8", env });
    expect(viaRepo.status, viaRepo.stdout + viaRepo.stderr).toBe(0);
    expect(JSON.parse(viaRepo.stdout).repos[0].reports.total).toBe(3);
    expect(readFileSync(join(h, "ygl-trees.db"), "utf8")).toMatch(/^this is not a sqlite database/);
  });
});

describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("verify prune — dfcf886 review P1: a pin source that cannot be read stops everything", () => {
  it("an unreadable --keep-runs-in file or folder, or a broken link in scope, throws before any plan", () => {
    const h = home();
    const v = join(h, "verify");
    series(v, "spec_ur", 1, 4);
    const pin = join(h, "pins.txt");
    writeFileSync(pin, rid(2));
    chmodSync(pin, 0o000);
    try {
      expect(() => planPrune(v, opts({ keepLast: 1, keepFlips: 0, pins: [pin] }), [], NOW)).toThrow(/cannot read pin source .*pins\.txt.*nothing was deleted/);
    } finally {
      chmodSync(pin, 0o644);
    }
    const dir = join(h, "pindir");
    mkdirSync(dir);
    writeFileSync(join(dir, "a.json"), rid(2));
    chmodSync(dir, 0o000);
    try {
      expect(() => planPrune(v, opts({ keepLast: 1, keepFlips: 0, pins: [dir] }), [], NOW)).toThrow(/cannot read pin source .*pindir/);
    } finally {
      chmodSync(dir, 0o755);
    }
    symlinkSync(join(h, "gone.sql"), join(dir, "broken.sql"));
    expect(() => planPrune(v, opts({ keepLast: 1, keepFlips: 0, pins: [dir] }), [], NOW)).toThrow(/cannot read pin source .*broken\.sql/);
    expect(readdirSync(join(v, "reports"))).toHaveLength(4);
  });

  it("CLI: an unreadable ledger in the second repo fails the call rc=1 and leaves the first repo untouched", () => {
    const a = repo();
    const b = repo();
    series(a.v, "spec_ma", 1, 8);
    series(b.v, "spec_mb", 100, 4);
    for (const r of [a, b]) writeFileSync(join(r.results, "latest.json"), JSON.stringify({ contract: "ygl-verifier-latest/1" }));
    const ledger = join(b.dir, "ledger", "ledger.sql");
    writeFileSync(ledger, `INSERT … ${rid(101)} …`);
    chmodSync(ledger, 0o000);
    const node = join(ROOT, "tmp", `verify-prune-p1-${process.pid}`);
    mkdirSync(node, { recursive: true });
    made.push(node);
    const before = [...tree(a.dir), ...tree(b.dir)];
    let r;
    try {
      r = spawnSync(process.execPath, [BIN, "verify", "prune", "--repo", a.dir, "--repo", b.dir, "--keep-last", "1", "--apply", "--json"], { cwd: ROOT, encoding: "utf8", env: { ...process.env, YGL_HOME: node, YGL_DB_URL: "", YGL_NO_UPDATE_CHECK: "1" } });
    } finally {
      chmodSync(ledger, 0o644);
    }
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(JSON.parse(r.stdout).error).toMatch(/cannot read pin source .*ledger\.sql/);
    expect([...tree(a.dir), ...tree(b.dir)]).toEqual(before);
  });
});

describe("verify prune --check-budget (#259 C3/D3 read-only storage budget audit)", () => {
  it("measureVerifyStorage enforces exact C3 boundaries (reports_files and verify_bytes), ignores symlinks, and summarizes prune-log.jsonl", () => {
    expect(STORAGE_BUDGET_DEFAULTS).toEqual({ maxReports: 2000, maxBytes: 1024 ** 3 });
    const h = home();
    const v = join(h, "verify");
    series(v, "spec_budget", 1, 3);
    writeFileSync(
      join(v, "prune-log.jsonl"),
      JSON.stringify({ at: "2026-11-05T07:03:00.000Z", deleted: { reports: 10 } }) + "\n"
    );
    // Symlink inside verify/ pointing to a large outside file must not be followed into verify_bytes.
    const outside = join(h, "outside.bin");
    writeFileSync(outside, Buffer.alloc(64 * 1024, 0x41));
    if (process.platform !== "win32") symlinkSync(outside, join(v, "ext-link.bin"));

    const baseline = measureVerifyStorage(v, { maxReports: 3, maxBytes: 1024 * 1024 });
    expect(baseline.reports_files).toBe(3);
    expect(baseline.archives_files).toBe(6); // 3 sidecars + 3 zips
    expect(baseline.verify_bytes).toBeLessThan(64 * 1024);
    expect(baseline.prune_log_entries).toBe(1);
    expect(baseline.last_pruned_at).toBe("2026-11-05T07:03:00.000Z");
    expect(baseline.over_budget).toBe(false);
    expect(baseline.breaches).toEqual([]);
    expect(baseline.verdict).toBe("PASS");

    // Exact byte boundary = PASS; 1 byte below = FAIL ["verify_bytes"].
    expect(measureVerifyStorage(v, { maxReports: 3, maxBytes: baseline.verify_bytes }).verdict).toBe("PASS");
    const overBytes = measureVerifyStorage(v, { maxReports: 3, maxBytes: baseline.verify_bytes - 1 });
    expect(overBytes.over_budget).toBe(true);
    expect(overBytes.breaches).toEqual(["verify_bytes"]);
    expect(overBytes.verdict).toBe("FAIL");

    // 1 report over = FAIL ["reports_files"]; both over = FAIL ["reports_files", "verify_bytes"].
    const overReports = measureVerifyStorage(v, { maxReports: 2, maxBytes: baseline.verify_bytes });
    expect(overReports.breaches).toEqual(["reports_files"]);
    expect(overReports.verdict).toBe("FAIL");

    const overBoth = measureVerifyStorage(v, { maxReports: 2, maxBytes: baseline.verify_bytes - 1 });
    expect(overBoth.breaches).toEqual(["reports_files", "verify_bytes"]);
    expect(overBoth.verdict).toBe("FAIL");
  });

  it.each(["verify", "reports", "archives"])("leaves a linked %s directory unmeasured", (entry) => {
    const fixture = home();
    const root = join(fixture, "verify");
    const path = entry === "verify" ? root : join(root, entry);
    writeFileSync(join(path, "fixture.json"), "report bytes");
    const target = join(fixture, "linked-target");
    renameSync(path, target);
    symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");

    expect(measureVerifyStorage(root, { maxBytes: 1, maxReports: 1 })).toMatchObject({
      verdict: "FAIL",
      over_budget: false,
      reports_files: 0,
      archives_files: 0,
      verify_bytes: 0,
      unreadable: [path + ": symbolic link"],
    });
    expect(readFileSync(join(target, "fixture.json"), "utf8")).toBe("report bytes");
  });

  it("bundled CLI reports a linked reports directory as an unmeasured fleet member", () => {
    const linked = repo();
    const healthy = repo();
    for (const { results } of [linked, healthy]) {
      writeFileSync(join(results, "latest.json"), JSON.stringify({ contract: "ygl-verifier-latest/1" }));
    }
    const reports = join(linked.v, "reports");
    const target = join(linked.dir, "linked-target");
    writeFileSync(join(reports, "fixture.json"), "report bytes");
    renameSync(reports, target);
    symlinkSync(target, reports, process.platform === "win32" ? "junction" : "dir");
    const result = spawnSync(process.execPath, [
      BIN, "verify", "prune", "--check-budget", "--repo", linked.dir, "--repo", healthy.dir,
      "--max-reports", "1", "--max-bytes", "1", "--json",
    ], { cwd: ROOT, encoding: "utf8", env: { ...process.env, YGL_HOME: home(), YGL_DB_URL: "", YGL_NO_UPDATE_CHECK: "1" } });
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      overall: "FAIL",
      over_budget_members: [],
      unmeasured_members: [basename(linked.dir)],
      repos: [
        { repo: linked.dir, verdict: "FAIL", unreadable: [reports + ": symbolic link"] },
        { repo: healthy.dir, verdict: "PASS" },
      ],
    });
  });

  it("prunePreflight enforces --check-budget mutual exclusion and positive-integer budget bounds (rc=2)", () => {
    expect(prunePreflight({ "check-budget": true })).toBeNull();
    expect(prunePreflight({ "check-budget": true, "max-reports": "2000", "max-bytes": "1073741824" })).toBeNull();
    expect(prunePreflight({ "check-budget": "yes" })).toMatch(/--check-budget takes no value/);
    for (const conflict of ["apply", "keep-last", "keep-flips", "keep-runs-in", "min-age-minutes"]) {
      expect(prunePreflight({ "check-budget": true, [conflict]: conflict === "apply" ? true : "1" }), conflict).toMatch(/cannot be combined with --check-budget/);
    }
    expect(prunePreflight({ "max-reports": "100" })).toMatch(/--max-reports only applies with --check-budget/);
    expect(prunePreflight({ "max-bytes": "100" })).toMatch(/--max-bytes only applies with --check-budget/);
    expect(prunePreflight({ "check-budget": true, "max-reports": "0" })).toMatch(/--max-reports needs a positive integer/);
    expect(prunePreflight({ "check-budget": true, "max-bytes": "abc" })).toMatch(/--max-bytes needs a positive integer/);
  });

  it("bundled CLI --check-budget on workspace home: PASS rc=0, FAIL rc=1, read-only and never opens SQLite", () => {
    const h = home();
    const v = join(h, "verify");
    series(v, "spec_cli_budget", 1, 4);
    writeFileSync(join(h, "ygl-trees.db"), "corrupt-non-sqlite-bytes");
    const before = tree(h);
    const env = { ...process.env, YGL_HOME: h, YGL_DB_URL: "", YGL_NO_UPDATE_CHECK: "1" };

    const passRun = spawnSync(process.execPath, [BIN, "verify", "prune", "--check-budget", "--max-reports", "4", "--json"], { cwd: ROOT, encoding: "utf8", env });
    expect(passRun.status, passRun.stdout + passRun.stderr).toBe(0);
    const passBody = JSON.parse(passRun.stdout);
    expect(passBody.mode).toBe("check-budget");
    expect(passBody.overall).toBe("PASS");
    expect(passBody.reports_files).toBe(4);
    expect(passBody.breaches).toEqual([]);

    const failRun = spawnSync(process.execPath, [BIN, "verify", "prune", "--check-budget", "--max-reports", "3", "--json"], { cwd: ROOT, encoding: "utf8", env });
    expect(failRun.status, failRun.stdout + failRun.stderr).toBe(1);
    const failBody = JSON.parse(failRun.stdout);
    expect(failBody.overall).toBe("FAIL");
    expect(failBody.over_budget).toBe(true);
    expect(failBody.breaches).toEqual(["reports_files"]);

    // Pure read-only: zero files added, deleted, or modified.
    expect(tree(h)).toEqual(before);
  });

  it.skipIf(process.platform === "win32")("bundled CLI refuses a linked prune journal (#259)", () => {
    const h = home();
    const log = join(h, "verify", "prune-log.jsonl");
    const outside = join(h, "outside.jsonl");
    const journal = JSON.stringify({ event: "complete", at: day(1) }) + "\n";
    writeFileSync(outside, journal);
    symlinkSync(outside, log);
    const before = tree(h);

    const env = { ...process.env, YGL_HOME: h, YGL_DB_URL: "", YGL_NO_UPDATE_CHECK: "1" };
    const result = spawnSync(process.execPath, [BIN, "verify", "prune", "--check-budget", "--json"], { cwd: ROOT, encoding: "utf8", env });
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      overall: "FAIL",
      over_budget: false,
      unreadable: [log + ": symbolic link"],
      prune_log_entries: 0,
      last_pruned_at: null,
    });
    expect(tree(h)).toEqual(before);
    expect(readFileSync(outside, "utf8")).toBe(journal);
  });

  it("reports a directory in place of a prune journal as unreadable", () => {
    const root = join(home(), "verify");
    const journal = join(root, "prune-log.jsonl");
    mkdirSync(journal);
    expect(measureVerifyStorage(root)).toMatchObject({
      verdict: "FAIL",
      over_budget: false,
      unreadable: [journal + ": not a regular file"],
      prune_log_entries: 0,
      last_pruned_at: null,
    });
  });
  it("bundled CLI counts completed prunes in a mixed-version journal (#259 C2)", () => {
    const h = home();
    const log = join(h, "verify", "prune-log.jsonl");
    const completedAt = day(3);
    const journal = [
      JSON.stringify({ at: day(1), deleted: { reports: 10 } }),
      JSON.stringify({ event: "plan", attempt_id: "a", at: day(2) }),
      JSON.stringify({ event: "reconciled", attempt_id: "old", at: day(2), observed: "missing" }),
      JSON.stringify({ event: "deleted", attempt_id: "a", at: day(2), kind: "selfcheck_history" }),
      JSON.stringify({ event: "complete", attempt_id: "a", at: completedAt }),
      JSON.stringify({ event: "plan", attempt_id: "b", at: day(4) }),
      '{"event":"complete","attempt_id":"b","at":',
    ].join("\n");
    writeFileSync(log, journal);

    const env = { ...process.env, YGL_HOME: h, YGL_DB_URL: "", YGL_NO_UPDATE_CHECK: "1" };
    const result = spawnSync(process.execPath, [BIN, "verify", "prune", "--check-budget", "--json"], { cwd: ROOT, encoding: "utf8", env });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ overall: "PASS", prune_log_entries: 2, last_pruned_at: completedAt });
    expect(readFileSync(log, "utf8")).toBe(journal);
  });

  it("bundled CLI --check-budget --repo <a> --repo <b> names only over-budget fleet members and leaves repos untouched", () => {
    const a = repo();
    const b = repo();
    series(a.v, "spec_fa", 1, 2);
    series(b.v, "spec_fb", 10, 5);
    for (const r of [a, b]) writeFileSync(join(r.results, "latest.json"), JSON.stringify({ contract: "ygl-verifier-latest/1" }));
    const before = [...tree(a.dir), ...tree(b.dir)];
    const node = join(ROOT, "tmp", `verify-budget-fleet-${process.pid}`);
    mkdirSync(node, { recursive: true });
    made.push(node);
    const env = { ...process.env, YGL_HOME: node, YGL_DB_URL: "", YGL_NO_UPDATE_CHECK: "1" };

    const failFleet = spawnSync(
      process.execPath,
      [BIN, "verify", "prune", "--check-budget", "--repo", a.dir, "--repo", b.dir, "--max-reports", "3", "--json"],
      { cwd: ROOT, encoding: "utf8", env }
    );
    expect(failFleet.status, failFleet.stdout + failFleet.stderr).toBe(1);
    const body = JSON.parse(failFleet.stdout);
    expect(body.mode).toBe("check-budget");
    expect(body.overall).toBe("FAIL");
    expect(body.over_budget_members).toHaveLength(1);
    expect(body.repos[0].verdict).toBe("PASS");
    expect(body.repos[1].verdict).toBe("FAIL");
    expect(body.repos[1].breaches).toEqual(["reports_files"]);
    expect(body.over_budget_members).toEqual([body.repos[1].member]);
    expect(body.totals.reports_files).toBe(7);

    const passFleet = spawnSync(
      process.execPath,
      [BIN, "verify", "prune", "--check-budget", "--repo", a.dir, "--repo", b.dir, "--max-reports", "5", "--json"],
      { cwd: ROOT, encoding: "utf8", env }
    );
    expect(passFleet.status, passFleet.stdout + passFleet.stderr).toBe(0);
    expect(JSON.parse(passFleet.stdout).over_budget_members).toEqual([]);
    expect([...tree(a.dir), ...tree(b.dir)]).toEqual(before);
  });
});

// A leaf that cannot see part of a member must not turn green on the part it did see. chmod does not bind root or win32.
describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("verify prune --check-budget with unreadable paths (#259 C3)", () => {
  const withMode = <T>(path: string, mode: number, fn: () => T): T => {
    chmodSync(path, mode);
    try {
      return fn();
    } finally {
      chmodSync(path, 0o755);
    }
  };
  const member = () => {
    const m = repo();
    series(m.v, "spec_unread", 1, 3);
    mkdirSync(join(m.v, "snapshots"), { recursive: true });
    writeFileSync(join(m.v, "snapshots", "big.sqlite"), Buffer.alloc(100_000, 0x42));
    writeFileSync(join(m.results, "latest.json"), JSON.stringify({ contract: "ygl-verifier-latest/1" }));
    return m;
  };

  it("an unreadable subdirectory is FAIL and named, not a smaller PASS", () => {
    const { v } = member();
    expect(measureVerifyStorage(v, { maxBytes: 50_000 })).toMatchObject({ verdict: "FAIL", breaches: ["verify_bytes"] });
    expect(measureVerifyStorage(v)).toMatchObject({ verdict: "PASS" });
    expect(measureVerifyStorage(v)).not.toHaveProperty("unreadable");
    const hidden = join(v, "snapshots");
    const r = withMode(hidden, 0o000, () => measureVerifyStorage(v, { maxBytes: 50_000 }));
    expect(r.verdict).toBe("FAIL");
    expect(r.over_budget).toBe(false);
    expect(r.unreadable).toEqual([`${hidden}: EACCES`]);
  });

  it("reports/ that lists but cannot be entered, or cannot be listed, is FAIL instead of 0 reports", () => {
    const { v } = member();
    const reports = join(v, "reports");
    for (const mode of [0o600, 0o000]) {
      const r = withMode(reports, mode, () => measureVerifyStorage(v, { maxReports: 2 }));
      expect(r.verdict, mode.toString(8)).toBe("FAIL");
      expect(r.unreadable?.every((line) => line.startsWith(reports)), String(r.unreadable)).toBe(true);
    }
  });

  it("an unreadable verify root is FAIL; a subdirectory that simply does not exist stays PASS", () => {
    const { v } = member();
    const r = withMode(v, 0o000, () => measureVerifyStorage(v));
    expect(r).toMatchObject({ verdict: "FAIL", unreadable: expect.arrayContaining([expect.stringContaining(`${v}`)]) });
    rmSync(join(v, "snapshots"), { recursive: true });
    expect(measureVerifyStorage(v)).toMatchObject({ verdict: "PASS", breaches: [] });
    expect(measureVerifyStorage(v)).not.toHaveProperty("unreadable");
    // a home that never ran verify has no verify/ at all: nothing there, nothing unreadable
    const never = measureVerifyStorage(join(v, "never-created"));
    expect(never).toMatchObject({ verdict: "PASS", reports_files: 0, verify_bytes: 0 });
    expect(never).not.toHaveProperty("unreadable");
  });

  it("bundled CLI: one unmeasured member turns the fleet red by name and the others are still reported", () => {
    const a = member();
    const b = member();
    const node = join(ROOT, "tmp", `verify-budget-unread-${process.pid}`);
    mkdirSync(node, { recursive: true });
    made.push(node);
    const env = { ...process.env, YGL_HOME: node, YGL_DB_URL: "", YGL_NO_UPDATE_CHECK: "1" };
    const run = (...extra: string[]) => spawnSync(process.execPath, [BIN, "verify", "prune", "--check-budget", "--repo", a.dir, "--repo", b.dir, ...extra], { cwd: ROOT, encoding: "utf8", env });
    expect(run().status).toBe(0);
    for (const sub of ["snapshots", "reports"]) {
      const [json, text] = withMode(join(b.v, sub), 0o000, () => [run("--json"), run()]);
      expect(json.status, json.stdout + json.stderr).toBe(1);
      const body = JSON.parse(json.stdout);
      expect(body.overall).toBe("FAIL");
      expect(body.over_budget_members).toEqual([]);
      expect(body.unmeasured_members).toEqual([body.repos[1].member]);
      expect(body.repos[0]).toMatchObject({ verdict: "PASS", reports_files: 3 });
      expect(text.status).toBe(1);
      expect(text.stdout).toContain(`could not measure ${body.repos[1].member}`);
      expect(text.stdout).toContain(`${join(b.v, sub)}: EACCES`);
    }
  });
});

describe("verify prune --apply D3 before/after storage accounting (#259 C2/D3)", () => {
  it("--apply leaves the target intact if the prune journal cannot be opened (#259)", () => {
    const h = home();
    const v = join(h, "verify");
    series(v, "spec_journal", 1, 3);
    mkdirSync(join(v, "prune-log.jsonl"));
    const before = tree(v);
    const args = [BIN, "verify", "prune", "--keep-last", "1", "--keep-flips", "0", "--min-age-minutes", "0", "--json"];
    const run = (...extra: string[]) => spawnSync(process.execPath, [...args, ...extra], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, YGL_HOME: h, YGL_DB_URL: "", YGL_PG_URL: "", YGL_NO_UPDATE_CHECK: "1" },
    });

    const plan = run();
    expect(plan.status, plan.stdout + plan.stderr).toBe(0);
    // the dry run names one reclaimable report; the apply below must still leave every file untouched
    expect(JSON.parse(plan.stdout).reports).toMatchObject({ total: 3, keep: 2, delete: 1 });
    const result = run("--apply");
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(JSON.parse(result.stdout).error).toContain("prune-log.jsonl");
    expect(tree(v)).toEqual(before);
  });

  function runJournalFixture(h: string, extra: string[], preload?: string) {
    const args = [BIN, "verify", "prune", "--keep-last", "1", "--keep-flips", "0", "--min-age-minutes", "0", "--apply", "--json", ...extra];
    return spawnSync(process.execPath, preload ? ["--require", preload, ...args] : args, {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, YGL_HOME: h, YGL_DB_URL: "", YGL_PG_URL: "", YGL_NO_UPDATE_CHECK: "1" },
    });
  }

  it("#559: a failed report unlink preserves its evidence while another report is reclaimed", () => {
    const h = home();
    const v = join(h, "verify");
    const spec = "spec_failed_unlink";
    const ids = series(v, spec, 1, 4);
    const evidence = (n: number) => [
      join(v, "reports", ids[n - 1] + ".json"),
      join(v, "archives", ids[n - 1] + ".json"),
      join(v, "archives", `yglverify-${spec}-${ids[n - 1]}.yglverify.zip`),
      join(v, "snapshots", sha(n) + ".sqlite"),
    ];
    const protectedFiles = [...evidence(1), ...evidence(2), ...evidence(4)];
    const before = protectedFiles.map((file) => readFileSync(file));
    const [report, ...ownedEvidence] = evidence(2);
    const preload = join(h, "unlink-fault.cjs");
    writeFileSync(preload, [
      'const fs = require("node:fs");',
      'const unlink = fs.unlinkSync;',
      'fs.unlinkSync = function (file, ...args) {',
      `  if (file === ${JSON.stringify(report)}) throw Object.assign(new Error("fixture report unlink failure"), { code: "EACCES" });`,
      '  return unlink(file, ...args);',
      '};',
      'require("node:module").syncBuiltinESMExports();',
    ].join("\n"));

    const result = runJournalFixture(h, [], preload);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      reports: { delete: 2 },
      deleted: { reports: 1, sidecars: 1, zips: 1, snapshots: 1, selfcheck_history: 0 },
      failed: [report + ": EACCES"],
    });
    expect(protectedFiles.map((file) => readFileSync(file))).toEqual(before);
    expect(evidence(3).every((file) => !existsSync(file))).toBe(true);
    const records = pruneJournal(v);
    expect(records).toContainEqual(expect.objectContaining({ event: "delete_failed", kind: "reports", path: report, error: "EACCES" }));
    for (const path of ownedEvidence) {
      expect(records).toContainEqual(expect.objectContaining({ event: "kept", path }));
      expect(records.some((entry) => entry.event === "deleting" && entry.path === path)).toBe(false);
    }

    const retried = runJournalFixture(h, []);
    expect(retried.status, retried.stdout + retried.stderr).toBe(0);
    expect(JSON.parse(retried.stdout).deleted).toMatchObject({ reports: 1, sidecars: 1, zips: 1, snapshots: 1 });
    expect(evidence(2).every((file) => !existsSync(file))).toBe(true);
  });

  it("#559: a failed report unlink plus a failed reports listing preserves every cited file", () => {
    const h = home();
    const v = join(h, "verify");
    const spec = "spec_failed_listing";
    const ids = series(v, spec, 1, 4);
    const evidence = (n: number) => [
      join(v, "reports", ids[n - 1] + ".json"),
      join(v, "archives", ids[n - 1] + ".json"),
      join(v, "archives", `yglverify-${spec}-${ids[n - 1]}.yglverify.zip`),
      join(v, "snapshots", sha(n) + ".sqlite"),
    ];
    const protectedFiles = [...evidence(1), ...evidence(2), ...evidence(3), ...evidence(4)];
    const before = protectedFiles.map((file) => readFileSync(file));
    const report = evidence(2)[0];
    const reportsDir = join(v, "reports");
    const preload = join(h, "listing-fault.cjs");
    writeFileSync(preload, [
      'const fs = require("node:fs");',
      'const unlink = fs.unlinkSync, readdir = fs.readdirSync;',
      'let armed = false;',
      'const denied = () => Object.assign(new Error("fixture access denied"), { code: "EACCES" });',
      'fs.unlinkSync = function (file, ...args) {',
      `  if (file === ${JSON.stringify(report)}) { armed = true; throw denied(); }`,
      '  return unlink(file, ...args);',
      '};',
      'fs.readdirSync = function (dir, ...args) {',
      `  if (armed && dir === ${JSON.stringify(reportsDir)}) throw denied();`,
      '  return readdir(dir, ...args);',
      '};',
      'require("node:module").syncBuiltinESMExports();',
    ].join("\n"));

    const result = runJournalFixture(h, [], preload);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    const body = JSON.parse(result.stdout);
    expect(body.failed).toEqual(expect.arrayContaining([report + ": EACCES", reportsDir + ": EACCES"]));
    expect(body.deleted).toMatchObject({ reports: 0, sidecars: 0, zips: 0, snapshots: 0 });
    expect(protectedFiles.map((file) => readFileSync(file))).toEqual(before);
    const records = pruneJournal(v);
    expect(records).toContainEqual(expect.objectContaining({ event: "delete_failed", kind: "reports", path: report, error: "EACCES" }));
    for (const path of protectedFiles.filter((file) => file !== report)) {
      expect(records.some((entry) => entry.event === "deleting" && entry.path === path)).toBe(false);
    }
    expect(records.filter((entry) => entry.event === "kept" && String(entry.reason).startsWith("enumeration failed"))).toHaveLength(7);
  });

  it.each(["open", "append", "sync"])("failure to %s the second journal prevents deletion in every target", (phase) => {
    const h = home();
    const a = repo(), b = repo();
    for (const r of [a, b]) {
      series(r.v, "spec_batch", 1, 3);
      selfcheckOutputs(r.results, 3);
      writeFileSync(join(r.results, "latest.json"), JSON.stringify({ contract: "ygl-verifier-latest/1" }));
    }
    const before = [tree(a.dir), tree(b.dir)];
    const preload = join(h, "fault.cjs");
    writeFileSync(preload, [
      'const fs = require("node:fs");',
      'let secondFd;',
      'const open = fs.openSync, append = fs.appendFileSync, sync = fs.fsyncSync;',
      'fs.openSync = function (path, flags, ...args) {',
      `  const target = path === ${JSON.stringify(join(b.v, "prune-log.jsonl"))};`,
      `  if (target && ${JSON.stringify(phase)} === "open") throw new Error("fixture journal open failure");`,
      '  const fd = open(path, flags, ...args);',
      '  if (target) secondFd = fd;',
      '  return fd;',
      '};',
      `fs.appendFileSync = (fd, ...args) => { if (fd === secondFd && ${JSON.stringify(phase)} === "append") throw new Error("fixture journal append failure"); return append(fd, ...args); };`,
      `fs.fsyncSync = (fd) => { if (fd === secondFd && ${JSON.stringify(phase)} === "sync") throw new Error("fixture journal sync failure"); return sync(fd); };`,
      'require("node:module").syncBuiltinESMExports();',
    ].join("\n"));
    const result = runJournalFixture(h, ["--repo", a.dir, "--repo", b.dir], preload);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(JSON.parse(result.stdout).error).toContain("fixture journal " + phase + " failure");
    for (const [i, r] of [a, b].entries()) {
      expect(tree(r.dir).filter((file) => !file.startsWith(join(r.v, "prune-log.jsonl")))).toEqual(before[i]);
      expect(measureVerifyStorage(r.v).prune_log_entries).toBe(0);
    }
    if (phase !== "open") expect(pruneJournal(a.v).map((entry) => entry.event)).toEqual(["plan"]);
  });

  it.each(["process exit", "append failure"])("reconciles the journal after unlink and before its result: %s", (fault) => {
    const h = home();
    const { dir, v, results } = repo();
    writeFileSync(join(results, "latest.json"), JSON.stringify({ contract: "ygl-verifier-latest/1" }));
    selfcheckOutputs(results, 3);
    const args = ["--repo", dir];
    const ids = series(v, "spec_interrupted", 1, 4); // keepLast 1 + first: run 2 is the first report reclaimed
    const preload = join(h, "interrupt.cjs");
    writeFileSync(preload, [
      'const fs = require("node:fs");',
      'const append = fs.appendFileSync;',
      'fs.appendFileSync = function (fd, line, ...args) {',
      '  if (typeof line === "string" && line.includes(\'"event":"deleted"\')) {',
      '    ' + (fault === "process exit" ? 'process.exit(73);' : 'throw new Error("fixture deleted record write failure");'),
      '  }',
      '  return append(fd, line, ...args);',
      '};',
      'require("node:module").syncBuiltinESMExports();',
    ].join("\n"));
    const interrupted = runJournalFixture(h, args, preload);
    expect(interrupted.status, interrupted.stdout + interrupted.stderr).toBe(fault === "process exit" ? 73 : 1);
    if (fault === "append failure") expect(JSON.parse(interrupted.stdout).error).toContain("fixture deleted record write failure");
    const [plan, intent, ...rest] = pruneJournal(v);
    expect(plan).toMatchObject({ event: "plan", attempt_id: expect.any(String), files: { reports: expect.any(Array), selfcheck_history: expect.any(Array) } });
    expect(plan.files.selfcheck_history).toHaveLength(2);
    expect(plan.files.reports).toEqual([join(v, "reports", `${rid(2)}.json`), join(v, "reports", `${rid(3)}.json`)]);
    expect(intent).toEqual({ event: "deleting", kind: "reports", path: plan.files.reports[0], attempt_id: plan.attempt_id });
    expect(rest).toEqual([]);
    expect(Object.values(plan.files).flat().filter((file) => !existsSync(file as string))).toEqual([intent.path]);
    expect(measureVerifyStorage(v)).toMatchObject({ prune_log_entries: 0, last_pruned_at: null });

    const resumed = runJournalFixture(h, args);
    expect(resumed.status, resumed.stdout + resumed.stderr).toBe(0);
    const records = pruneJournal(v);
    const [originalPlan, originalIntent, reconciled, ...extra] = records.filter((entry) => entry.attempt_id === plan.attempt_id);
    expect([originalPlan, originalIntent]).toEqual([plan, intent]);
    expect(reconciled).toEqual({ ...intent, event: "reconciled", observed: "missing", at: expect.any(String) });
    expect(extra).toEqual([]);
    expect(records.indexOf(reconciled)).toBeLessThan(records.findIndex((entry) => entry.event === "deleted"));
    const resumedDeletes = records.filter((entry) => entry.event === "deleted").map((entry) => entry.path);
    expect([...resumedDeletes, reconciled.path].sort()).toEqual(Object.values(plan.files).flat().sort());
    expect(records.at(-1)).toMatchObject({ event: "complete" });
    expect(records.at(-1).attempt_id).not.toBe(plan.attempt_id);
    // runs 2 and 3 were reclaimed; run 1 (first) and run 4 (last) stay
    expect(readdirSync(join(v, "reports")).sort()).toEqual([ids[0], ids[3]].map((id) => id + ".json"));
    expect(measureVerifyStorage(v).prune_log_entries).toBe(1);

    const retried = runJournalFixture(h, args);
    expect(retried.status, retried.stdout + retried.stderr).toBe(0);
    expect(pruneJournal(v).filter((entry) => entry.event === "reconciled")).toEqual([reconciled]);
  });

  it("applyPrune records exact storage_before and storage_after in result and prune-log.jsonl", () => {
    const h = home();
    const v = join(h, "verify");
    series(v, "spec_d3", 1, 6);
    const expectedBefore = snapshotVerifyStorage(v);
    expect(expectedBefore.reports_files).toBe(6);
    expect(expectedBefore.archives_files).toBe(12);

    const plan = planPrune(v, opts({ keepLast: 2, keepFlips: 0, apply: true }), [], NOW);
    const res = applyPrune(plan, undefined, new Date("2026-11-05T00:00:00Z"));
    expect(res.deleted).toEqual({ reports: 3, sidecars: 3, zips: 3, snapshots: 3, selfcheck_history: 0 });
    expect(res.storage_before).toEqual(expectedBefore);
    expect(res.storage_after.reports_files).toBe(3);
    expect(res.storage_after.archives_files).toBe(6);
    expect(res.storage_after.verify_bytes).toBeLessThan(res.storage_before.verify_bytes);
    expect(res.storage_after.verify_bytes).toBeGreaterThan(0);
    // the same files the budget check counts
    expect(snapshotVerifyStorage(v)).toMatchObject({ reports_files: 3, archives_files: 6 });

    const logEntry = pruneJournal(v).at(-1);
    expect(logEntry.storage_before).toEqual(res.storage_before);
    expect(logEntry.storage_after).toEqual(res.storage_after);
    // The apply snapshots exclude this attempt’s journal growth. The on-disk budget includes it.
    expect(snapshotVerifyStorage(v).verify_bytes).toBeGreaterThan(res.storage_after.verify_bytes);
  });

  it("zero-delete applyPrune keeps storage_before === storage_after in result and log", () => {
    const h = home();
    const v = join(h, "verify");
    series(v, "spec_d3_noop", 1, 2);
    const snap = snapshotVerifyStorage(v);
    const plan = planPrune(v, opts({ keepLast: 10, keepFlips: 0, apply: true }), [], NOW);
    const res = applyPrune(plan, undefined, new Date("2026-11-05T00:00:00Z"));
    expect(res.deleted.reports).toBe(0);
    expect(res.storage_before).toEqual(snap);
    expect(res.storage_after).toEqual(snap);
    const logEntry = pruneJournal(v).at(-1);
    expect(logEntry.storage_before).toEqual(snap);
    expect(logEntry.storage_after).toEqual(snap);
  });

  it("bundled CLI dry-run omits storage_before/after; --apply emits matching before/after in JSON, human output, and prune-log.jsonl", () => {
    const r = repo();
    series(r.v, "spec_d3_cli", 1, 5);
    selfcheckOutputs(r.results, 2);
    writeFileSync(join(r.results, "latest.json"), JSON.stringify({ contract: "ygl-verifier-latest/1" }));
    const node = join(ROOT, "tmp", `verify-d3-cli-${process.pid}`);
    mkdirSync(node, { recursive: true });
    made.push(node);
    const env = { ...process.env, YGL_HOME: node, YGL_DB_URL: "", YGL_NO_UPDATE_CHECK: "1" };

    // Dry-run leaves JSON shape untouched and writes no log
    const dry = spawnSync(process.execPath, [BIN, "verify", "prune", "--repo", r.dir, "--keep-last", "1", "--keep-flips", "0", "--json"], { cwd: ROOT, encoding: "utf8", env });
    expect(dry.status, dry.stdout + dry.stderr).toBe(0);
    const dryBody = JSON.parse(dry.stdout);
    expect(dryBody.repos[0].storage_before).toBeUndefined();
    expect(dryBody.repos[0].storage_after).toBeUndefined();
    expect(existsSync(join(r.v, "prune-log.jsonl"))).toBe(false);

    // Apply emits storage_before / storage_after matching prune-log.jsonl and post-prune --check-budget
    const applied = spawnSync(process.execPath, [BIN, "verify", "prune", "--repo", r.dir, "--keep-last", "1", "--keep-flips", "0", "--apply", "--json"], { cwd: ROOT, encoding: "utf8", env });
    expect(applied.status, applied.stdout + applied.stderr).toBe(0);
    const appBody = JSON.parse(applied.stdout);
    const row = appBody.repos[0];
    expect(row.storage_before.reports_files).toBe(5);
    expect(row.storage_after.reports_files).toBe(2);
    expect(row.storage_after.archives_files).toBe(4);
    expect(row.deleted).toEqual({ reports: 3, sidecars: 3, zips: 3, snapshots: 3, selfcheck_history: 1 });
    expect(row.storage_after.verify_bytes).toBeLessThan(row.storage_before.verify_bytes);

    const logEntry = pruneJournal(r.v).at(-1);
    expect(logEntry.storage_before).toEqual(row.storage_before);
    expect(logEntry.storage_after).toEqual(row.storage_after);

    const budget = spawnSync(process.execPath, [BIN, "verify", "prune", "--check-budget", "--repo", r.dir, "--max-reports", "2", "--json"], { cwd: ROOT, encoding: "utf8", env });
    // 2 reports is within --max-reports 2: the routine prune brought the member back under budget
    expect(budget.status, budget.stdout + budget.stderr).toBe(0);
    const budgetRow = JSON.parse(budget.stdout).repos[0];
    expect(budgetRow.reports_files).toBe(row.storage_after.reports_files);
    expect(budgetRow.archives_files).toBe(row.storage_after.archives_files);
    expect(budgetRow.prune_log_entries).toBe(1);

    // Human output keeps the before → after storage line; a second pass finds nothing outside the window, so the
    // counts are equal (the two reports left above are the first and the last of their spec, each kept by a rule).
    const human = spawnSync(process.execPath, [BIN, "verify", "prune", "--repo", r.dir, "--keep-last", "1", "--keep-flips", "0", "--apply"], { cwd: ROOT, encoding: "utf8", env });
    expect(human.status, human.stdout + human.stderr).toBe(0);
    expect(human.stdout).toMatch(/storage\s+before 2 reports .* → after 2 reports/);
    expect(human.stdout).toMatch(/reports\s+2 total · keep 2 · delete 0/);
    expect(human.stdout).toMatch(/reclaims\s+0 reports · 0 sidecars · 0 zips · 0 snapshots \(nothing is outside every keep rule\)/);
    expect(human.stdout).toMatch(/archives\s+delete 0 sidecars · 0 zips/);
  });
});
