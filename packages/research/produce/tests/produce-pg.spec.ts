/**
 * #176 W1-P1: PG read-path parity & CLI boot gates for `produce list` and `produce show`
 * (read projections over outline/section/report/spec/design artifacts; write verbs stay rc2 on PG).
 *
 * Exercises the real `PgAsyncDb` (`?` -> `$n` translation) + `AsyncResearchStore` + `produce-cmds.run`
 * against a dialect-checked PG driver stub backed by the exact same seeded dataset as SQLite, plus
 * real `dist/bundle/bin.cjs` offline CLI boot gates.
 * Real-PG CLI acceptance runs in `packages/ops/tools/tests/b8-pg-produce.spec.ts` (G7).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DB } from "../../../core/database/src/db";
import { PgAsyncDb } from "../../../core/database/src/asyncdb";
import { AsyncResearchStore } from "../../pipeline/src/async-store";
import { Store } from "../../pipeline/src/reads";
import { run as produceRun } from "../src/produce-cmds";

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
 * - returns `size` and `version` as strings to verify numeric coercion parity
 */
function makePgAsyncStore(
  db: DB,
  opts: { failWith?: (sql: string) => Error | null } = {},
): { pgDb: PgAsyncDb; asyncStore: AsyncResearchStore; executed: Array<{ sql: string; params: unknown[] }> } {
  const executed: Array<{ sql: string; params: unknown[] }> = [];
  const pgDb = new PgAsyncDb("postgres://produser:topsecret-pw@127.0.0.1:5432/ygl", () => ({
    async connect() {},
    async end() {},
    async query(sql: string, params: unknown[] = []) {
      executed.push({ sql, params });
      const err = opts.failWith?.(sql);
      if (err) throw err;
      if (sql.includes("?")) throw new Error("raw `?` placeholder leaked to PG driver: " + sql);
      if (/\browid\b/i.test(sql)) throw new Error("SQLite-only rowid used on PG path: " + sql);
      const orderedParams: unknown[] = [];
      const sqliteSql = sql.replace(/\$(\d+)/g, (_m, n) => {
        orderedParams.push(params[Number(n) - 1]);
        return "?";
      });
      const rows = (db.all(sqliteSql, orderedParams) as Array<Record<string, any>>).map((row) => {
        const copy: Record<string, any> = { ...row };
        if (Object.prototype.hasOwnProperty.call(copy, "size")) copy.size = String(copy.size);
        if (Object.prototype.hasOwnProperty.call(copy, "version")) copy.version = String(copy.version);
        return copy;
      });
      return { rows };
    },
  }));
  return { pgDb, asyncStore: new AsyncResearchStore(pgDb), executed };
}

function seedProduceFixture(db: DB) {
  const t1 = "2026-11-01T10:00:00.000Z";
  const t2 = "2026-11-02T10:00:00.000Z";
  const t3 = "2026-11-03T10:00:00.000Z";

  db.run("INSERT INTO projects(id,name,status,created,updated) VALUES(?,?,?,?,?)", ["p-alpha", "alpha", "active", t1, t1]);
  db.run("INSERT INTO projects(id,name,status,created,updated) VALUES(?,?,?,?,?)", ["p-beta", "beta", "active", t1, t1]);
  db.run("INSERT INTO projects(id,name,status,created,updated) VALUES(?,?,?,?,?)", ["p-arch", "old-arch", "archived", t1, t1]);
  db.run("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)", ["current_project@w1-p1-sess", "alpha"]);

  // Deterministic tiebreaker: art-sec-a and art-sec-b share exact same `created` timestamp (t2)
  const artifacts = [
    { id: "art-out-1", project_id: "p-alpha", kind: "outline", title: "alpha outline", format: "markdown", content: "# alpha\n## 结论要点\n1. [已证实] PG 读路径一致", version: 1, created: t1, updated: "", meta: "" },
    { id: "art-sec-b", project_id: "p-alpha", kind: "section", title: "架构背景", format: "markdown", content: "正文内容 B（第二版）", version: 2, created: t2, updated: t2, meta: "" },
    { id: "art-sec-a", project_id: "p-alpha", kind: "section", title: "架构背景", format: "markdown", content: "正文内容 A（第一版）", version: 1, created: t2, updated: "", meta: "" },
    { id: "art-rep-1", project_id: "p-alpha", kind: "report", title: "alpha report", format: "markdown", content: "# alpha\n## 摘要\n共 2 条断言", version: 1, created: t3, updated: "", meta: "" },
    { id: "art-des-1", project_id: "p-alpha", kind: "design", title: "PG Read ADR", format: "markdown", content: "## Context\nRead-only projection.", version: 1, created: t3, updated: "", meta: JSON.stringify({ design_type: "decision" }) },
    { id: "art-beta-1", project_id: "p-beta", kind: "report", title: "beta report", format: "markdown", content: "# beta\nOnly in beta.", version: 1, created: t1, updated: "", meta: "" },
    { id: "art-arch-1", project_id: "p-arch", kind: "outline", title: "archived outline", format: "markdown", content: "# archived", version: 1, created: t1, updated: "", meta: "" },
  ];
  for (const a of artifacts) {
    db.run(
      "INSERT INTO artifacts(id,project_id,kind,title,format,content,version,created,updated,meta) VALUES(?,?,?,?,?,?,?,?,?,?)",
      [a.id, a.project_id, a.kind, a.title, a.format, a.content, a.version, a.created, a.updated, a.meta],
    );
  }
}

describe("#176 W1-P1: produce PG read paths (real PgAsyncDb parity)", () => {
  let dir = "";
  let db!: DB;
  let prevSession: string | undefined;

  beforeAll(() => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    dir = mkdtempSync(join(ROOT, "tmp/produce-pg-unit-"));
    prevSession = process.env.YGL_SESSION;
    process.env.YGL_SESSION = "w1-p1-sess";
    db = new DB(join(dir, "fixture.db"), { lock: false });
    seedProduceFixture(db);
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
    failWith?: (sql: string) => Error | null,
  ): Promise<Captured & { executed: Array<{ sql: string; params: unknown[] }> }> {
    const cap = makeCtx(asJson);
    const args = { _: ["produce", action, ...rest], flags };
    if (backend === "sqlite") {
      try {
        const env: any = { ctx: cap.ctx, db, store: new Store(db), asyncStore: new AsyncResearchStore(db), args, home: dir, group: "produce" };
        const rc = await produceRun(env, action, rest, args);
        return { rc, ...cap.read(), executed: [] };
      } finally {
        cap.restore();
      }
    }
    const { pgDb, asyncStore, executed } = makePgAsyncStore(db, { failWith });
    try {
      const env: any = {
        ctx: cap.ctx, db: null, store: null, pgUrl: "postgres://produser:topsecret-pw@127.0.0.1:5432/ygl",
        asyncStore, args, home: dir, group: "produce",
      };
      const rc = await produceRun(env, action, rest, args);
      return { rc, ...cap.read(), executed };
    } finally {
      cap.restore();
      await pgDb.close();
    }
  }

  it("produce list: JSON + human text parity across outline/section/report/design, tiebreaker order, numeric size/version, and -p scoping", async () => {
    for (const flags of [{}, { p: "alpha" }, { p: "beta" }]) {
      for (const asJson of [true, false]) {
        const sq = await invoke("sqlite", "list", [], flags, asJson);
        const pg = await invoke("pg", "list", [], flags, asJson);
        expect(sq.rc).toBe(0);
        expect(pg.rc).toBe(0);
        if (asJson) expect(pg.json).toEqual(sq.json);
        else {
          expect(pg.out.length).toBeGreaterThan(20);
          expect(pg.out).toBe(sq.out);
        }
      }
    }

    const pgAlpha = await invoke("pg", "list", [], { p: "alpha" }, true);
    expect(pgAlpha.json.map((r: any) => [r.id, r.kind, r.version])).toEqual([
      ["art-out-1", "outline", 1],
      ["art-sec-a", "section", 1],
      ["art-sec-b", "section", 2],
      ["art-des-1", "design", 1],
      ["art-rep-1", "report", 1],
    ]);
    for (const r of pgAlpha.json) {
      expect(typeof r.size).toBe("number");
      expect(typeof r.version).toBe("number");
      expect(r.size).toBeGreaterThan(0);
    }
    expect(pgAlpha.executed.length).toBeGreaterThan(0);
  });

  it("produce show: JSON + human text parity for outline/section/report/design artifacts", async () => {
    for (const id of ["art-out-1", "art-sec-b", "art-rep-1", "art-des-1"]) {
      for (const asJson of [true, false]) {
        const sq = await invoke("sqlite", "show", [id], { p: "alpha" }, asJson);
        const pg = await invoke("pg", "show", [id], { p: "alpha" }, asJson);
        expect(sq.rc).toBe(0);
        expect(pg.rc).toBe(0);
        if (asJson) expect(pg.json).toEqual(sq.json);
        else {
          expect(pg.out).toContain(pg.rc === 0 ? "v" : "");
          expect(pg.out).toBe(sq.out);
        }
      }
    }

    const pgBeta = await invoke("pg", "show", ["art-beta-1"], { p: "beta" }, true);
    expect(pgBeta.rc).toBe(0);
    expect(pgBeta.json).toMatchObject({ id: "art-beta-1", project_id: "p-beta", kind: "report", version: 1 });
  });

  it("produce show: cross-project owner hint, missing id (rc1), and missing arg (rc2) match SQLite exactly", async () => {
    const sqCross = await invoke("sqlite", "show", ["art-beta-1"], { p: "alpha" }, true);
    const pgCross = await invoke("pg", "show", ["art-beta-1"], { p: "alpha" }, true);
    expect(sqCross.rc).toBe(1);
    expect(pgCross.rc).toBe(1);
    expect(pgCross.err).toBe(sqCross.err);
    expect(pgCross.err).toContain("belongs to project 'beta' — use -p beta");

    const sqMiss = await invoke("sqlite", "show", ["art-missing"], { p: "alpha" }, true);
    const pgMiss = await invoke("pg", "show", ["art-missing"], { p: "alpha" }, true);
    expect(sqMiss.rc).toBe(1);
    expect(pgMiss.rc).toBe(1);
    expect(pgMiss.err).toBe(sqMiss.err);

    expect((await invoke("pg", "show", [], { p: "alpha" }, true)).rc).toBe(2);
  });

  it("project gates: archived project (rc1), unknown project (rc1), and ambiguous selection (rc2) match SQLite", async () => {
    const sqArch = await invoke("sqlite", "list", [], { p: "old-arch" }, true);
    const pgArch = await invoke("pg", "list", [], { p: "old-arch" }, true);
    expect(sqArch.rc).toBe(1);
    expect(pgArch.rc).toBe(1);
    expect(pgArch.err).toBe(sqArch.err);
    expect(pgArch.err).toContain("archived");

    const sqUnknown = await invoke("sqlite", "list", [], { p: "no-such-proj" }, true);
    const pgUnknown = await invoke("pg", "list", [], { p: "no-such-proj" }, true);
    expect(sqUnknown.rc).toBe(1);
    expect(pgUnknown.rc).toBe(1);
    expect(pgUnknown.err).toBe(sqUnknown.err);

    // Switch session to one with no current_project@<sid> so multi-project workspace is ambiguous -> rc2
    const saved = process.env.YGL_SESSION;
    process.env.YGL_SESSION = "unselected-sess";
    try {
      const pgAmb = await invoke("pg", "list", [], {}, true);
      expect(pgAmb.rc).toBe(2);
      expect(pgAmb.err).toContain("no unambiguous project selected");
    } finally {
      process.env.YGL_SESSION = saved;
    }
  });

  it("PG query failures are masked by pgFailure() across project resolution, list, and show (never leak credentials)", async () => {
    const secretErr = new Error("FATAL: password failed for postgres://produser:topsecret-pw@127.0.0.1:5432/ygl");
    // Fail during project lookup
    const rProj = await invoke("pg", "list", [], { p: "alpha" }, true, (sql) => (sql.includes("FROM projects") ? secretErr : null));
    expect(rProj.rc).toBe(1);
    expect(rProj.err).not.toContain("topsecret-pw");
    expect(rProj.err).toMatch(/PG/i);

    // Fail during artifact list query
    const rList = await invoke("pg", "list", [], { p: "alpha" }, true, (sql) => (sql.includes("FROM artifacts") ? secretErr : null));
    expect(rList.rc).toBe(1);
    expect(rList.err).not.toContain("topsecret-pw");
    expect(rList.err).toMatch(/PG/i);

    // Fail during artifact show query
    const rShow = await invoke("pg", "show", ["art-out-1"], { p: "alpha" }, true, (sql) => (sql.includes("FROM artifacts") ? secretErr : null));
    expect(rShow.rc).toBe(1);
    expect(rShow.err).not.toContain("topsecret-pw");
    expect(rShow.err).toMatch(/PG/i);
  });
});

describe.skipIf(!HAS_BIN)("#176 W1-P1: produce PG CLI boot, preflight, and refusal gates (real bundle)", () => {
  let home = "";

  function cli(args: string[], extra: Record<string, string> = {}) {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const k of ["YGL_DB_URL", "YGL_PG_URL", "YGL_PROJECT", "YGL_SESSION", "DSH_SESSION_ID", "NODE_OPTIONS"]) delete env[k];
    const r = spawnSync(process.execPath, [BIN, ...args], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 30_000,
      env: { ...env, YGL_HOME: home, YGL_DB_URL: UNREACHABLE_PG, YGL_SESSION: "w1-p1-cli", YGL_NO_UPDATE_CHECK: "1", ...extra },
    });
    return { rc: r.status ?? -1, out: r.stdout || "", err: r.stderr || "", raw: (r.stdout || "") + (r.stderr || "") };
  }

  beforeAll(() => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    home = mkdtempSync(join(ROOT, "tmp/produce-pg-boot-"));
  });

  afterAll(() => {
    if (home) rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("refuses produce list/show without YGL_SESSION/DSH_SESSION_ID (rc=2, zero workspace files)", () => {
    const h = join(home, "no-sess");
    for (const argv of [["produce", "list", "--json"], ["produce", "show", "a1", "--json"]]) {
      const r = cli(argv, { YGL_HOME: h, YGL_SESSION: "", DSH_SESSION_ID: "" });
      expect(r.rc, argv.join(" ") + ": " + r.raw).toBe(2);
      expect(JSON.parse(r.out).error).toContain("YGL_SESSION or DSH_SESSION_ID");
    }
    expect(existsSync(h)).toBe(false);
  });

  it("preflights produce show missing <artifactId> before PG connection (rc=2, password masked)", () => {
    const h = join(home, "preflight");
    const r = cli(["produce", "show", "--json"], { YGL_HOME: h });
    expect(r.rc, r.raw).toBe(2);
    expect(JSON.parse(r.out).error).toContain("produce show <artifactId>");
    expect(r.raw).not.toContain("secret-pw");
    expect(existsSync(h)).toBe(false);
  });

  it("refuses outline/report and bare produce on PG (rc=2 named refusal, zero workspace files)", () => {
    // #176 W1-P3: outline/report still need the SQLite aggregate reads, so the gate keeps them out.
    const h = join(home, "refused");
    for (const argv of [
      ["produce", "--json"],
      ["produce", "outline", "--json"],
      ["produce", "report", "--json"],
    ]) {
      const r = cli(argv, { YGL_HOME: h });
      expect(r.rc, argv.join(" ") + ": " + r.raw).toBe(2);
      const err = JSON.parse(r.out).error;
      expect(err).toContain("this command needs the SQLite workspace face");
      expect(err).toContain("produce list/show/section/spec/design/export");
      expect(r.raw).not.toContain("secret-pw");
    }
    expect(existsSync(h)).toBe(false);
  });

  it("routes produce section/spec/design/export past the gate on PG (reach the connection, never SQLite)", () => {
    // #176 W1-P2: these four are PG business writes now. Against an unreachable target they get
    // as far as the connection and fail masked with rc 1; no SQLite or binding file is created.
    const h = join(home, "routed");
    for (const argv of [
      ["produce", "section", "s1", "--body", "hi", "--json"],
      ["produce", "spec", "s1", "--body", "hi", "--json"],
      ["produce", "design", "d1", "--body", "hi", "--design-type", "arch", "--json"],
      ["produce", "export", "a1", "--json"],
    ]) {
      const r = cli(argv, { YGL_HOME: h });
      expect(r.rc, argv.join(" ") + ": " + r.raw).toBe(1);
      expect(r.out, argv.join(" ")).toContain("PG operation failed"); // masked by pgFailure()
      expect(r.raw, argv.join(" ")).not.toContain("secret-pw"); // the real password never reaches the output
      expect(r.raw, argv.join(" ")).not.toMatch(/postgres:\/\//);
      expect(JSON.parse(r.out).error, argv.join(" ")).not.toContain("SQLite workspace face");
    }
    expect(existsSync(h)).toBe(false);
  });

  it("refuses produce list on PG when a SQLite file exists in YGL_HOME (rc=2 fail-closed)", () => {
    const h = join(home, "conflict-sqlite");
    mkdirSync(h, { recursive: true });
    writeFileSync(join(h, "ygl-trees.db"), "");
    const r = cli(["produce", "list", "--json"], { YGL_HOME: h });
    expect(r.rc, r.raw).toBe(2);
    expect(JSON.parse(r.out).error).toContain("SQLite file");
  });

  it("routes produce list/show into the PG business path (rc=1 unreachable, masked, zero SQLite or binding files)", () => {
    const h = join(home, "pg-conn");
    for (const argv of [
      ["produce", "list", "--json"],
      ["produce", "list", "-p", "alpha", "--json"],
      ["produce", "show", "art-1", "-p", "alpha", "--json"],
    ]) {
      const r = cli(argv, { YGL_HOME: h });
      expect(r.rc, argv.join(" ") + ": " + r.raw).toBe(1);
      expect(JSON.parse(r.out).error).not.toContain("needs the SQLite workspace face");
      expect(r.raw).not.toContain("secret-pw");
    }
    expect(existsSync(h)).toBe(false);
  });
});
