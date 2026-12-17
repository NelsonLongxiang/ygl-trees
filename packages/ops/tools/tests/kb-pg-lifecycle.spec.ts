/**
 * #176 W1: offline PG parity and preflight tests for kb lifecycle commands
 * (`kb rm`/`remove`, `kb supersede`/`unsupersede`, `kb deprecate`/`undeprecate`)
 * and PG `kb list --all` / `kb show` retirement projections.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DB } from "../../../core/database/src/db";
import { pgTargetHash } from "../../../core/database/src/pg-workspace";
import { Store } from "../../../research/pipeline/src/reads";
import { AsyncResearchStore } from "../../../research/pipeline/src/async-store";
import {
  kbRemove,
  kbSupersede,
  kbUnsupersede,
  kbDeprecate,
  kbUndeprecate,
  PgWriteError,
} from "../../../research/pipeline/src/writes";
import { run as kbCmdsRun } from "../../../knowledge/skills/src/cmds";

const REPO = resolve(__dirname, "../../../..");
const BIN = join(REPO, "dist/bundle/bin.cjs");
const FAKE_PG_URL = "postgres://u:secret-pw@127.0.0.1:5432/ygl_fixture";

function makeFakePgDs(db: DB, url = FAKE_PG_URL) {
  const locks: string[] = [];
  const ftsQueries: string[] = [];
  const translate = (sql: string, params: unknown[] = []) => {
    const outParams: unknown[] = [];
    const converted = sql
      .replace(/\$(\d+)/g, (_m, n) => {
        outParams.push(params[Number(n) - 1]);
        return "?";
      })
      .replace(/\bFOR\s+(?:UPDATE|SHARE)\b/gi, "");
    return { sql: converted, params: outParams.length ? outParams : params };
  };
  const mgr: any = {
    connection: { options: { type: "postgres", url } },
    async query(sql: string, params: unknown[] = []) {
      if (/information_schema\.columns/i.test(sql)) {
        const tables = (params[0] as string[]) || [];
        const rows: Array<{ table_name: string; column_name: string }> = [];
        for (const t of tables) {
          const cols = db.all(`PRAGMA table_info(${t})`) as Array<{ name: string }>;
          for (const c of cols) rows.push({ table_name: t, column_name: c.name });
        }
        return rows;
      }
      if (/pg_advisory_xact_lock/i.test(sql)) {
        locks.push(String(params[0] ?? ""));
        return [{ pg_advisory_xact_lock: "" }];
      }
      if (/kb_fts/i.test(sql)) {
        ftsQueries.push(sql);
        throw new Error("PG must never touch SQLite-only kb_fts");
      }
      const { sql: s, params: p } = translate(sql, params);
      if (/^\s*SELECT\b/i.test(s)) return db.all(s, p);
      if (/RETURNING\s+id/i.test(s)) {
        const clean = s.replace(/\s+RETURNING\s+id\s*$/i, "");
        const before = (db.get("SELECT COUNT(*) AS c FROM relations") as any)?.c ?? 0;
        db.run(clean, p);
        const after = (db.get("SELECT COUNT(*) AS c FROM relations") as any)?.c ?? 0;
        return after > before ? [{ id: p[0] }] : [];
      }
      db.run(s, p);
      return [];
    },
    async insert(_entity: any, row: Record<string, any>) {
      db.run(
        "INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload,level) VALUES(?,?,?,?,?,?,?,?)",
        [row.id, row.ts, row.actor, row.kind, row.entity, row.entityId, row.payload, row.level]
      );
      return { identifiers: [{ id: row.id }] };
    },
  };
  const ds: any = {
    options: { type: "postgres", url },
    async transaction<T>(fn: (m: any) => Promise<T>): Promise<T> {
      db.run("BEGIN");
      try {
        const res = await fn(mgr);
        db.run("COMMIT");
        return res;
      } catch (e) {
        try { db.run("ROLLBACK"); } catch { /* ignore */ }
        throw e;
      }
    },
  };
  return { ds, locks, ftsQueries };
}

function makeFakePgAsyncStore(db: DB): AsyncResearchStore {
  const store = new AsyncResearchStore(FAKE_PG_URL);
  const norm = (sql: string) => sql.replace(/COLLATE "C"/g, "COLLATE BINARY");
  (store as any).adb = {
    dialect: "pg",
    async get(sql: string, params: unknown[] = []) { return db.get(norm(sql), params); },
    async all(sql: string, params: unknown[] = []) { return db.all(norm(sql), params); },
    async close() {},
  };
  return store;
}

describe("#176 W1: kb lifecycle writes & retired projections on PG (offline)", () => {
  let dir = "";
  let db!: DB;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of ["YGL_SESSION", "DSH_SESSION_ID", "YGL_DB_URL"]) {
      savedEnv[k] = process.env[k];
    }
    process.env.YGL_SESSION = "offline-pg-kb";
    delete process.env.DSH_SESSION_ID;
    dir = mkdtempSync(join(tmpdir(), "ygl-kb-pg-unit-"));
    db = new DB(join(dir, "fixture.sqlite"), { lock: false });
    db.run(
      "INSERT OR REPLACE INTO meta(key,value) VALUES('backend_binding',?)",
      [JSON.stringify({ mode: "pg", url_hash: pgTargetHash(FAKE_PG_URL) })]
    );
    const now = "2026-12-17T10:00:00.000Z";
    db.run("INSERT INTO projects(id,name,question,status,created,updated) VALUES('p1','proj-a','','active',?,?)", [now, now]);
    db.run("INSERT INTO projects(id,name,question,status,created,updated) VALUES('p2','proj-b','','active',?,?)", [now, now]);
    db.run("INSERT INTO artifacts(id,project_id,kind,title,format,content,version,created,updated,meta) VALUES('art1','p1','report','r1','md','body',1,?,?,'{}')", [now, now]);
    db.run("INSERT INTO artifacts(id,project_id,kind,title,format,content,version,created,updated,meta) VALUES('art2','p2','report','r2','md','body',1,?,?,'{}')", [now, now]);
    db.run(
      "INSERT INTO kb_notes(id,title,body,source_url,origin,tags,confidence,reuse,content_hash,scope,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      ["n1", "note-one", "body one", "", "artifact:art1", "t1", "B", 1, "h1", "dept:eng", now, now]
    );
    db.run(
      "INSERT INTO kb_notes(id,title,body,source_url,origin,tags,confidence,reuse,content_hash,scope,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      ["n2", "note-two", "body two", "", "artifact:art1", "t2", "A", 2, "h2", "dept:eng", now, now]
    );
    db.run(
      "INSERT INTO kb_notes(id,title,body,source_url,origin,tags,confidence,reuse,content_hash,scope,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      ["n3", "note-three", "body three", "", "", "t3", "B", 0, "h3", "dept:eng", now, now]
    );
    db.run(
      "INSERT INTO kb_notes(id,title,body,source_url,origin,tags,confidence,reuse,content_hash,scope,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      ["n_other_scope", "other-scope", "body", "", "", "", "B", 0, "h4", "dept:ops", now, now]
    );
    db.run(
      "INSERT INTO kb_notes(id,title,body,source_url,origin,tags,confidence,reuse,content_hash,scope,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      ["n_other_proj", "other-proj", "body", "", "artifact:art2", "", "B", 0, "h5", "dept:eng", now, now]
    );
    db.run("INSERT INTO kb_links(from_id,to_id,rel) VALUES('n1','n2','related')");
  });

  afterEach(() => {
    db?.close();
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("kbSupersede / kbUnsupersede enforce guards, take advisory lock, stay idempotent, and project into PG kb list/show", async () => {
    const { ds, locks } = makeFakePgDs(db);
    // Guards (rc=2 PgWriteError): self, cross-scope, cross-project
    await expect(kbSupersede(ds, "n1", "n1")).rejects.toMatchObject({ rc: 2, message: expect.stringContaining("cannot supersede itself") });
    await expect(kbSupersede(ds, "n1", "n_other_scope")).rejects.toMatchObject({ rc: 2, message: expect.stringContaining("crosses scopes") });
    await expect(kbSupersede(ds, "n1", "n_other_proj")).rejects.toMatchObject({ rc: 2, message: expect.stringContaining("crosses projects") });
    await expect(kbSupersede(ds, "missing", "n2")).rejects.toMatchObject({ rc: 1, message: expect.stringContaining("note not found") });

    // Happy supersede (lookup by title also works) + idempotent replay
    const first = await kbSupersede(ds, "note-one", "note-two", "updated guidance");
    expect(first).toMatchObject({ dup: false, row: { old: "n1", new: "n2", reason: "updated guidance" } });
    expect(locks).toContain("ygl:kb-retire");
    const dup = await kbSupersede(ds, "n1", "n2", "updated guidance");
    expect(dup.dup).toBe(true);
    expect((db.all("SELECT id FROM events WHERE kind='kb.supersede'") as any[])).toHaveLength(1);

    // Second replacement & cycle guards
    await expect(kbSupersede(ds, "n1", "n3")).rejects.toMatchObject({ rc: 2, message: expect.stringContaining("already has a superseded-by") });
    await expect(kbSupersede(ds, "n2", "n1")).rejects.toMatchObject({ rc: 2, message: expect.stringContaining("close a cycle") });

    // PG kb list hides retired by default; --all shows superseded_by; kb show surfaces superseded_by / supersedes
    const asyncStore = makeFakePgAsyncStore(db);
    const liveIds = (await asyncStore.kbList("dept:eng", false)).map((r) => r.id);
    expect(liveIds).not.toContain("n1");
    expect(liveIds).toContain("n2");
    const allRows = await asyncStore.kbList("dept:eng", true);
    expect(allRows.find((r) => r.id === "n1")).toMatchObject({ id: "n1", superseded_by: "n2" });

    const emitted: any[] = [];
    const env: any = {
      ctx: { json: true, color: false, emitJson: (obj: any) => emitted.push(obj), out: () => {}, err: () => {} },
      pgUrl: FAKE_PG_URL,
      asyncStore,
      orm: { getPgOrm: async () => ds },
    };
    expect(await kbCmdsRun(env, "show", ["n1"], { flags: {} })).toBe(0);
    expect(emitted.at(-1)).toMatchObject({ id: "n1", superseded_by: "n2" });
    expect(await kbCmdsRun(env, "show", ["n2"], { flags: {} })).toBe(0);
    expect(emitted.at(-1)).toMatchObject({ id: "n2", supersedes: ["n1"] });

    // Unsupersede + repeat failure (rc=1)
    const undone = await kbUnsupersede(ds, "n1");
    expect(undone).toMatchObject({ dup: false, row: { id: "n1", was: ["n2"] } });
    await expect(kbUnsupersede(ds, "n1")).rejects.toMatchObject({ rc: 1, message: expect.stringContaining("is not superseded") });
    expect((await asyncStore.kbList("dept:eng", false)).map((r) => r.id)).toContain("n1");
  });

  it("kbDeprecate / kbUndeprecate + kbRemove run cleanly on PG without touching kb_fts", async () => {
    const { ds, ftsQueries } = makeFakePgDs(db);
    const dep = await kbDeprecate(ds, "n3", "obsolete");
    expect(dep).toMatchObject({ dup: false, row: { id: "n3", reason: "obsolete" } });
    const depDup = await kbDeprecate(ds, "n3", "obsolete");
    expect(depDup.dup).toBe(true);
    expect((db.all("SELECT id FROM events WHERE kind='kb.deprecate'") as any[])).toHaveLength(1);

    const asyncStore = makeFakePgAsyncStore(db);
    const allRows = await asyncStore.kbList("dept:eng", true);
    expect(allRows.find((r) => r.id === "n3")).toMatchObject({ id: "n3", deprecated: true, deprecated_reason: "obsolete" });
    expect((await asyncStore.kbList("dept:eng", false)).map((r) => r.id)).not.toContain("n3");

    const undep = await kbUndeprecate(ds, "n3");
    expect(undep).toMatchObject({ dup: false, row: { id: "n3" } });
    await expect(kbUndeprecate(ds, "n3")).rejects.toMatchObject({ rc: 1, message: expect.stringContaining("is not deprecated") });

    // kbRemove deletes kb_links + kb_notes + writes kb.rm event, never touches kb_fts
    const rmRes = await kbRemove(ds, "note-one");
    expect(rmRes).toMatchObject({ dup: false, row: { id: "n1", title: "note-one" } });
    expect(ftsQueries).toEqual([]);
    expect(db.get("SELECT id FROM kb_notes WHERE id='n1'")).toBeNull();
    expect(db.all("SELECT * FROM kb_links WHERE from_id='n1' OR to_id='n1'")).toEqual([]);
    expect((db.all("SELECT id FROM events WHERE kind='kb.rm' AND entity_id='n1'") as any[])).toHaveLength(1);
    await expect(kbRemove(ds, "n1")).rejects.toMatchObject({ rc: 1, message: expect.stringContaining("note not found") });

    // Missing session fails closed on PG writes
    delete process.env.YGL_SESSION;
    await expect(kbRemove(ds, "n2")).rejects.toBeInstanceOf(PgWriteError);
    await expect(kbDeprecate(ds, "n2", "x")).rejects.toBeInstanceOf(PgWriteError);
  });

  it("emits duplicate:true in CLI JSON for repeated supersede/deprecate, matches SQLite vs PG conflict rc/error without mutating relations, and ties kb list --all by id", async () => {
    const { ds } = makeFakePgDs(db);
    const asyncStore = makeFakePgAsyncStore(db);
    const runCmd = async (action: string, rest: string[], flags: Record<string, any> = {}) => {
      const emitted: any[] = [];
      const errors: string[] = [];
      const env: any = {
        ctx: {
          json: true,
          color: false,
          emitJson: (obj: any) => emitted.push(obj),
          failJson: (msg: string) => errors.push(msg),
          out: () => {},
          err: () => {},
        },
        pgUrl: FAKE_PG_URL,
        asyncStore,
        orm: { getOrm: async () => ds, getPgOrm: async () => ds },
      };
      const rc = await kbCmdsRun(env, action, rest, { flags });
      return { rc, json: emitted.at(-1), error: errors.at(-1) };
    };

    // 1) Idempotent supersede/deprecate JSON receipts include duplicate:true on repeat only.
    const s1 = await runCmd("supersede", ["n1", "n2"], { reason: "v2" });
    expect(s1.rc).toBe(0);
    expect(s1.json).toMatchObject({ old: "n1", new: "n2", reason: "v2" });
    expect(s1.json.duplicate).toBeUndefined();
    const s2 = await runCmd("supersede", ["n1", "n2"], { reason: "v2" });
    expect(s2.rc).toBe(0);
    expect(s2.json).toMatchObject({ old: "n1", new: "n2", reason: "v2", duplicate: true });

    const d1 = await runCmd("deprecate", ["n3"], { reason: "obsolete" });
    expect(d1.rc).toBe(0);
    expect(d1.json).toMatchObject({ id: "n3", reason: "obsolete" });
    expect(d1.json.duplicate).toBeUndefined();
    const d2 = await runCmd("deprecate", ["n3"], { reason: "obsolete" });
    expect(d2.rc).toBe(0);
    expect(d2.json).toMatchObject({ id: "n3", reason: "obsolete", duplicate: true });

    // 2) Guard conflicts return identical rc=2 and error message and leave relations untouched.
    const relSnapshot = () => db.all("SELECT id,src_type,src_id,dst_type,dst_id,rel FROM relations ORDER BY id");
    const beforeRels = relSnapshot();
    const selfErr = await runCmd("supersede", ["n1", "n1"]);
    const scopeErr = await runCmd("supersede", ["n1", "n_other_scope"]);
    const projErr = await runCmd("supersede", ["n1", "n_other_proj"]);
    const secondErr = await runCmd("supersede", ["n1", "n3"]);
    const cycleErr = await runCmd("supersede", ["n2", "n1"]);
    expect(selfErr).toMatchObject({ rc: 2, error: expect.stringContaining("cannot supersede itself") });
    expect(scopeErr).toMatchObject({ rc: 2, error: expect.stringContaining("crosses scopes") });
    expect(projErr).toMatchObject({ rc: 2, error: expect.stringContaining("crosses projects") });
    expect(secondErr).toMatchObject({ rc: 2, error: expect.stringContaining("already has a superseded-by") });
    expect(cycleErr).toMatchObject({ rc: 2, error: expect.stringContaining("close a cycle") });
    expect(relSnapshot()).toEqual(beforeRels);

    // 3) Same reuse & same updated retired notes use identical id ASC tie-breaker on SQLite and PG.
    const sameTs = "2026-12-17T10:00:00.000Z";
    for (const [id, title] of [["k_c", "tie-c"], ["k_a", "tie-a"], ["k_b", "tie-b"]] as const) {
      db.run(
        "INSERT INTO kb_notes(id,title,body,source_url,origin,tags,confidence,reuse,content_hash,scope,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
        [id, title, "body", "", "", "", "B", 0, `h_${id}`, "dept:tie", sameTs, sameTs]
      );
    }
    await kbDeprecate(ds, "k_c", "r-c");
    await kbSupersede(ds, "k_b", "k_a", "r-b");
    const sqliteIds = new Store(db).kbList("dept:tie", true).map((r) => r.id);
    const pgIds = (await asyncStore.kbList("dept:tie", true)).map((r) => r.id);
    expect(sqliteIds).toEqual(["k_a", "k_b", "k_c"]);
    expect(pgIds).toEqual(sqliteIds);
  });
});

const HAS_BIN = spawnSync(process.execPath, [BIN, "--version"], { encoding: "utf8" }).status === 0;

describe.skipIf(!HAS_BIN)("#176 W1: kb lifecycle PG CLI preflight & boundary", () => {
  let home = "";
  const PG_DEAD = "postgres://u:supersecret@127.0.0.1:1/none";

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "ygl-kb-pg-cli-"));
  });
  afterEach(() => {
    if (home) rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const cli = (args: string[], extra: Record<string, string> = {}) => {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && !["YGL_DB_URL", "YGL_PG_URL", "YGL_SESSION", "DSH_SESSION_ID", "YGL_PROJECT"].includes(k)) env[k] = v;
    }
    const r = spawnSync(process.execPath, [BIN, ...args], {
      cwd: REPO,
      encoding: "utf8",
      timeout: 30_000,
      env: { ...env, YGL_HOME: home, YGL_DB_URL: PG_DEAD, YGL_NO_UPDATE_CHECK: "1", ...extra },
    });
    return { rc: r.status ?? -1, out: r.stdout || "", err: r.stderr || "", raw: (r.stdout || "") + (r.stderr || "") };
  };

  it("enforces session gate, I/O-free usage preflight, SQLite conflict, PG dispatch without secret leak, and keeps permanent SQLite-only commands refused", () => {
    // Missing session -> rc2 without creating SQLite file
    for (const cmd of [
      ["kb", "rm", "n1", "--json"],
      ["kb", "remove", "n1", "--json"],
      ["kb", "supersede", "n1", "n2", "--json"],
      ["kb", "unsupersede", "n1", "--json"],
      ["kb", "deprecate", "n1", "--reason", "old", "--json"],
      ["kb", "undeprecate", "n1", "--json"],
    ]) {
      const r = cli(cmd);
      expect(r.rc, cmd.join(" ") + "\n" + r.raw).toBe(2);
      expect(JSON.parse(r.out).error).toContain("YGL_SESSION or DSH_SESSION_ID");
      expect(existsSync(join(home, "ygl-trees.db"))).toBe(false);
    }

    // Usage errors with session -> rc2 before PG connect
    for (const badCmd of [
      ["kb", "rm", "--json"],
      ["kb", "supersede", "n1", "--json"],
      ["kb", "supersede", "n1", "n2", "--reason", "--json"],
      ["kb", "unsupersede", "--json"],
      ["kb", "deprecate", "n1", "--json"],
      ["kb", "deprecate", "n1", "--reason", "--json"],
      ["kb", "undeprecate", "--json"],
    ]) {
      const r = cli(badCmd, { YGL_SESSION: "preflight-sess" });
      expect(r.rc, badCmd.join(" ") + "\n" + r.raw).toBe(2);
      expect(existsSync(join(home, "ygl-trees.db"))).toBe(false);
    }

    // With session + valid args on unreachable PG -> enters PG path (rc=1, not SQLite refusal, no credential leak)
    const conn = cli(["kb", "supersede", "n1", "n2", "--json"], { YGL_SESSION: "preflight-sess" });
    expect(conn.rc, conn.raw).toBe(1);
    expect(JSON.parse(conn.out).error).not.toContain("needs the SQLite workspace face");
    expect(conn.raw).not.toContain("supersecret");
    expect(existsSync(join(home, "ygl-trees.db"))).toBe(false);

    // kb ingest now enters PG path (rc=1 masked on unreachable PG, zero secret leak); job tick stays refused (rc=2)
    const ing = cli(["kb", "ingest", "art1", "--json"], { YGL_SESSION: "preflight-sess" });
    expect(ing.rc, ing.raw).toBe(1);
    expect(JSON.parse(ing.out).error).not.toContain("needs the SQLite workspace face");
    expect(ing.raw).not.toContain("supersecret");
    const refused = cli(["job", "tick", "--json"], { YGL_SESSION: "preflight-sess" });
    expect(refused.rc, refused.raw).toBe(2);
    expect(JSON.parse(refused.out).error).toContain("needs the SQLite workspace face");

    // Conflicting local SQLite file -> rc=2
    writeFileSync(join(home, "ygl-trees.db"), "");
    const conflict = cli(["kb", "rm", "n1", "--json"], { YGL_SESSION: "preflight-sess" });
    expect(conflict.rc, conflict.raw).toBe(2);
    expect(JSON.parse(conflict.out).error).toContain("conflicting targets");
  });
});
