import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { Client } from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SQLITE_ARCHIVE_KEY } from "../../../core/database/src/db";

const root = resolve(__dirname, "../../../..");
const bin = join(root, "dist/bundle/bin.cjs");
const adminUrl = process.env.B8_TEST_PG_ADMIN_URL;
const NativeDatabase = require("better-sqlite3");
let home: string;
let file: string;

function cli(args: string[], migrationUrl = "", pgHome?: string) {
  const env = {
    ...process.env,
    YGL_HOME: pgHome ?? home,
    YGL_SESSION: "w2s5",
    YGL_DB_URL: pgHome ? migrationUrl : "",
    YGL_PG_URL: pgHome ? "" : migrationUrl,
    YGL_NO_UPDATE_CHECK: "1",
  };
  const result = spawnSync(process.execPath, [bin, ...args, "--json"], { cwd: root, env, encoding: "utf8", timeout: 90_000 });
  if (result.error) throw result.error;
  return { rc: result.status, data: JSON.parse(result.stdout), output: result.stdout + result.stderr };
}

function archiveState(connection: any) {
  return {
    marker: connection.prepare("SELECT value FROM meta WHERE key=?").pluck().get(SQLITE_ARCHIVE_KEY),
    guards: connection.prepare("SELECT count(*) FROM sqlite_schema WHERE type='trigger' AND name GLOB 'ygl_pg_archive_*'").pluck().get(),
  };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "w2-pg-archive-"));
  file = join(home, "ygl-trees.db");
  expect(cli(["db", "init"]).rc).toBe(0);
  expect(cli(["project", "new", "source-project"]).rc).toBe(0);
});
afterEach(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

it("keeps a failed migration writable and reports only the configured target length", () => {
  const target = "postgresql://fixture-user:fixture-password@127.0.0.1:1/fixture-db";
  const failed = cli(["db", "migrate", "pg"], target);
  expect(failed.rc).toBe(1);
  expect(failed.data.error).toContain(`PG target set, ${target.length} chars`);
  for (const fragment of ["fixture-user", "fixture-password", "127.0.0.1", "fixture-db"]) {
    expect(failed.output).not.toContain(fragment);
  }
  const connection = new NativeDatabase(file, { readonly: true });
  try {
    expect(archiveState(connection)).toEqual({ marker: undefined, guards: 0 });
  } finally { connection.close(); }
  expect(cli(["project", "new", "after-failure"]).rc).toBe(0);
});

describe.skipIf(!adminUrl)("real PG migration and source archive", () => {
  let admin: Client;
  let dbName: string;
  let targetUrl: string;
  beforeEach(async () => {
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    const name = "w2s5_" + randomBytes(6).toString("hex");
    await admin.query("CREATE DATABASE " + name);
    dbName = name;
    const target = new URL(adminUrl!);
    target.pathname = "/" + name;
    targetUrl = target.toString();
  });
  afterEach(async () => {
    try { if (dbName) await admin.query("DROP DATABASE " + dbName); }
    finally { await admin?.end(); }
  });

  it("publishes a durable marker and blocks writes through prior and new handles", async () => {
    const prior = new NativeDatabase(file);
    const pg = new Client({ connectionString: targetUrl });
    try {
      await pg.connect();
      const migrated = cli(["db", "migrate", "pg"], targetUrl);
      expect(migrated.rc).toBe(0);
      expect(migrated.data.source_archived).toBe(true);
      expect(migrated.output).not.toContain(dbName);
      expect(archiveState(prior)).toEqual({ marker: expect.any(String), guards: expect.any(Number) });
      expect(archiveState(prior).guards).toBeGreaterThan(0);
      expect(() => prior.prepare("UPDATE projects SET name='stale-write'").run()).toThrow(/read-only archive/);
      expect(prior.prepare("SELECT name FROM projects").pluck().all()).toEqual(["source-project"]);
      expect((await pg.query("SELECT name FROM projects")).rows).toEqual([{ name: "source-project" }]);
      expect((await pg.query("SELECT value FROM meta WHERE key=$1", [SQLITE_ARCHIVE_KEY])).rows).toEqual([]);
    } finally {
      prior.close();
      await pg.end();
    }
    for (const command of [["project", "new", "blocked"], ["db", "reset"], ["db", "migrate", "pg"]]) {
      const refused = cli(command, targetUrl);
      expect(refused.rc).toBe(1);
      expect(refused.data.error).toContain("read-only archive");
    }
    const moved = join(home, "copied.sqlite");
    copyFileSync(file, moved);
    expect(cli(["--db", moved, "project", "new", "blocked"]).data.error).toContain("read-only archive");
    const readonly = new NativeDatabase(moved, { readonly: true });
    try { expect(readonly.prepare("SELECT name FROM projects").pluck().all()).toEqual(["source-project"]); }
    finally { readonly.close(); }
    // Moving the file cannot clear the archive. Reopen this copy explicitly.
    const reopenedHome = mkdtempSync(join(home, "reopened-home-"));
    const adopted = join(reopenedHome, "ygl-trees.db");
    copyFileSync(file, adopted);
    const reopened = ((): { rc: number; data: any; output: string } => {
      const env = { ...process.env, YGL_HOME: reopenedHome, YGL_SESSION: "w2s5", YGL_DB_URL: "", YGL_NO_UPDATE_CHECK: "1" };
      const r = spawnSync(process.execPath, [bin, "db", "unarchive", "--json"], { cwd: root, env, encoding: "utf8", timeout: 90_000 });
      return { rc: r.status, data: JSON.parse(r.stdout), output: r.stdout + r.stderr };
    })();
    expect(reopened.rc, reopened.output).toBe(0);
    expect(reopened.data.archive_removed).toBe(true);
    const writeEnv = { ...process.env, YGL_HOME: reopenedHome, YGL_SESSION: "w2s5", YGL_DB_URL: "", YGL_NO_UPDATE_CHECK: "1" };
    const writable = spawnSync(process.execPath, [bin, "project", "new", "reopened-project", "--json"], { cwd: root, env: writeEnv, encoding: "utf8", timeout: 90_000 });
    expect(writable.status, writable.stdout + writable.stderr).toBe(0);
    const reopenedAgain = spawnSync(process.execPath, [bin, "db", "unarchive", "--json"], { cwd: root, env: writeEnv, encoding: "utf8", timeout: 90_000 });
    expect(JSON.parse(reopenedAgain.stdout).archive_removed).toBe(false);
    const untouched = new NativeDatabase(moved, { readonly: true });
    try { expect(archiveState(untouched).marker).toEqual(expect.any(String)); }
    finally { untouched.close(); }
  });

  it("round-trips integer sequences, boolean flags and offset timestamps through a PG snapshot", async () => {
    const timestamp = "2026-12-13T23:59:59.987654+05:30";
    const events = [
      { id: "hi", seq: "9223372036854775807", ts: timestamp },
      { id: "lo", seq: "-9223372036854775808", ts: timestamp },
      { id: "nil", seq: null, ts: timestamp },
      { id: "odd", seq: "9007199254740993", ts: timestamp },
    ];
    const jobs = [
      { id: "disabled", enabled: 0, created: timestamp },
      { id: "enabled", enabled: 1, created: timestamp },
    ];
    const sqliteEvents = events.map(row => ({ ...row, seq_type: row.seq === null ? "null" : "integer", ts_type: "text" }));
    const typedJobs = jobs.map(row => ({ ...row, flag_type: "integer", created_type: "text" }));
    const expectSqliteRows = (db: any) => {
      expect(db.prepare(`SELECT id, CAST(seq AS TEXT) AS seq, ts, typeof(seq) AS seq_type, typeof(ts) AS ts_type
        FROM events WHERE kind='int64-fixture' ORDER BY id`).all()).toEqual(sqliteEvents);
      expect(db.prepare(`SELECT id, enabled, created, typeof(enabled) AS flag_type, typeof(created) AS created_type
        FROM jobs ORDER BY id`).all()).toEqual(typedJobs);
    };
    const before = new NativeDatabase(file);
    try {
      const insertEvent = before.prepare("INSERT INTO events(id, ts, kind, seq) VALUES (?, ?, 'int64-fixture', CAST(? AS INTEGER))");
      for (const { id, seq, ts } of events) insertEvent.run(id, ts, seq);
      // SQLite assigns a sequence on insert when it is missing, so seed the legacy NULL explicitly.
      before.prepare("UPDATE events SET seq=NULL WHERE id='nil'").run();
      const insertJob = before.prepare("INSERT INTO jobs(id, title, command, enabled, created) VALUES (?, 'fixture', 'fixture', ?, ?)");
      for (const { id, enabled, created } of jobs) insertJob.run(id, enabled, created);
      expectSqliteRows(before);
    } finally { before.close(); }

    const migration = cli(["db", "migrate", "pg"], targetUrl);
    expect(migration.rc, migration.output).toBe(0);
    expect(migration.data.source_archived).toBe(true);
    const source = new NativeDatabase(file, { readonly: true });
    try {
      expectSqliteRows(source);
      expect(archiveState(source).marker).toEqual(expect.any(String));
    } finally { source.close(); }

    const pg = new Client({ connectionString: targetUrl });
    try {
      await pg.connect();
      const pgEvents = await pg.query(`SELECT id, seq::text AS seq, ts, pg_typeof(seq)::text AS seq_type, pg_typeof(ts)::text AS ts_type
        FROM events WHERE kind='int64-fixture' ORDER BY id`);
      expect(pgEvents.rows).toEqual(events.map(row => ({ ...row, seq_type: "bigint", ts_type: "text" })));
      const pgJobs = await pg.query(`SELECT id, enabled, created, pg_typeof(enabled)::text AS flag_type, pg_typeof(created)::text AS created_type
        FROM jobs ORDER BY id`);
      expect(pgJobs.rows).toEqual(typedJobs);
    } finally { await pg.end(); }

    const pgHome = mkdtempSync(join(home, "pg-home-"));
    const snapshotFile = join(pgHome, "round-trip.sqlite");
    const snapshot = cli(["db", "snapshot", "--out", snapshotFile], targetUrl, pgHome);
    expect(snapshot.rc, snapshot.output).toBe(0);
    expect(snapshot.data.source.kind).toBe("pg-workspace");
    const restored = new NativeDatabase(snapshotFile, { readonly: true });
    try { expectSqliteRows(restored); }
    finally { restored.close(); }
  });

  it("preserves historical run generations in the refreshable PG mirror", async () => {
    const generation = "9223372036854775807";
    const source = new NativeDatabase(file);
    try {
      source.exec(`
        INSERT INTO verifier_instances(id,identity_sha256,pack,pack_version,binding,owner,created,updated)
        VALUES ('instance','fixture-hash','fixture','1','{}','fixture','2026-01-01','2026-01-01');
      `);
      source.prepare(`
        INSERT INTO verifier_runs(id,instance_id,verdict,judged_at,created,lease_generation)
        VALUES ('run','instance','PASS','2026-01-01','2026-01-01',CAST(? AS INTEGER));
      `).run(generation);
      expect(source.prepare("SELECT CAST(lease_generation AS TEXT) FROM verifier_runs WHERE id='run'").pluck().get()).toBe(generation);
    } finally { source.close(); }
    const result = cli(["db", "sync", "pg", "--tables", "verifier_instances,verifier_runs,schema_migrations"], targetUrl);
    expect(result.rc, result.output).toBe(0);
    const pg = new Client({ connectionString: targetUrl });
    try {
      await pg.connect();
      expect((await pg.query("SELECT lease_generation::text AS generation FROM verifier_runs WHERE id='run'")).rows).toEqual([{ generation }]);
    } finally { await pg.end(); }
  });

  it("rolls back archive staging on a nonempty PG target", async () => {
    const pg = new Client({ connectionString: targetUrl });
    try {
      await pg.connect();
      await pg.query("CREATE TABLE projects (name text); INSERT INTO projects VALUES ('keep')");
      const result = cli(["db", "migrate", "pg"], targetUrl);
      expect(result.rc).toBe(1);
      expect(result.data.error).toContain("target already contains data");
      expect((await pg.query("SELECT name FROM projects")).rows).toEqual([{ name: "keep" }]);
      const connection = new NativeDatabase(file, { readonly: true });
      try { expect(archiveState(connection)).toEqual({ marker: undefined, guards: 0 }); }
      finally { connection.close(); }
      expect(cli(["project", "new", "still-writable"]).rc).toBe(0);
    } finally { await pg.end(); }
  });
});
