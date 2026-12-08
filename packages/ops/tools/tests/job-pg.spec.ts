/**
 * #176 W1-J1: PG read-path parity & CLI boot gates for `job list`, `job show`, and `job logs`.
 *
 * Exercises the real `PgAsyncDb` (`?` -> `$n` translation) + `AsyncResearchStore` + `job-cmds.run`
 * against a dialect-checked PG driver stub backed by the exact same seeded dataset as SQLite, plus
 * real `dist/bundle/bin.cjs` offline CLI boot gates.
 * Real-PG CLI acceptance runs in `packages/ops/tools/tests/b8-pg-job.spec.ts` (G7).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DB } from "../../../core/database/src/db";
import { PgAsyncDb } from "../../../core/database/src/asyncdb";
import { AsyncResearchStore } from "../../../research/pipeline/src/async-store";
import { Store } from "../../../research/pipeline/src/reads";
import { run as jobRun, jobViews, jobViewsAsync, lastActorAsync } from "../src/job-cmds";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");
const HAS_BIN = existsSync(BIN) && spawnSync(process.execPath, [BIN, "--version"], { encoding: "utf8" }).status === 0;
const UNREACHABLE_PG = "postgres://u:secret-pw@127.0.0.1:1/none";

interface Captured {
  rc: number;
  json: any;
  out: string;
  err: string;
}

function makeCtx(asJson: boolean): { ctx: any; read: () => Omit<Captured, "rc">; restore: () => void } {
  let jsonPayload: any = null;
  const outLines: string[] = [];
  const errLines: string[] = [];
  const logSpy = vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
    outLines.push(parts.map(String).join(" "));
  });
  const ctx: any = {
    json: asJson,
    color: false,
    quiet: false,
    emitJson: (p: unknown) => { jsonPayload = p; },
    failJson: (m: string) => { errLines.push(m); jsonPayload = { error: m }; },
  };
  return {
    ctx,
    read: () => ({ json: jsonPayload, out: outLines.join("\n"), err: errLines.join("\n") }),
    restore: () => logSpy.mockRestore(),
  };
}

/**
 * Real PgAsyncDb wired to a strict PG-dialect stub over the seeded SQLite DB:
 * - asserts PgAsyncDb rewrote every `?` into `$1..$n` (no raw `?` allowed)
 * - rejects any SQLite-only `rowid` reference
 * - returns `count(*)` column `n` as string (matching node-postgres bigint)
 */
function makePgAsyncStore(
  db: DB,
  opts: { failWith?: () => Error | null } = {},
): { pgDb: PgAsyncDb; asyncStore: AsyncResearchStore; executed: Array<{ sql: string; params: unknown[] }> } {
  const executed: Array<{ sql: string; params: unknown[] }> = [];
  const pgDb = new PgAsyncDb("postgres://jobuser:topsecret-pw@127.0.0.1:5432/ygl", () => ({
    async connect() {},
    async end() {},
    async query(sql: string, params: unknown[] = []) {
      executed.push({ sql, params });
      const err = opts.failWith?.();
      if (err) throw err;
      if (sql.includes("?")) throw new Error("raw `?` placeholder leaked to PG driver: " + sql);
      if (/\browid\b/i.test(sql)) throw new Error("SQLite-only rowid used on PG path: " + sql);
      // Translate `$1..$n` back to positional `?` for fixture execution
      const orderedParams: unknown[] = [];
      const sqliteSql = sql.replace(/\$(\d+)/g, (_m, n) => {
        orderedParams.push(params[Number(n) - 1]);
        return "?";
      });
      const rows = (db.all(sqliteSql, orderedParams) as Array<Record<string, any>>).map((row) => {
        const copy: Record<string, any> = { ...row };
        if (Object.prototype.hasOwnProperty.call(copy, "n")) copy.n = String(copy.n);
        return copy;
      });
      return { rows };
    },
  }));
  return { pgDb, asyncStore: new AsyncResearchStore(pgDb), executed };
}

function seedJobFixture(db: DB, nowMs: number) {
  const iso = (deltaMs: number) => new Date(nowMs + deltaMs).toISOString();
  const DAY = 86_400_000;
  const MIN = 60_000;

  db.run("INSERT INTO projects(id,name,status,created,updated) VALUES(?,?,?,?,?)", ["p-alpha", "alpha", "active", iso(-10 * DAY), iso(-10 * DAY)]);
  db.run("INSERT INTO projects(id,name,status,created,updated) VALUES(?,?,?,?,?)", ["p-beta", "beta", "active", iso(-9 * DAY), iso(-9 * DAY)]);
  db.run("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)", ["current_project@w1-j1-sess", "alpha"]);

  // Deterministic tie-breaking timestamps: j-fail3 & j-fail2 share exact same created timestamp
  const jobs = [
    { id: "j-fail3", title: "nightly-audit", command: "echo fail3", every: 60, at: "", enabled: 1, runs: 4, last_run: iso(-5 * MIN), status: "failed", created: iso(-5 * DAY), project_id: "p-alpha", owner: "alice" },
    { id: "j-fail2", title: "flaky-check", command: "echo fail2", every: 60, at: "", enabled: 1, runs: 2, last_run: iso(-10 * MIN), status: "failed", created: iso(-5 * DAY), project_id: "p-alpha", owner: "" },
    { id: "j-ok", title: "healthy-sync", command: "echo ok", every: 60, at: "", enabled: 1, runs: 1, last_run: iso(-15 * MIN), status: "ok", created: iso(-4 * DAY), project_id: "p-alpha", owner: "bob" },
    { id: "j-overdue", title: "late-worker", command: "echo late", every: 30, at: "", enabled: 1, runs: 1, last_run: iso(-200 * MIN), status: "ok", created: iso(-3 * DAY), project_id: "p-beta", owner: "carol" },
    { id: "j-never", title: "fresh-sched", command: "echo never", every: 120, at: "", enabled: 1, runs: 0, last_run: "", status: "pending", created: iso(-2 * DAY), project_id: "p-beta", owner: "" },
    { id: "j-manual", title: "manual-task", command: "echo manual", every: 0, at: "", enabled: 1, runs: 1, last_run: iso(-30 * MIN), status: "ok", created: iso(-1 * DAY), project_id: "", owner: "dave" },
    { id: "j-suspended", title: "paused-streak", command: "echo susp", every: 60, at: "", enabled: 0, runs: 3, last_run: iso(-20 * MIN), status: "suspended", created: iso(-6 * DAY), project_id: "p-alpha", owner: "alice" },
    { id: "j-retired", title: "old-cron", command: "echo ret", every: 60, at: "", enabled: 0, runs: 2, last_run: iso(-8 * DAY), status: "retired", created: iso(-7 * DAY), project_id: "p-beta", owner: "" },
    { id: "j-done", title: "one-shot-job", command: "echo once", every: 0, at: "2026-01-01 00:00", enabled: 0, runs: 1, last_run: iso(-9 * DAY), status: "done", created: iso(-8 * DAY), project_id: "p-beta", owner: "" },
  ];
  for (const j of jobs) {
    db.run(
      "INSERT INTO jobs(id,title,command,every_minutes,at,enabled,runs,last_run,status,created,project_id,owner) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      [j.id, j.title, j.command, j.every, j.at, j.enabled, j.runs, j.last_run, j.status, j.created, j.project_id, j.owner],
    );
  }

  const longOut = "ERR-DETAIL-" + "x".repeat(240) + "-TAIL";
  const sameTs = iso(-5 * MIN);
  const runs = [
    // j-fail3: 1 ok then 3 failures (two sharing exact same started timestamp to pin id DESC tiebreak) + 1 in-flight (rc=null)
    { id: "r-01", job_id: "j-fail3", started: iso(-40 * MIN), finished: iso(-39 * MIN), rc: 0, output: "all green" },
    { id: "r-02", job_id: "j-fail3", started: iso(-20 * MIN), finished: iso(-19 * MIN), rc: 2, output: "fail one" },
    { id: "r-03", job_id: "j-fail3", started: sameTs, finished: sameTs, rc: 3, output: "fail two" },
    { id: "r-04", job_id: "j-fail3", started: sameTs, finished: sameTs, rc: 4, output: longOut },
    { id: "r-05", job_id: "j-fail3", started: iso(-1 * MIN), finished: "", rc: null, output: "running..." },
    // j-fail2: 2 consecutive failures with empty output -> last_error falls back to rc=7
    { id: "r-06", job_id: "j-fail2", started: iso(-25 * MIN), finished: iso(-24 * MIN), rc: 1, output: "first err" },
    { id: "r-07", job_id: "j-fail2", started: iso(-10 * MIN), finished: iso(-9 * MIN), rc: 7, output: "" },
    // j-ok / j-overdue / j-manual / extra runs to test logs --limit & show recent_runs=10
    { id: "r-08", job_id: "j-ok", started: iso(-15 * MIN), finished: iso(-14 * MIN), rc: 0, output: "ok output" },
    { id: "r-09", job_id: "j-overdue", started: iso(-200 * MIN), finished: iso(-199 * MIN), rc: 0, output: "old ok" },
    { id: "r-10", job_id: "j-manual", started: iso(-30 * MIN), finished: iso(-29 * MIN), rc: 0, output: "manual ok" },
  ];
  for (const r of runs) {
    db.run("INSERT INTO runs(id,job_id,started,finished,rc,output) VALUES(?,?,?,?,?,?)", [r.id, r.job_id, r.started, r.finished, r.rc, r.output]);
  }
  // Add 8 older runs for j-fail3 so total runs > 10 (proves RECENT_RUNS_SQL LIMIT 10)
  for (let i = 1; i <= 8; i++) {
    db.run("INSERT INTO runs(id,job_id,started,finished,rc,output) VALUES(?,?,?,?,?,?)", [
      `r-old-${String(i).padStart(2, "0")}`, "j-fail3", iso(-(60 + i) * MIN), iso(-(59 + i) * MIN), 0, `hist ${i}`,
    ]);
  }

  // Events for last_actor: same ts with seq=1 vs seq=2, plus a legacy seq=NULL row to verify seq DESC NULLS LAST
  db.run("INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload,level,seq) VALUES(?,?,?,?,?,?,?,?,?)",
    ["ev-legacy", iso(-1 * MIN), "legacy-null-seq", "job.run", "job", "j-fail3", "", "info", null]);
  db.run("INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload,level,seq) VALUES(?,?,?,?,?,?,?,?,?)",
    ["ev-1", iso(-10 * MIN), "older-seat", "job.add", "job", "j-fail3", "", "info", 1]);
  db.run("INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload,level,seq) VALUES(?,?,?,?,?,?,?,?,?)",
    ["ev-2", iso(-10 * MIN), "latest-seq-seat", "job.run", "job", "j-fail3", "", "info", 2]);
  db.run("INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload,level,seq) VALUES(?,?,?,?,?,?,?,?,?)",
    ["ev-null-only", iso(-5 * MIN), "migrated-seat", "job.add", "job", "j-ok", "", "info", null]);
}

describe("#176 W1-J1: job PG read paths (real PgAsyncDb parity)", () => {
  let dir = "";
  let db!: DB;
  let prevSession: string | undefined;
  const NOW = Date.now();

  beforeAll(() => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    dir = mkdtempSync(join(ROOT, "tmp/job-pg-unit-"));
    prevSession = process.env.YGL_SESSION;
    process.env.YGL_SESSION = "w1-j1-sess";
    db = new DB(join(dir, "fixture.db"), { lock: false });
    seedJobFixture(db, NOW);
  });

  afterAll(() => {
    db?.close();
    if (prevSession === undefined) delete process.env.YGL_SESSION;
    else process.env.YGL_SESSION = prevSession;
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  async function invoke(
    backend: "sqlite" | "pg",
    action: string,
    rest: string[],
    flags: Record<string, any> = {},
    asJson = true,
    failPg?: Error,
  ): Promise<Captured & { executed: Array<{ sql: string; params: unknown[] }> }> {
    const cap = makeCtx(asJson);
    const args = { _: ["job", action, ...rest], flags };
    if (backend === "sqlite") {
      try {
        const env: any = { ctx: cap.ctx, db, store: new Store(db), asyncStore: new AsyncResearchStore(db), args, home: dir, group: "job" };
        const rc = await jobRun(env, action, rest, args);
        return { rc, ...cap.read(), executed: [] };
      } finally {
        cap.restore();
      }
    }
    const { pgDb, asyncStore, executed } = makePgAsyncStore(db, { failWith: () => failPg ?? null });
    try {
      const env: any = {
        ctx: cap.ctx, db: null, store: null, pgUrl: "postgres://jobuser:topsecret-pw@127.0.0.1:5432/ygl",
        asyncStore, args, home: dir, group: "job",
      };
      const rc = await jobRun(env, action, rest, args);
      return { rc, ...cap.read(), executed };
    } finally {
      cap.restore();
      await pgDb.close();
    }
  }

  it("jobViewsAsync matches jobViews across all health states, streaks, tiebreakers, and project filters", async () => {
    const { pgDb, asyncStore, executed } = makePgAsyncStore(db);
    try {
      const sqEnv: any = { db };
      const sqAll = jobViews(sqEnv, undefined, NOW);
      const pgAll = await jobViewsAsync(asyncStore, undefined, NOW);
      expect(pgAll).toEqual(sqAll);
      expect(pgAll.map((r) => [r.id, r.health, r.consecutive_failures])).toEqual([
        ["j-done", "done", 0],
        ["j-retired", "retired", 0],
        ["j-suspended", "suspended", 0],
        ["j-fail2", "ok", 2],
        ["j-fail3", "failing", 3],
        ["j-ok", "ok", 0],
        ["j-overdue", "overdue", 0],
        ["j-never", "never-ran", 0],
        ["j-manual", "manual", 0],
      ]);
      // j-fail3 last_error comes from r-04 (same started as r-03, higher id DESC) and is truncated to 200 chars
      const f3 = pgAll.find((r) => r.id === "j-fail3")!;
      expect(f3.last_error).toMatch(/^ERR-DETAIL-x+/);
      expect(f3.last_error.length).toBe(200);
      expect(pgAll.find((r) => r.id === "j-fail2")!.last_error).toBe("rc=7");

      // Scoped to alpha vs beta
      expect(await jobViewsAsync(asyncStore, "p-alpha", NOW)).toEqual(jobViews(sqEnv, "p-alpha", NOW));
      expect(await jobViewsAsync(asyncStore, "p-beta", NOW)).toEqual(jobViews(sqEnv, "p-beta", NOW));
      expect(executed.length).toBeGreaterThan(0);
    } finally {
      await pgDb.close();
    }
  });

  it("job list: JSON + human text parity, --project filter, empty --project session fallback, missing project rc1, config threshold override", async () => {
    for (const asJson of [true, false]) {
      const sq = await invoke("sqlite", "list", [], {}, asJson);
      const pg = await invoke("pg", "list", [], {}, asJson);
      expect(sq.rc).toBe(0);
      expect(pg.rc).toBe(0);
      if (asJson) expect(pg.json).toEqual(sq.json);
      else {
        expect(pg.out).toContain("nightly-audit");
        expect(pg.out).toContain("failing");
        expect(pg.out).toBe(sq.out);
      }
    }

    const sqAlpha = await invoke("sqlite", "list", [], { project: "alpha" }, true);
    const pgAlpha = await invoke("pg", "list", [], { project: "alpha" }, true);
    expect(pgAlpha.rc).toBe(0);
    expect(pgAlpha.json).toEqual(sqAlpha.json);
    expect(pgAlpha.json.map((r: any) => r.id)).toEqual(["j-suspended", "j-fail2", "j-fail3", "j-ok"]);

    const pgBeta = await invoke("pg", "list", [], { project: "beta" }, true);
    expect(pgBeta.rc).toBe(0);
    expect(pgBeta.json.map((r: any) => r.id)).toEqual(["j-done", "j-retired", "j-overdue", "j-never"]);

    // Empty --project="" falls back to session selection (alpha) on both backends
    const sqEmpty = await invoke("sqlite", "list", [], { project: "" }, true);
    const pgEmpty = await invoke("pg", "list", [], { project: "" }, true);
    expect(pgEmpty.rc).toBe(0);
    expect(pgEmpty.json).toEqual(sqEmpty.json);

    // Missing project -> rc=1 identical message
    const sqMissing = await invoke("sqlite", "list", [], { project: "no-such-proj" }, true);
    const pgMissing = await invoke("pg", "list", [], { project: "no-such-proj" }, true);
    expect(sqMissing.rc).toBe(1);
    expect(pgMissing.rc).toBe(1);
    expect(pgMissing.err).toBe(sqMissing.err);

    // Config override: lowering job.failing_runs from 3 -> 2 flips j-fail2 from ok to failing on both backends
    db.run("INSERT OR REPLACE INTO config(key,value,note,updated) VALUES('job.failing_runs','2','',?)", [new Date(NOW).toISOString()]);
    try {
      const sqCfg = await invoke("sqlite", "list", [], { project: "alpha" }, true);
      const pgCfg = await invoke("pg", "list", [], { project: "alpha" }, true);
      expect(pgCfg.rc).toBe(0);
      expect(pgCfg.json).toEqual(sqCfg.json);
      expect(pgCfg.json.find((r: any) => r.id === "j-fail2").health).toBe("failing");
    } finally {
      db.run("DELETE FROM config WHERE key='job.failing_runs'");
    }
  });

  it("job show: lookup by id & title, JSON + human text parity, recent_runs limit 10 + 200-char slice + null rc, seq DESC NULLS LAST last_actor", async () => {
    for (const target of ["j-fail3", "nightly-audit", "j-ok"]) {
      for (const asJson of [true, false]) {
        const sq = await invoke("sqlite", "show", [target], {}, asJson);
        const pg = await invoke("pg", "show", [target], {}, asJson);
        expect(sq.rc).toBe(0);
        expect(pg.rc).toBe(0);
        if (asJson) {
          expect(pg.json).toEqual(sq.json);
        } else {
          expect(pg.out).toContain("recent runs");
          expect(pg.out).toBe(sq.out);
        }
      }
    }

    const pgShow = await invoke("pg", "show", ["j-fail3"], {}, true);
    expect(pgShow.json.recent_runs).toHaveLength(10);
    expect(pgShow.json.recent_runs[0]).toMatchObject({ id: "r-05", rc: null });
    expect(pgShow.json.recent_runs[1].id).toBe("r-04");
    expect(pgShow.json.recent_runs[1].output.length).toBe(200);
    expect(pgShow.json.recent_runs[2].id).toBe("r-03");
    // seq=2 wins over seq=1 and over legacy seq=NULL (even when legacy row has a newer ts!)
    expect(pgShow.json.last_actor).toBe("latest-seq-seat");
    expect(pgShow.executed.some((q) => q.sql.includes("seq DESC NULLS LAST"))).toBe(true);

    // Direct lastActorAsync check for null-only legacy events and absent events
    const { pgDb, asyncStore } = makePgAsyncStore(db);
    try {
      expect(await lastActorAsync(asyncStore, "j-ok")).toBe("migrated-seat");
      expect(await lastActorAsync(asyncStore, "j-never")).toBe("");
    } finally {
      await pgDb.close();
    }

    // Missing job -> rc=1, missing arg -> rc=2
    const sqMiss = await invoke("sqlite", "show", ["no-such-job"], {}, true);
    const pgMiss = await invoke("pg", "show", ["no-such-job"], {}, true);
    expect(sqMiss.rc).toBe(1);
    expect(pgMiss.rc).toBe(1);
    expect(pgMiss.err).toBe(sqMiss.err);
    expect((await invoke("pg", "show", [], {}, true)).rc).toBe(2);
  });

  it("job logs: JSON + human text parity, --limit (default 10, explicit 3, 0, invalid fallback), 120-char output slice, id DESC tiebreaker", async () => {
    for (const flags of [{}, { limit: "3" }, { limit: "0" }, { limit: "bad" }]) {
      for (const asJson of [true, false]) {
        const sq = await invoke("sqlite", "logs", [], flags, asJson);
        const pg = await invoke("pg", "logs", [], flags, asJson);
        expect(sq.rc).toBe(0);
        expect(pg.rc).toBe(0);
        if (asJson) expect(pg.json).toEqual(sq.json);
        else {
          expect(pg.out.length).toBeGreaterThan(0);
          expect(pg.out).toBe(sq.out);
        }
      }
    }
    const pgTop = await invoke("pg", "logs", [], { limit: "3" }, true);
    expect(pgTop.json).toHaveLength(3);
    expect(pgTop.json.map((r: any) => r.id)).toEqual(["r-05", "r-04", "r-03"]);
    expect(pgTop.json[0].rc).toBeNull();
    expect(pgTop.json[1].output.length).toBe(120);
    expect((await invoke("pg", "logs", [], { limit: "0" }, true)).json).toEqual([]);
  });

  it("PG query failures are masked by pgFailure() across list/show/logs (never leak credentials or SQL)", async () => {
    const secretErr = new Error("FATAL: password authentication failed for postgres://jobuser:topsecret-pw@127.0.0.1:5432/ygl");
    for (const [action, rest] of [["list", []], ["show", ["j-fail3"]], ["logs", []]] as Array<[string, string[]]>) {
      const r = await invoke("pg", action, rest, {}, true, secretErr);
      expect(r.rc).toBe(1);
      expect(r.err).not.toContain("topsecret-pw");
      expect(r.err).not.toContain("password authentication failed");
      expect(r.err).toMatch(/PG/i);
    }
  });
});

describe.skipIf(!HAS_BIN)("#176 W1-J1: job PG CLI boot, preflight, and refusal gates (real bundle)", () => {
  let home = "";

  function cli(args: string[], extra: Record<string, string> = {}) {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const k of ["YGL_DB_URL", "YGL_PG_URL", "YGL_PROJECT", "YGL_SESSION", "DSH_SESSION_ID", "NODE_OPTIONS"]) delete env[k];
    const r = spawnSync(process.execPath, [BIN, ...args], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 30_000,
      env: { ...env, YGL_HOME: home, YGL_DB_URL: UNREACHABLE_PG, YGL_SESSION: "w1-j1-cli", YGL_NO_UPDATE_CHECK: "1", ...extra },
    });
    return { rc: r.status ?? -1, out: r.stdout || "", err: r.stderr || "", raw: (r.stdout || "") + (r.stderr || "") };
  }

  beforeAll(() => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    home = mkdtempSync(join(ROOT, "tmp/job-pg-boot-"));
  });

  afterAll(() => {
    if (home) rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("refuses job list/show/logs without YGL_SESSION/DSH_SESSION_ID (rc=2, zero workspace files)", () => {
    const h = join(home, "no-sess");
    for (const argv of [["job", "list", "--json"], ["job", "show", "j1", "--json"], ["job", "logs", "--json"]]) {
      const r = cli(argv, { YGL_HOME: h, YGL_SESSION: "", DSH_SESSION_ID: "" });
      expect(r.rc, argv.join(" ") + ": " + r.raw).toBe(2);
      expect(JSON.parse(r.out).error).toContain("YGL_SESSION or DSH_SESSION_ID");
    }
    expect(existsSync(h)).toBe(false);
  });

  it("runs job show preflight before attempting PG connection (rc=2, password masked)", () => {
    const h = join(home, "preflight");
    const r = cli(["job", "show", "--json"], { YGL_HOME: h });
    expect(r.rc, r.raw).toBe(2);
    expect(JSON.parse(r.out).error).toContain("job show needs <id|title>");
    expect(r.raw).not.toContain("secret-pw");
    expect(existsSync(h)).toBe(false);
  });

  it("refuses job write/mutation surfaces and bare job on PG (rc=2 named refusal, zero workspace files)", () => {
    const h = join(home, "refused");
    for (const argv of [
      ["job", "--json"],
      ["job", "add", "t", "--manual", "--json", "--", "echo hi"],
      ["job", "run", "t", "--json"],
      ["job", "tick", "--json"],
      ["job", "enable", "t", "--json"],
      ["job", "disable", "t", "--json"],
      ["job", "retire", "t", "--reason", "old", "--json"],
      ["job", "prune-runs", "--json"],
    ]) {
      const r = cli(argv, { YGL_HOME: h });
      expect(r.rc, argv.join(" ") + ": " + r.raw).toBe(2);
      const err = JSON.parse(r.out).error;
      expect(err).toContain("this command needs the SQLite workspace face");
      expect(err).toContain("job list/show/logs");
      expect(r.raw).not.toContain("secret-pw");
    }
    expect(existsSync(h)).toBe(false);
  });

  it("refuses job list on PG when a SQLite file exists in YGL_HOME (rc=2 fail-closed)", () => {
    const h = join(home, "conflict-sqlite");
    mkdirSync(h, { recursive: true });
    writeFileSync(join(h, "ygl-trees.db"), "");
    const r = cli(["job", "list", "--json"], { YGL_HOME: h });
    expect(r.rc, r.raw).toBe(2);
    expect(JSON.parse(r.out).error).toContain("SQLite file");
  });

  it("routes job list/show/logs into the PG business path (rc=1 unreachable, masked, zero SQLite or binding files)", () => {
    const h = join(home, "pg-conn");
    for (const argv of [
      ["job", "list", "--json"],
      ["job", "list", "--project", "alpha", "--json"],
      ["job", "show", "j1", "--json"],
      ["job", "logs", "--json"],
      ["job", "logs", "--limit", "5", "--json"],
    ]) {
      const r = cli(argv, { YGL_HOME: h });
      expect(r.rc, argv.join(" ") + ": " + r.raw).toBe(1);
      expect(JSON.parse(r.out).error).not.toContain("needs the SQLite workspace face");
      expect(r.raw).not.toContain("secret-pw");
    }
    expect(existsSync(h)).toBe(false);
  });
});
