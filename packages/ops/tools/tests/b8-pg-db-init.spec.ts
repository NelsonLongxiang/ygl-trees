import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Client } from "pg";
import { SCHEMA_VERSION } from "../../../core/database/src/db";

const root = resolve(__dirname, "../../../..");
const bin = join(root, "dist/bundle/bin.cjs");
const adminUrl = process.env.B8_TEST_PG_ADMIN_URL || "";

// Each test owns an empty PG database and a local home. Never point the fixture at a live workspace.
describe.skipIf(!adminUrl)("W2-S3 PostgreSQL db init", () => {
  let scratch: string, home: string, database: string, target: string;
  let admin: Client | undefined, client: Client | undefined;

  function cli(args: string[], preload?: string, workspace = home) {
    const env = { ...process.env, YGL_HOME: workspace, YGL_DB_URL: target, YGL_SESSION: "b8-pg-init", YGL_NO_UPDATE_CHECK: "1" };
    for (const key of ["YGL_PG_URL", "YGL_PROJECT", "DSH_SESSION_ID", "NODE_OPTIONS"]) delete env[key];
    const nodeArgs = preload ? ["--require", preload] : [];
    const result = spawnSync(process.execPath, [...nodeArgs, bin, ...args, "--json"], { cwd: root, env, encoding: "utf8", timeout: 30_000 });
    if (result.error) throw result.error;
    expect(result.stdout, result.stderr).not.toBe("");
    return { rc: result.status, result: JSON.parse(result.stdout) };
  }

  beforeEach(async () => {
    mkdirSync(join(root, "tmp"), { recursive: true });
    scratch = mkdtempSync(join(root, "tmp", "w2-s3-init-"));
    home = join(scratch, "home");
    database = "w2_s3_" + randomUUID().replaceAll("-", "");
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query("CREATE DATABASE " + database);
    const url = new URL(adminUrl);
    url.pathname = "/" + database;
    target = url.toString();
    client = new Client({ connectionString: target });
    await client.connect();
  });

  afterEach(async () => {
    try {
      await client?.end();
      if (database) await admin?.query("DROP DATABASE IF EXISTS " + database);
    } finally {
      await admin?.end();
      if (scratch) rmSync(scratch, { recursive: true, force: true });
      admin = client = undefined;
      scratch = home = database = target = "";
    }
  });

  it("creates the business schema, binds both sides and can open the workspace immediately", async () => {
    const first = cli(["db", "init"]);
    expect(first.rc, JSON.stringify(first.result)).toBe(0);
    expect(first.result).toMatchObject({ dialect: "pg", created: true, local_created: true, schema_version: SCHEMA_VERSION });
    const binding = JSON.parse(readFileSync(join(home, "pg-binding.json"), "utf8"));
    const result = await client!.query("SELECT key,value FROM meta ORDER BY key");
    const meta = Object.fromEntries(result.rows.map(r => [r.key, r.value]));
    expect(JSON.parse(meta.backend_binding)).toEqual(binding);
    expect(binding).toMatchObject({ mode: "pg", url_hash: first.result.url_hash });
    expect(JSON.stringify(binding)).not.toContain(target);
    expect(meta["verifier.registry_id"]).toMatch(/^reg_/);
    expect(meta["verifier.registry_incarnation"]).toMatch(/^rinc_/);
    expect(existsSync(join(home, "ygl-trees.db"))).toBe(false);
    expect(cli(["project", "new", "s3-project"]).rc).toBe(0);
    expect((await client!.query("SELECT name FROM projects")).rows).toEqual([{ name: "s3-project" }]);
    expect(cli(["db", "init"]).result).toMatchObject({ created: false, local_created: false });
    expect((await client!.query("SELECT name FROM projects")).rows).toEqual([{ name: "s3-project" }]);
    expect((await client!.query("SELECT count(*)::int AS n FROM events WHERE kind='db.init'")).rows).toEqual([{ n: 1 }]);
    unlinkSync(join(home, "pg-binding.json"));
    expect(cli(["db", "init"]).result).toMatchObject({ created: false, local_created: true });
  });

  it("reads both real backends through the strict matrix stats probes", async () => {
    expect(cli(["db", "init"]).rc).toBe(0);
    expect(cli(["project", "new", "matrix-pg-project"]).rc).toBe(0);
    const readPgState = async () => (await client!.query(
      "SELECT (SELECT count(*)::int FROM events) AS events, (SELECT count(*)::int FROM projects) AS projects, (SELECT jsonb_object_agg(key,value) FROM meta) AS meta",
    )).rows[0];
    const before = await readPgState();
    const preload = join(scratch, "matrix-probes.cjs");
    // Run the real CLI for database steps. The suite does not recursively run unit, demo or self-check.
    writeFileSync(preload, `
const cp = require("node:child_process");
const run = cp.spawnSync;
cp.spawnSync = function (cmd, argv, options) {
  if (argv[0] === "dist/bundle/bin.cjs" && argv[1] === "db") {
    return run(process.execPath, argv, options);
  }
  return { status: 0, stdout: "", stderr: "" };
};
require("node:module").syncBuiltinESMExports();
`);
    const env = { ...process.env, YGL_PG_URL: target, YGL_DB_URL: "", YGL_SESSION: "b8-matrix-stats", YGL_NO_UPDATE_CHECK: "1" };
    for (const key of ["YGL_PROJECT", "DSH_SESSION_ID", "NODE_OPTIONS"]) delete env[key];
    const result = spawnSync(process.execPath, ["--require", preload, "scripts/dual-backend-matrix.mjs", "--strict", "--json"], {
      cwd: root, env, encoding: "utf8", timeout: 50_000,
    });
    expect(result.error).toBeUndefined();
    const report = JSON.parse(result.stdout);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    for (const [backend, projects] of [["sqlite", 0], ["pg", "1"]] as const) {
      const leg = report.legs.find((entry: any) => entry.backend === backend);
      const step = leg.steps.find((entry: any) => entry.step === backend + "-stats");
      expect(step).toMatchObject({ status: "pass", rc: 0 });
      expect(JSON.parse(step.tail)).toMatchObject({ projects });
    }
    expect(await readPgState()).toEqual(before);
  });

  it("refuses search_path drift before DDL or work against a different schema", async () => {
    await client!.query("CREATE SCHEMA first_schema; CREATE SCHEMA second_schema");
    await client!.query(`ALTER DATABASE "${database}" SET search_path TO first_schema`);
    expect(cli(["db", "init"]).rc).toBe(0);
    expect(cli(["project", "new", "first-schema-project"]).rc).toBe(0);
    const path = join(home, "pg-binding.json");
    const original = readFileSync(path, "utf8");
    expect(JSON.parse(original).schema).toBe("first_schema");
    const rebound = join(scratch, "rebound-home");
    expect(cli(["db", "bind-pg"], undefined, rebound).rc).toBe(0);
    expect(readFileSync(join(rebound, "pg-binding.json"), "utf8")).toBe(original);

    await client!.query(`ALTER DATABASE "${database}" SET search_path TO second_schema`);
    const refused = cli(["db", "init"]);
    expect(refused.rc).toBe(1);
    expect(refused.result.error).toMatch(/schema.*binding/i);
    expect(readFileSync(path, "utf8")).toBe(original);
    expect((await client!.query("SELECT tablename FROM pg_tables WHERE schemaname='second_schema'")).rows).toEqual([]);

    // An independently initialized schema must not let this home read or write a different workspace.
    expect(cli(["db", "init"], undefined, join(scratch, "other-home")).rc).toBe(0);
    expect(cli(["project", "list"]).rc).toBe(1);
    expect(cli(["project", "list"], undefined, rebound).rc).toBe(1);
    expect(cli(["db", "bind-pg"]).rc).toBe(1);
    expect(cli(["project", "new", "wrong-schema"]).rc).toBe(1);
    expect((await client!.query("SELECT name FROM first_schema.projects")).rows).toEqual([{ name: "first-schema-project" }]);
    expect((await client!.query("SELECT name FROM second_schema.projects")).rows).toEqual([]);
  });

  it("preserves a nonempty target and publishes no local binding", async () => {
    await client!.query("CREATE TABLE other_records (n INTEGER); INSERT INTO other_records VALUES (17)");
    const refused = cli(["db", "init"]);
    expect(refused.rc).toBe(1);
    expect(refused.result.error).toContain("empty target schema");
    expect((await client!.query("SELECT n FROM other_records")).rows).toEqual([{ n: 17 }]);
    expect((await client!.query("SELECT to_regclass('schema_migrations') AS ledger")).rows).toEqual([{ ledger: null }]);
    expect(existsSync(home)).toBe(false);
  });

  it("reports a committed schema when local publication fails and can retry", async () => {
    writeFileSync(home, "occupied");
    const failed = cli(["db", "init"]);
    expect(failed.rc).toBe(1);
    expect(failed.result.error).toMatch(/schema is committed.*retry db init/);
    expect(readFileSync(home, "utf8")).toBe("occupied");
    expect((await client!.query("SELECT version FROM schema_migrations WHERE backend='postgres'")).rows).toEqual([{ version: SCHEMA_VERSION }]);
    unlinkSync(home);
    expect(cli(["db", "init"]).result).toMatchObject({ created: false, local_created: true });
  });

  it("rolls back schema and metadata when bootstrap fails inside the transaction", async () => {
    const preload = join(scratch, "fail-init.cjs");
    writeFileSync(preload,       'const {Client} = require(' + JSON.stringify(require.resolve("pg")) + ');' +
      'const query = Client.prototype.query;' +
      'Client.prototype.query = function(sql, ...args) {' +
      'if (typeof sql === "string" && sql.startsWith("INSERT INTO events")) throw new Error("synthetic bootstrap failure");' +
      'return query.call(this, sql, ...args); };');
    const failed = cli(["db", "init"], preload);
    expect(failed.rc).toBe(1);
    expect(failed.result.error).toContain("PG operation failed");
    expect((await client!.query("SELECT to_regclass('schema_migrations') AS ledger")).rows).toEqual([{ ledger: null }]);
    expect(existsSync(home)).toBe(false);
    expect(cli(["db", "init"]).rc).toBe(0);
  });
});
