/**
 * #298: Regression pins for `prepareListIndex` transaction batching and PRAGMA ordering.
 *
 * Root cause of Windows parallel-run `list-ready` spikes (40-55ms idle, 2.7-4.7s under NTFS load):
 * `open()` ran `journal_mode=WAL` before `synchronous=NORMAL` and executed 8 unbatched DDL statements
 * outside a transaction, plus `prepareListIndex()` executed empty delete transactions and 2 unbatched
 * metadata writes (12+ separate SQLite commits per empty dashboard fixture).
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
// @ts-ignore — better-sqlite3 has no in-repo types
import Sqlite from "better-sqlite3";

const readdirHooks = vi.hoisted(() => ({
  afterReaddir: null as null | ((dir: string, entries: string[]) => void),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readdir: async (...args: Parameters<typeof actual.readdir>) => {
      const result = await actual.readdir(...args);
      readdirHooks.afterReaddir?.(String(args[0]), result as unknown as string[]);
      return result;
    },
  };
});

import { prepareListIndex, readListIndex, listIndexPath } from "../src/verify-list-index";

const ROOT = resolve(__dirname, "../../../..");
const dirs: string[] = [];

function scratchHome(): string {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const d = mkdtempSync(join(ROOT, "tmp/verify-list-tx-"));
  dirs.push(d);
  return d;
}

afterEach(() => {
  readdirHooks.afterReaddir = null;
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("#298 prepareListIndex transaction batching & PRAGMA ordering", () => {
  it("sets synchronous=NORMAL before WAL switch and completes empty prepare in a single batched transaction", async () => {
    const home = scratchHome();
    const pragmas: string[] = [];
    const execs: string[] = [];
    const origPragma = Sqlite.prototype.pragma;
    const origExec = Sqlite.prototype.exec;

    vi.spyOn(Sqlite.prototype, "pragma").mockImplementation(function (this: any, sql: string, ...rest: any[]) {
      pragmas.push(String(sql));
      return origPragma.call(this, sql, ...rest);
    });
    vi.spyOn(Sqlite.prototype, "exec").mockImplementation(function (this: any, sql: string) {
      execs.push(String(sql));
      return origExec.call(this, sql);
    });

    await prepareListIndex(home);

    const syncIdx = pragmas.findIndex((p) => /synchronous\s*=\s*NORMAL/i.test(p));
    const walIdx = pragmas.findIndex((p) => /journal_mode\s*=\s*WAL/i.test(p));
    expect(syncIdx).toBeGreaterThanOrEqual(0);
    expect(walIdx).toBeGreaterThan(syncIdx);

    // Schema DDL + metadata ready/format must commit in ONE single BEGIN IMMEDIATE...COMMIT block
    expect(execs).toHaveLength(1);
    expect(execs[0]).toMatch(/^BEGIN IMMEDIATE;[\s\S]+COMMIT;$/);
    expect(execs[0]).toContain("CREATE TABLE IF NOT EXISTS reports");
    expect(execs[0]).toContain("INSERT OR REPLACE INTO metadata VALUES('ready','1')");

    // Index is immediately readable by readListIndex
    const count = readListIndex(home, (db) => (db.prepare("SELECT COUNT(*) AS n FROM reports").get() as any).n);
    expect(count).toBe(0);
  });

  it("second clean prepareListIndex on an already-ready WAL index executes zero write transactions and skips WAL rewrite", async () => {
    const home = scratchHome();
    await prepareListIndex(home);

    const pragmas: string[] = [];
    const execs: string[] = [];
    const origPragma = Sqlite.prototype.pragma;
    const origExec = Sqlite.prototype.exec;
    vi.spyOn(Sqlite.prototype, "pragma").mockImplementation(function (this: any, sql: string, ...rest: any[]) {
      pragmas.push(String(sql));
      return origPragma.call(this, sql, ...rest);
    });
    vi.spyOn(Sqlite.prototype, "exec").mockImplementation(function (this: any, sql: string) {
      execs.push(String(sql));
      return origExec.call(this, sql);
    });

    await prepareListIndex(home);

    expect(pragmas.some((p) => /journal_mode\s*=\s*WAL/i.test(p))).toBe(false);
    expect(execs).toHaveLength(0);
  });

  it("still self-heals when a schema table (e.g. reports) is dropped externally and cleans stale rows", async () => {
    const home = scratchHome();
    const archDir = join(home, "verify", "archives");
    mkdirSync(archDir, { recursive: true });
    writeFileSync(
      join(archDir, "R1.json"),
      JSON.stringify({
        run_id: "R1",
        archives: [{ archive_id: "A1", filename: "a.zip", archive_sha256: "a", zip_sha256: "z", created: "2026-12-08T00:00:00Z", with: [] }],
      }),
    );
    await prepareListIndex(home);
    expect(readListIndex(home, (d) => (d.prepare("SELECT COUNT(*) AS n FROM archives").get() as any).n)).toBe(1);

    // Source archive file disappears AND reports table is dropped externally:
    // fast-path must NOT fire because existing schema objects remain, so stale archive row is reconciled away.
    rmSync(join(archDir, "R1.json"));
    const db = new Sqlite(listIndexPath(join(home, "verify")));
    try { db.exec("DROP TABLE reports"); } finally { db.close(); }

    await prepareListIndex(home);
    expect(readListIndex(home, (d) => (d.prepare("SELECT COUNT(*) AS n FROM reports").get() as any).n)).toBe(0);
    expect(readListIndex(home, (d) => (d.prepare("SELECT COUNT(*) AS n FROM archives").get() as any).n)).toBe(0);
  });

  it("reads .list-index-dirty BEFORE readdir so a concurrent write + dirty marker landing after readdir is never cleared without indexing the new report", async () => {
    const home = scratchHome();
    const root = join(home, "verify");
    const reportsDir = join(root, "reports");
    const dirtyFile = join(root, ".list-index-dirty");
    mkdirSync(reportsDir, { recursive: true });

    const makeReport = (id: string) =>
      JSON.stringify({
        run_id: id,
        spec_id: "spec-1",
        overall: "PASS",
        reason: "",
        summary: { pass: 1, fail: 0, needs_material: 0, error: 0 },
        started: "2026-12-08T00:00:00Z",
        finished: "2026-12-08T00:00:01Z",
      });

    writeFileSync(join(reportsDir, "A1.json"), makeReport("A1"));
    await prepareListIndex(home);

    let injected = false;
    readdirHooks.afterReaddir = (dir) => {
      if (!injected && dir === reportsDir) {
        injected = true;
        // Another process commits B1.json and writes .list-index-dirty AFTER readdir saw only A1.json.
        writeFileSync(join(reportsDir, "B1.json"), makeReport("B1"));
        writeFileSync(dirtyFile, "99999:1700000000000:0.12345");
      }
    };

    await prepareListIndex(home);
    readdirHooks.afterReaddir = null;

    expect(injected).toBe(true);
    // Dirty marker MUST remain because B1.json was not visible when readdir ran;
    // clearing it would silently drop B1 from readListIndex without error.
    expect(existsSync(dirtyFile)).toBe(true);
    expect(() => readListIndex(home, (d) => d.prepare("SELECT run_id FROM reports ORDER BY run_id").all())).toThrow(/needs reconciliation/);

    // Subsequent prepare reconciles both A1 and B1 and clears the dirty marker.
    await prepareListIndex(home);
    expect(existsSync(dirtyFile)).toBe(false);
    const ids = readListIndex(home, (d) => (d.prepare("SELECT run_id FROM reports ORDER BY run_id").all() as Array<{ run_id: string }>).map((r) => r.run_id));
    expect(ids).toEqual(["A1", "B1"]);
  });
});
