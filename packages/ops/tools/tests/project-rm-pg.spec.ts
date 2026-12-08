/**
 * #176 W1: `project rm` (soft delete) and `project restore` on PG.
 *
 * The PG leg is a dialect stand-in: a PG-typed data source backed by a second SQLite file, which rejects raw
 * `?` placeholders. It checks the commands' contract (same output, same state, same refusals as SQLite, nothing
 * leaked) and the lock the archive asks for; it does not check PG itself. The real-PG CLI case is in
 * `b8-pg-business.spec.ts` (G7).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DB } from "../../../core/database/src/db";
import { pgFailure, pgTargetHash } from "../../../core/database/src/pg-workspace";
import { createWorkspaceOrmFixture } from "../../../../tests/support/workspace-orm";
import { run as projectRun } from "../../../research/produce/src/project-cmds";
import { AsyncResearchStore } from "../../../research/pipeline/src/async-store";
import { Store } from "../../../research/pipeline/src/reads";

const PG_URL = "postgres://user:topsecret@127.0.0.1:5432/ygl_project_rm";
const SESSION = "w1-project-rm";
const NOW = "2026-12-01T00:00:00Z";

function makePgStandIn(db: DB, seen: string[], failOn: () => RegExp | null) {
  const query = async (sql: string, params: unknown[] = []): Promise<any[]> => {
    seen.push(sql);
    if (failOn()?.test(sql)) throw new Error(`${PG_URL} connection dropped`);
    if (sql.includes("?")) throw new Error(`PG SQL must not contain raw '?' placeholders: ${sql}`);
    const order: unknown[] = [];
    const text = sql.replace(/\$(\d+)/g, (_m, n) => { order.push(params[Number(n) - 1]); return "?"; })
      .replace(/\s+FOR (UPDATE|SHARE)\b/g, "");
    if (/^\s*SELECT\b/i.test(text)) return db.all(text, order as any[]);
    db.db.prepare(text).run(order);
    return [];
  };
  const mgr: any = {
    connection: { options: { type: "postgres", url: PG_URL } },
    query,
    async insert(_entity: unknown, row: Record<string, unknown>) {
      if (failOn()?.test("INSERT INTO events")) throw new Error(`${PG_URL} connection dropped`);
      const keys = Object.keys(row);
      const columns = keys.map((k) => k.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase()));
      db.db.prepare(`INSERT INTO events(${columns.join(",")}) VALUES(${keys.map(() => "?").join(",")})`).run(keys.map((k) => row[k]));
    },
  };
  return {
    options: { type: "postgres", url: PG_URL },
    query,
    async transaction(fn: (m: any) => Promise<any>) {
      db.db.exec("BEGIN");
      try { const r = await fn(mgr); db.db.exec("COMMIT"); return r; }
      catch (e) { db.db.exec("ROLLBACK"); throw e; }
    },
  };
}

function seed(db: DB) {
  for (const [id, name] of [["p1", "alpha"], ["p2", "beta"], ["p3", "empty"]]) {
    db.run("INSERT INTO projects(id,name,question,status,created,updated) VALUES(?,?,?,?,?,?)", [id, name, "q", "active", NOW, NOW]);
  }
  db.run("INSERT INTO trees(id,project_id,name,note,created) VALUES(?,?,?,?,?)", ["t1", "p1", "main", "", NOW]);
  db.run("INSERT INTO claims(id,project_id,text,status,content_hash,created,updated) VALUES(?,?,?,?,?,?,?)", ["c1", "p1", "one", "unverified", "h1", NOW, NOW]);
  db.run("INSERT INTO claims(id,project_id,text,status,content_hash,created,updated) VALUES(?,?,?,?,?,?,?)", ["c2", "p1", "two", "unverified", "h2", NOW, NOW]);
  for (const [k, v] of [[`current_project@${SESSION}`, "alpha"], ["current_project", "alpha"], ["current_project@other", "alpha"]]) {
    db.run("INSERT INTO meta(key,value) VALUES(?,?)", [k, v]);
  }
}

describe("#176 W1: project rm / restore, SQLite vs PG", () => {
  const ormFixture = createWorkspaceOrmFixture();
  let dir = "", sqliteDb: DB, pgBacking: DB, failOn: RegExp | null = null, seen: string[] = [];
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of ["YGL_SESSION", "DSH_SESSION_ID", "YGL_PROJECT"]) { saved[k] = process.env[k]; delete process.env[k]; }
    process.env.YGL_SESSION = SESSION;
    dir = mkdtempSync(join(tmpdir(), "ygl-project-rm-"));
    sqliteDb = new DB(join(dir, "sqlite.db"), { lock: false });
    pgBacking = new DB(join(dir, "pg-backing.db"), { lock: false });
    seed(sqliteDb);
    seed(pgBacking);
    pgBacking.run("INSERT INTO meta(key,value) VALUES('backend_binding',?)", [JSON.stringify({ mode: "pg", url_hash: pgTargetHash(PG_URL) })]);
    failOn = null;
    seen = [];
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await ormFixture.closeOrm();
    sqliteDb.close();
    pgBacking.close();
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  async function cmd(backend: "sqlite" | "pg", action: "rm" | "restore", rest: string[], flags: Record<string, unknown> = {}, json = true) {
    let emitted: any = null, errText = "";
    const lines: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { lines.push(a.join(" ")); });
    const ctx: any = { json, color: false, quiet: false, emitJson: (p: unknown) => { emitted = p; }, failJson: (m: string) => { errText = m; } };
    const args = { _: ["project", action, ...rest], flags };
    const pg = makePgStandIn(pgBacking, seen, () => failOn);
    const env: any = backend === "sqlite"
      ? { ctx, db: sqliteDb, store: new Store(sqliteDb), asyncStore: new AsyncResearchStore(sqliteDb), orm: ormFixture, args, home: dir, dbFile: join(dir, "sqlite.db"), group: "project" }
      : {
          ctx, db: null, store: null, pgUrl: PG_URL, args, home: dir, dbFile: join(dir, "unused.db"), group: "project",
          orm: { getOrm: async () => { throw new Error("PG path must never open SQLite"); }, getPgOrm: async () => pg },
          asyncStore: {},
        };
    try {
      const rc = await projectRun(env, action, rest, args);
      return { rc, emitted, errText, text: lines.join("\n") };
    } finally {
      log.mockRestore();
    }
  }

  const status = (db: DB) => db.all("SELECT name,status FROM projects ORDER BY name");
  const selections = (db: DB) => db.all("SELECT key,value FROM meta WHERE key LIKE 'current_project%' ORDER BY key");
  const events = (db: DB) => db.all("SELECT kind,entity,entity_id,payload,level FROM events ORDER BY kind,entity_id");
  const assets = (db: DB) => db.all("SELECT id FROM claims ORDER BY id");
  // `updated` is the row as read before the write on both backends; the seed pins it.
  const state = (db: DB) => ({ projects: status(db), selections: selections(db), events: events(db), claims: assets(db) });

  it("rm archives with SQLite's JSON, counts what remains, clears only this session's and the global selection", async () => {
    const sq = await cmd("sqlite", "rm", ["alpha"]);
    const pg = await cmd("pg", "rm", ["alpha"]);
    expect(sq.rc, sq.errText).toBe(0);
    expect(pg.rc, pg.errText).toBe(0);
    expect(pg.emitted).toEqual(sq.emitted);
    expect(pg.emitted).toMatchObject({ name: "alpha", status: "archived", archived: true, soft: true, remaining: { claims: 2, trees: 1, sources: 0 } });
    expect(state(pgBacking)).toEqual(state(sqliteDb));
    expect(selections(pgBacking)).toEqual([
      { key: "current_project", value: "" },
      { key: "current_project@other", value: "alpha" },
      { key: `current_project@${SESSION}`, value: "" },
    ]);
    expect(events(pgBacking)).toEqual([{ kind: "project.archive", entity: "project", entity_id: "p1", payload: "alpha", level: "info" }]);
    // Writers take the project row FOR SHARE; the archive has to conflict with them.
    expect(seen.some((s) => /FROM projects WHERE name=\$1 FOR UPDATE/.test(s))).toBe(true);
  });

  it("rm leaves another project's selection alone and takes the name from -p", async () => {
    const sq = await cmd("sqlite", "rm", [], { p: "beta" });
    const pg = await cmd("pg", "rm", [], { p: "beta" });
    expect(pg.rc, pg.errText).toBe(0);
    expect(pg.emitted).toEqual(sq.emitted);
    expect(state(pgBacking)).toEqual(state(sqliteDb));
    expect(selections(pgBacking).every((r: any) => r.value === "alpha")).toBe(true);
  });

  it("prints the same text as SQLite for rm (with and without remaining assets) and restore", async () => {
    for (const [action, name] of [["rm", "alpha"], ["rm", "empty"], ["restore", "alpha"]] as const) {
      const sq = await cmd("sqlite", action, [name], {}, false);
      const pg = await cmd("pg", action, [name], {}, false);
      expect(pg.rc, pg.text).toBe(0);
      expect(pg.text).toBe(sq.text);
      expect(pg.text).toContain(name);
    }
  });

  it("restore returns the project to active with SQLite's JSON and audit row, without reselecting it", async () => {
    for (const b of ["sqlite", "pg"] as const) expect((await cmd(b, "rm", ["alpha"])).rc).toBe(0);
    // The two legs stamped `updated` at their own clocks during rm; level them before comparing.
    for (const db of [sqliteDb, pgBacking]) db.run("UPDATE projects SET updated=?", [NOW]);
    const sq = await cmd("sqlite", "restore", ["alpha"]);
    const pg = await cmd("pg", "restore", ["alpha"]);
    expect(pg.rc, pg.errText).toBe(0);
    expect(pg.emitted).toEqual(sq.emitted);
    expect(pg.emitted).toMatchObject({ name: "alpha", status: "active", restored: true });
    expect(state(pgBacking)).toEqual(state(sqliteDb));
    expect(events(pgBacking).map((e: any) => e.kind)).toEqual(["project.archive", "project.restore"]);
  });

  it("unknown name and missing name answer as SQLite does and write nothing", async () => {
    const before = state(pgBacking);
    for (const action of ["rm", "restore"] as const) {
      for (const rest of [["nope"], []]) {
        const sq = await cmd("sqlite", action, rest);
        const pg = await cmd("pg", action, rest);
        expect([pg.rc, pg.errText]).toEqual([sq.rc, sq.errText]);
        expect(sq.rc).toBe(rest.length ? 1 : 2);
      }
    }
    expect(state(pgBacking)).toEqual(before);
  });

  it("rm --force stays refused with a reason, even for an empty project", async () => {
    const before = state(pgBacking);
    const pg = await cmd("pg", "rm", ["empty"], { force: true });
    expect(pg.rc).toBe(2);
    expect(pg.errText).toContain("hard delete");
    expect(state(pgBacking)).toEqual(before);
    expect(seen).toEqual([]);
  });

  it("a failure after the status update rolls the whole archive back and leaks nothing", async () => {
    const before = state(pgBacking);
    for (const pattern of [/UPDATE meta/, /INSERT INTO events/]) {
      failOn = pattern;
      const pg = await cmd("pg", "rm", ["alpha"]);
      expect(pg.rc, String(pattern)).toBe(1);
      expect(pg.errText).toBe(pgFailure());
      expect(pg.errText).not.toContain("topsecret");
      expect(state(pgBacking)).toEqual(before);
    }
  });

  it("refuses a database bound to another target and a call without a session id", async () => {
    pgBacking.run("UPDATE meta SET value=? WHERE key='backend_binding'", [JSON.stringify({ mode: "pg", url_hash: "someone-else" })]);
    const before = state(pgBacking);
    for (const action of ["rm", "restore"] as const) expect((await cmd("pg", action, ["alpha"])).rc).toBe(1);
    expect(state(pgBacking)).toEqual(before);
    pgBacking.run("UPDATE meta SET value=? WHERE key='backend_binding'", [JSON.stringify({ mode: "pg", url_hash: pgTargetHash(PG_URL) })]);
    delete process.env.YGL_SESSION;
    const pg = await cmd("pg", "rm", ["alpha"]);
    expect(pg.rc).toBe(1);
    expect(pg.errText).toContain("YGL_SESSION");
    expect(state(pgBacking)).toEqual(before);
  });
});

const REPO = resolve(__dirname, "../../../..");
const BIN = join(REPO, "dist/bundle/bin.cjs");
const HAS_BIN = spawnSync(process.execPath, [BIN, "--version"], { encoding: "utf8" }).status === 0;

describe.skipIf(!HAS_BIN)("#176 W1: project rm / restore pass the PG gate in the built CLI", () => {
  let home = "";
  // Port 9 is the discard port: anything that gets past the preflight fails to connect, and says so.
  const url = "postgres://user:topsecret@127.0.0.1:9/ygl_project_rm";
  const run = (args: string[]) => spawnSync(process.execPath, [BIN, ...args, "--json"], {
    encoding: "utf8", timeout: 120_000, env: { ...process.env, YGL_HOME: home, YGL_DB_URL: url, YGL_SESSION: SESSION },
  });
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), "ygl-project-rm-gate-")); });
  afterEach(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  it("answers usage and --force before connecting", () => {
    for (const [args, wanted] of [
      [["project", "rm"], "usage: project rm <name>"],
      [["project", "restore"], "usage: project restore <name>"],
      [["project", "rm", "alpha", "--force"], "hard delete"],
    ] as const) {
      const r = run([...args]);
      expect(r.status, r.stdout + r.stderr).toBe(2);
      expect(r.stdout).toContain(wanted);
      expect(r.stdout + r.stderr).not.toContain("topsecret");
    }
  });

  it("lets a well-formed rm and restore through to the database, with a masked connection error", () => {
    for (const action of ["rm", "restore"]) {
      const r = run(["project", action, "alpha"]);
      expect(r.status, r.stdout + r.stderr).toBe(1);
      expect(r.stdout).not.toContain("needs the SQLite workspace face");
      expect(r.stdout + r.stderr).not.toContain("topsecret");
    }
  });
});
