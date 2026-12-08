/** Real PG acceptance for #176 W1-J1 (`job list/show/logs` read-only projections). Supply B8_TEST_PG_ADMIN_URL to run. */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { DB } from "../../../core/database/src/db";
import { migrateToPg } from "../src/pgsync";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");
const adminUrl = process.env.B8_TEST_PG_ADMIN_URL || "";

let dir = "", bindHome = "", roHome = "", sqHome = "", target = "", dbName = "";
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
    timeout: 20_000,
    env: {
      ...cleanEnv(),
      YGL_HOME: backend === "pg" ? roHome : sqHome,
      ...(backend === "pg" ? { YGL_DB_URL: target } : {}),
      YGL_SESSION: "b8-job",
      YGL_NO_UPDATE_CHECK: "1",
      ...overrides,
    },
  });
  return { rc: r.status ?? -1, out: r.stdout || "", err: r.stderr || "", text: (r.stdout || "") + (r.stderr || "") };
}

function seedFixture(db: DB) {
  const now = Date.now();
  const iso = (deltaMs: number) => new Date(now + deltaMs).toISOString();
  const DAY = 86_400_000;
  const MIN = 60_000;

  db.run("INSERT INTO projects(id,name,status,created,updated) VALUES(?,?,?,?,?)", ["p-alpha", "alpha", "active", iso(-10 * DAY), iso(-10 * DAY)]);
  db.run("INSERT INTO projects(id,name,status,created,updated) VALUES(?,?,?,?,?)", ["p-beta", "beta", "active", iso(-9 * DAY), iso(-9 * DAY)]);

  const jobs = [
    { id: "j-fail3", title: "nightly-audit", command: "echo fail3", every: 60, at: "", enabled: 1, runs: 4, last_run: iso(-5 * MIN), status: "failed", created: iso(-5 * DAY), project_id: "p-alpha", owner: "alice" },
    { id: "j-fail2", title: "flaky-check", command: "echo fail2", every: 60, at: "", enabled: 1, runs: 2, last_run: iso(-10 * MIN), status: "failed", created: iso(-5 * DAY), project_id: "p-alpha", owner: "" },
    { id: "j-ok", title: "healthy-sync", command: "echo ok", every: 60, at: "", enabled: 1, runs: 1, last_run: iso(-15 * MIN), status: "ok", created: iso(-4 * DAY), project_id: "p-alpha", owner: "bob" },
    { id: "j-overdue", title: "late-worker", command: "echo late", every: 30, at: "", enabled: 1, runs: 1, last_run: iso(-200 * MIN), status: "ok", created: iso(-3 * DAY), project_id: "p-beta", owner: "carol" },
    { id: "j-never", title: "fresh-sched", command: "echo never", every: 120, at: "", enabled: 1, runs: 0, last_run: "", status: "pending", created: iso(-2 * DAY), project_id: "p-beta", owner: "" },
    { id: "j-retired", title: "old-cron", command: "echo ret", every: 60, at: "", enabled: 0, runs: 2, last_run: iso(-8 * DAY), status: "retired", created: iso(-7 * DAY), project_id: "p-beta", owner: "" },
  ];
  for (const j of jobs) {
    db.run(
      "INSERT INTO jobs(id,title,command,every_minutes,at,enabled,runs,last_run,status,created,project_id,owner) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      [j.id, j.title, j.command, j.every, j.at, j.enabled, j.runs, j.last_run, j.status, j.created, j.project_id, j.owner],
    );
  }

  const sameTs = iso(-5 * MIN);
  const longOut = "PG-B8-ERR-" + "z".repeat(240) + "-END";
  const runs = [
    { id: "r-01", job_id: "j-fail3", started: iso(-40 * MIN), finished: iso(-39 * MIN), rc: 0, output: "green" },
    { id: "r-02", job_id: "j-fail3", started: iso(-20 * MIN), finished: iso(-19 * MIN), rc: 2, output: "err1" },
    { id: "r-03", job_id: "j-fail3", started: sameTs, finished: sameTs, rc: 3, output: "err2" },
    { id: "r-04", job_id: "j-fail3", started: sameTs, finished: sameTs, rc: 4, output: longOut },
    { id: "r-05", job_id: "j-fail3", started: iso(-1 * MIN), finished: "", rc: null, output: "in-flight" },
    { id: "r-06", job_id: "j-fail2", started: iso(-25 * MIN), finished: iso(-24 * MIN), rc: 1, output: "first" },
    { id: "r-07", job_id: "j-fail2", started: iso(-10 * MIN), finished: iso(-9 * MIN), rc: 7, output: "" },
    { id: "r-08", job_id: "j-ok", started: iso(-15 * MIN), finished: iso(-14 * MIN), rc: 0, output: "ok" },
  ];
  for (const r of runs) {
    db.run("INSERT INTO runs(id,job_id,started,finished,rc,output) VALUES(?,?,?,?,?,?)", [r.id, r.job_id, r.started, r.finished, r.rc, r.output]);
  }

  db.run("INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload,level,seq) VALUES(?,?,?,?,?,?,?,?,?)",
    ["ev-legacy", iso(-1 * MIN), "legacy-null-seq", "job.run", "job", "j-fail3", "", "info", null]);
  db.run("INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload,level,seq) VALUES(?,?,?,?,?,?,?,?,?)",
    ["ev-1", iso(-10 * MIN), "older-seat", "job.add", "job", "j-fail3", "", "info", 1]);
  db.run("INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload,level,seq) VALUES(?,?,?,?,?,?,?,?,?)",
    ["ev-2", iso(-10 * MIN), "latest-seq-seat", "job.run", "job", "j-fail3", "", "info", 2]);
}

describe.skipIf(!adminUrl)("B8 W1-J1 job read-only CLI (official PG migration)", () => {
  beforeAll(async () => {
    const { Client } = require("pg");
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    dir = mkdtempSync(join(ROOT, "tmp/b8-job-"));
    bindHome = join(dir, "bind-home");
    roHome = join(dir, "ro-home");
    sqHome = join(dir, "sq-home");
    mkdirSync(sqHome, { recursive: true });

    dbName = "b8_job_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query('CREATE DATABASE "' + dbName + '"');
    const u = new URL(adminUrl);
    u.pathname = "/" + dbName;
    target = u.toString();

    const seedPath = join(dir, "seed.sqlite");
    const seed = new DB(seedPath, { lock: false });
    try {
      seedFixture(seed);
      await migrateToPg(seed, target);
    } finally {
      seed.close();
    }
    copyFileSync(seedPath, join(sqHome, "ygl-trees.db"));

    client = new Client({ connectionString: target });
    await client.connect();

    // Establish PG backend_binding once via an allowed write in bindHome; roHome stays untouched/unbound
    const bindRes = cli("pg", ["config", "set", "job.failing_runs", "3", "--json"], { YGL_HOME: bindHome });
    expect(bindRes.rc, bindRes.text).toBe(0);
    expect(readdirSync(bindHome)).toEqual(["pg-binding.json"]);
  }, 60_000);

  afterAll(async () => {
    await client?.end();
    if (admin) {
      if (dbName) await admin.query('DROP DATABASE IF EXISTS "' + dbName + '" WITH (FORCE)');
      await admin.end();
    }
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const json = (r: ReturnType<typeof cli>) => { expect(r.rc, r.text).toBe(0); return JSON.parse(r.out); };

  it("job list/show/logs match SQLite contract (JSON + human text + config threshold) with zero files created in roHome", () => {
    // 1. job list (all, JSON + human text)
    expect(json(cli("pg", ["job", "list", "--json"]))).toEqual(json(cli("sqlite", ["job", "list", "--json"])));
    const pgListText = cli("pg", ["job", "list"]);
    const sqListText = cli("sqlite", ["job", "list"]);
    expect(pgListText.rc, pgListText.text).toBe(0);
    expect(pgListText.out).toBe(sqListText.out);

    // 2. job list --project alpha / beta / missing
    expect(json(cli("pg", ["job", "list", "--project", "alpha", "--json"]))).toEqual(json(cli("sqlite", ["job", "list", "--project", "alpha", "--json"])));
    expect(json(cli("pg", ["job", "list", "--project", "beta", "--json"]))).toEqual(json(cli("sqlite", ["job", "list", "--project", "beta", "--json"])));
    expect(cli("pg", ["job", "list", "--project", "missing-proj", "--json"]).rc).toBe(1);

    // 3. job show by id & title (JSON + human text), including seq-ordered last_actor and missing job rc1
    const pgShow = json(cli("pg", ["job", "show", "j-fail3", "--json"]));
    const sqShow = json(cli("sqlite", ["job", "show", "j-fail3", "--json"]));
    expect(pgShow).toEqual(sqShow);
    expect(pgShow.last_actor).toBe("latest-seq-seat");
    expect(pgShow.recent_runs[0]).toMatchObject({ id: "r-05", rc: null });
    expect(json(cli("pg", ["job", "show", "nightly-audit", "--json"]))).toEqual(sqShow);
    const pgShowText = cli("pg", ["job", "show", "j-fail3"]);
    const sqShowText = cli("sqlite", ["job", "show", "j-fail3"]);
    expect(pgShowText.rc, pgShowText.text).toBe(0);
    expect(pgShowText.out).toBe(sqShowText.out);
    expect(cli("pg", ["job", "show", "nope", "--json"]).rc).toBe(1);

    // 4. job logs (default, --limit 3, --limit 0, human text)
    expect(json(cli("pg", ["job", "logs", "--json"]))).toEqual(json(cli("sqlite", ["job", "logs", "--json"])));
    expect(json(cli("pg", ["job", "logs", "--limit", "3", "--json"]))).toEqual(json(cli("sqlite", ["job", "logs", "--limit", "3", "--json"])));
    expect(json(cli("pg", ["job", "logs", "--limit", "0", "--json"]))).toEqual([]);
    const pgLogsText = cli("pg", ["job", "logs", "--limit", "3"]);
    const sqLogsText = cli("sqlite", ["job", "logs", "--limit", "3"]);
    expect(pgLogsText.rc, pgLogsText.text).toBe(0);
    expect(pgLogsText.out).toBe(sqLogsText.out);

    // 5. Config threshold override (job.failing_runs=2 flips j-fail2 to failing on both backends)
    expect(cli("pg", ["config", "set", "job.failing_runs", "2", "--json"], { YGL_HOME: bindHome }).rc).toBe(0);
    expect(cli("sqlite", ["config", "set", "job.failing_runs", "2", "--json"]).rc).toBe(0);
    const pgAfter = json(cli("pg", ["job", "list", "--project", "alpha", "--json"]));
    const sqAfter = json(cli("sqlite", ["job", "list", "--project", "alpha", "--json"]));
    expect(pgAfter).toEqual(sqAfter);
    expect(pgAfter.find((r: any) => r.id === "j-fail2").health).toBe("failing");

    // 6. Refused write actions stay rc=2 and roHome remains completely untouched (no SQLite DB, no pg-binding.json)
    expect(cli("pg", ["job", "add", "blocked", "--manual", "--json", "--", "echo hi"]).rc).toBe(2);
    expect(cli("pg", ["job", "tick", "--json"]).rc).toBe(2);
    expect(cli("pg", ["job", "run", "j-ok", "--json"]).rc).toBe(2);
    expect(existsSync(roHome)).toBe(false);
  });
});
