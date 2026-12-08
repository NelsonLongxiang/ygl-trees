/**
 * #298: Regression pins for `prepareListIndex` transaction batching and PRAGMA ordering.
 *
 * Root cause of Windows parallel-run `list-ready` spikes (40-55ms idle, 2.7-4.7s under NTFS load):
 * `open()` ran `journal_mode=WAL` before `synchronous=NORMAL` and executed 8 unbatched DDL statements
 * outside a transaction, plus `prepareListIndex()` executed empty delete transactions and 2 unbatched
 * metadata writes (12+ separate SQLite commits per empty dashboard fixture).
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
// @ts-ignore — better-sqlite3 has no in-repo types
import Sqlite from "better-sqlite3";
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

  it("still self-heals when a schema table (e.g. reports) is dropped externally", async () => {
    const home = scratchHome();
    await prepareListIndex(home);
    const db = new Sqlite(listIndexPath(join(home, "verify")));
    try { db.exec("DROP TABLE reports"); } finally { db.close(); }

    await prepareListIndex(home);
    const count = readListIndex(home, (d) => (d.prepare("SELECT COUNT(*) AS n FROM reports").get() as any).n);
    expect(count).toBe(0);
  });
});
