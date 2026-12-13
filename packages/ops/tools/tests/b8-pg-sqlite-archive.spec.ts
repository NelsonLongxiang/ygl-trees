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

function cli(args: string[], migrationUrl = "") {
  const env = { ...process.env, YGL_HOME: home, YGL_SESSION: "w2s5", YGL_DB_URL: "", YGL_PG_URL: migrationUrl, YGL_NO_UPDATE_CHECK: "1" };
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
