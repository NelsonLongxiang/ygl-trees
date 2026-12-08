/** Real PG acceptance for #176 W1-K1 (`task` lifecycle). Supply B8_TEST_PG_ADMIN_URL to run. */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { DB } from "../../../core/database/src/db";
import { migrateToPg } from "../src/pgsync";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");
const adminUrl = process.env.B8_TEST_PG_ADMIN_URL || "";

let dir = "", pgHome = "", sqHome = "", target = "", dbName = "";
let admin: any, client: any;

const cleanEnv = () => {
  const env = { ...process.env };
  for (const key of ["YGL_DB_URL", "YGL_PG_URL", "YGL_PROJECT", "YGL_SESSION", "DSH_SESSION_ID", "NODE_OPTIONS"]) delete env[key];
  return env;
};

function cli(backend: "pg" | "sqlite", args: string[], overrides: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 20000,
    env: {
      ...cleanEnv(),
      YGL_HOME: backend === "pg" ? pgHome : sqHome,
      ...(backend === "pg" ? { YGL_DB_URL: target } : {}),
      YGL_SESSION: "b8-task",
      YGL_NO_UPDATE_CHECK: "1",
      ...overrides,
    },
  });
  return { rc: r.status, out: r.stdout || "", err: r.stderr || "", text: (r.stdout || "") + (r.stderr || "") };
}

async function concurrentPg(args: string[], sid: string) {
  return new Promise<{ rc: number | null; out: string; err: string }>((resolvePromise, reject) => {
    const p = spawn(process.execPath, [BIN, ...args], {
      cwd: ROOT,
      env: { ...cleanEnv(), YGL_HOME: pgHome, YGL_DB_URL: target, YGL_SESSION: sid, YGL_NO_UPDATE_CHECK: "1" },
    });
    let out = "", err = "";
    const timeout = setTimeout(() => p.kill(), 20000);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (rc) => { clearTimeout(timeout); resolvePromise({ rc, out, err }); });
  });
}

describe.skipIf(!adminUrl)("B8 W1-K1 task lifecycle CLI (official PG migration)", () => {
  beforeAll(async () => {
    const { Client } = require("pg");
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    dir = mkdtempSync(join(ROOT, "tmp/b8-task-"));
    pgHome = join(dir, "pg-home");
    sqHome = join(dir, "sq-home");
    dbName = "b8_task_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query('CREATE DATABASE "' + dbName + '"');
    const u = new URL(adminUrl);
    u.pathname = "/" + dbName;
    target = u.toString();
    const seed = new DB(join(dir, "seed.sqlite"), { lock: false });
    try { await migrateToPg(seed, target); } finally { seed.close(); }
    client = new Client({ connectionString: target });
    await client.connect();
    expect(cli("sqlite", ["db", "init", "--json"]).rc).toBe(0);
  }, 60000);

  afterAll(async () => {
    await client?.end();
    if (admin) {
      if (dbName) await admin.query('DROP DATABASE IF EXISTS "' + dbName + '" WITH (FORCE)');
      await admin.end();
    }
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const json = (r: ReturnType<typeof cli>) => { expect(r.rc, r.text).toBe(0); return JSON.parse(r.out); };

  it("task add/list/doing/done/assign/cancel/reopen matches SQLite contract with zero SQLite files in pgHome", () => {
    json(cli("pg", ["project", "new", "task-proj", "--json"]));
    json(cli("sqlite", ["project", "new", "task-proj", "--json"]));

    const pgAdded = json(cli("pg", ["task", "add", "W1-K1 task", "--note", "detail", "--owner", "alice", "--json"]));
    const sqAdded = json(cli("sqlite", ["task", "add", "W1-K1 task", "--note", "detail", "--owner", "alice", "--json"]));
    expect(pgAdded).toMatchObject({ kind: "task", title: "W1-K1 task", content: "detail", version: 1 });
    expect(sqAdded).toMatchObject({ kind: "task", title: "W1-K1 task", content: "detail", version: 1 });

    expect(json(cli("pg", ["task", "doing", pgAdded.id, "--json"]))).toMatchObject({ id: pgAdded.id, from: "todo", to: "doing" });
    expect(json(cli("sqlite", ["task", "doing", sqAdded.id, "--json"]))).toMatchObject({ id: sqAdded.id, from: "todo", to: "doing" });

    expect(json(cli("pg", ["task", "assign", pgAdded.id, "bob", "--json"]))).toMatchObject({ id: pgAdded.id, from: "alice", owner: "bob" });
    expect(json(cli("pg", ["task", "list", "--status", "doing", "--owner", "bob", "--json"])).map((r: any) => r.title)).toEqual(["W1-K1 task"]);

    expect(json(cli("pg", ["task", "cancel", pgAdded.id, "--reason", "superseded", "--json"]))).toMatchObject({ id: pgAdded.id, from: "doing", to: "cancelled", cancel_reason: "superseded" });
    expect(cli("pg", ["task", "doing", pgAdded.id, "--json"]).rc).toBe(1);
    expect(json(cli("pg", ["task", "reopen", pgAdded.id, "--json"]))).toMatchObject({ id: pgAdded.id, from: "cancelled", to: "todo" });
    expect(json(cli("pg", ["task", "done", pgAdded.id, "--json"]))).toMatchObject({ id: pgAdded.id, from: "todo", to: "done" });
    // The stale comparison below needs both workspaces in the same state: replay the rest of the lifecycle on SQLite.
    for (const step of [["assign", sqAdded.id, "bob"], ["cancel", sqAdded.id, "--reason", "superseded"], ["reopen", sqAdded.id], ["done", sqAdded.id]]) {
      json(cli("sqlite", ["task", ...step, "--json"]));
    }

    // Cross-project refusal names owning project
    json(cli("pg", ["project", "new", "other-proj", "--json"], { YGL_SESSION: "other-s" }));
    const foreign = cli("pg", ["task", "doing", pgAdded.id, "-p", "other-proj", "--json"]);
    expect(foreign.rc).toBe(1);
    expect(foreign.text).toContain("task-proj");

    // W1-K2: task stale matches SQLite contract (config override, flag override, --all, last_actor, read-only no binding write)
    const pgOpen = json(cli("pg", ["task", "add", "W1-K2 stale task", "--json"]));
    const sqOpen = json(cli("sqlite", ["task", "add", "W1-K2 stale task", "--json"]));
    json(cli("pg", ["task", "doing", pgOpen.id, "--json"]));
    json(cli("sqlite", ["task", "doing", sqOpen.id, "--json"]));
    json(cli("pg", ["config", "set", "task.stale_doing_days", "0", "--json"]));
    json(cli("sqlite", ["config", "set", "task.stale_doing_days", "0", "--json"]));

    const norm = (rows: any[]) => rows.map((r) => ({ title: r.title, status: r.status, owner: r.owner, threshold_days: r.threshold_days, status_at_source: r.status_at_source, last_actor: r.last_actor }));
    const pgStale = json(cli("pg", ["task", "stale", "-p", "task-proj", "--json"]));
    const sqStale = json(cli("sqlite", ["task", "stale", "-p", "task-proj", "--json"]));
    expect(norm(pgStale)).toEqual(norm(sqStale));
    expect(pgStale[0]).toMatchObject({ id: pgOpen.id, status: "doing", threshold_days: 0 });
    expect(pgStale[0].last_actor).toBeTruthy();

    // Flag override beats config
    expect(json(cli("pg", ["task", "stale", "-p", "task-proj", "--doing-days", "99", "--json"]))).toEqual([]);
    // --all spans projects and stays strictly read-only on a fresh YGL_HOME (no pg-binding.json or SQLite file created)
    const roHome = join(dir, "pg-ro-stale-home");
    mkdirSync(roHome, { recursive: true });
    const pgAll = json(cli("pg", ["task", "stale", "--all", "--json"], { YGL_HOME: roHome }));
    const sqAll = json(cli("sqlite", ["task", "stale", "--all", "--json"]));
    expect(norm(pgAll)).toEqual(norm(sqAll));
    expect(readdirSync(roHome)).toEqual([]);

    expect(readdirSync(pgHome)).toEqual(["pg-binding.json"]);
  });

  it("task add --node links the task like SQLite, and an unknown node names itself", () => {
    const sid = { YGL_SESSION: "task-node-s" };
    for (const backend of ["pg", "sqlite"] as const) {
      json(cli(backend, ["project", "new", "node-proj", "--json"], sid));
      json(cli(backend, ["project", "use", "node-proj", "--json"], sid));
      json(cli(backend, ["tree", "new", "node-tree", "--json"], sid));
      json(cli(backend, ["node", "add", "root", "--name", "Root", "--json"], sid));
    }
    for (const [title, ref] of [["qualified", "node-tree/root"], ["current tree", "root"]]) {
      for (const backend of ["pg", "sqlite"] as const) {
        const row = json(cli(backend, ["task", "add", title, "--node", ref, "--json"], sid));
        expect(row).toMatchObject({ kind: "task", title, node: ref, relation: "tracked-by" });
        const listed = json(cli(backend, ["rel", "list", "--dst", `task:${row.id}`, "--json"], sid));
        expect(listed).toHaveLength(1);
        expect(listed[0]).toMatchObject({ rel: "tracked-by", dst: `task:${row.id}`, src_display: "Root", dst_display: title });
      }
    }
    const [pgBad, sqBad] = (["pg", "sqlite"] as const).map((b) => cli(b, ["task", "add", "lost", "--node", "node-tree/nope", "--json"], sid));
    expect(pgBad.rc, pgBad.text).toBe(1);
    expect(sqBad.rc, sqBad.text).toBe(1);
    expect(JSON.parse(pgBad.out).error).toBe(JSON.parse(sqBad.out).error);
    expect(JSON.parse(pgBad.out).error).toContain("node not found");
  });

  it("six concurrent same-title task adds serialize cleanly into versions 1..6 with distinct ids", async () => {
    const runs = await Promise.all(
      Array.from({ length: 6 }, (_, i) => concurrentPg(["task", "add", "race-task", "-p", "task-proj", "--json"], "task-race-" + i))
    );
    for (const r of runs) expect(r.rc, r.out + r.err).toBe(0);
    const versions = runs.map((r) => JSON.parse(r.out).version).sort((a, b) => a - b);
    expect(versions).toEqual([1, 2, 3, 4, 5, 6]);
  });
});
