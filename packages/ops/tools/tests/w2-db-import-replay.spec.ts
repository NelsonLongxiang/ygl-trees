import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DB } from "../../../core/database/src/db";
import { replayDumpInto } from "../src/db-cmds";

const BIN = resolve(__dirname, "../../../../dist/bundle/bin.cjs");
let dir = "";
let dump = "";
const name = "quote ' and ; data";

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "w2-import-replay-"));
  const file = join(dir, "workspace.sqlite");
  const db = new DB(file);
  try {
    db.metaSet("backend_binding", "source identity");
    db.run("INSERT INTO projects(id,name,created,updated) VALUES(?,?,?,?)", ["p1", name, "2026-12-10", "2026-12-10"]);
  } finally { db.close(); }
  const dest = join(dir, "export.sql");
  const r = cli(["db", "export", dest, "--db", file]);
  expect(r.status, r.stdout + r.stderr).toBe(0);
  dump = readFileSync(dest, "utf8");
});
afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

function cli(args: string[], pg = "") {
  return spawnSync(process.execPath, [BIN, ...args, "--json"], {
    encoding: "utf8", timeout: 20000,
    env: { ...process.env, YGL_DB_URL: pg, YGL_HOME: dir, YGL_NO_UPDATE_CHECK: "1" },
  });
}

function withReplay(fn: (db: DB) => void) {
  const db = new DB(":memory:");
  try { fn(db); } finally { db.close(); }
}

describe("W2-S2 dump replay", () => {
  it("reads a CLI export, preserving quoted values and omitting source binding", () => {
    withReplay(db => {
      replayDumpInto(dump, db);
      expect(db.get("SELECT name FROM projects WHERE id='p1'")).toEqual({ name });
      expect(db.get("SELECT key FROM meta WHERE key='backend_binding'")).toBeNull();
    });
  });

  it("rejects a truncated dump and statements outside the export format", () => {
    withReplay(db => expect(() => replayDumpInto(dump.replace("PRAGMA foreign_keys=ON;", ""), db)).toThrow(/incomplete dump/));
    withReplay(db => expect(() => replayDumpInto(dump.replace("PRAGMA foreign_keys=OFF;", "PRAGMA foreign_keys=OFF; SELECT 1;"), db)).toThrow(/unsupported dump statement/));
  });

  it("reaches import input validation without a PG connection and refuses overwrite", () => {
    const pg = "postgresql://dummy@127.0.0.1:1/none";
    const missing = cli(["db", "import", join(dir, "missing.sql")], pg);
    expect(missing.status, missing.stdout + missing.stderr).toBe(2);
    expect(JSON.parse(missing.stdout).error).toContain("complete, readable ygl-trees SQL dump");
    const overwrite = cli(["db", "import", join(dir, "export.sql"), "--fresh"], pg);
    expect(overwrite.status, overwrite.stdout + overwrite.stderr).toBe(2);
    expect(JSON.parse(overwrite.stdout).error).toContain("empty target");
  });
});
