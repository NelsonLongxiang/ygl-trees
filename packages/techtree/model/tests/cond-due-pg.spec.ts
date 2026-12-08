/**
 * #176 W1-T6: Read-only cross-tree `node cond --due [--days N]` on PG.
 * Covers:
 *  - AsyncTreeStore.dueEvalConditions() dual-dialect parity (SQLite vs PG AsyncDb mock with COLLATE "C" SQL pin)
 *  - runWith() end-to-end PG & SQLite output equivalence (JSON + human text, overdue / in-window / out-of-window / non-eval / choice / score)
 *  - preflight rc=2 validation (--due=<val>, extra positional, negative/non-numeric/blank --days, --due --eval on PG)
 *  - CLI bundle surface: opened PG path reaches PG with zero local files created; invalid args stay rc=2 before connecting
 */
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DB } from "../../../core/database/src/db";
import { TreeStore } from "../src/index";
import { AsyncTreeStore } from "../src/async-store";
import { runWith, preflightCondDue, projectDueEvalConditions } from "../src/cmds";
import { packEvalChoiceSpec, packEvalScoreSpec } from "../../eval/src/eval";

const REPO = resolve(__dirname, "../../../..");
const BIN = resolve(REPO, "dist/bundle/bin.cjs");

function seedMultiTreeDb(db: DB) {
  const ts = new TreeStore(db);
  const now = "2026-12-08T00:00:00Z";
  db.run("INSERT INTO trees(id, name, note, created) VALUES(?,?,?,?)", ["t-beta", "beta-tree", "", now]);
  db.run("INSERT INTO trees(id, name, note, created) VALUES(?,?,?,?)", ["t-alpha", "Alpha-tree", "", now]);
  db.run("INSERT INTO nodes(id, tree_id, key, name, kind, tier, cost, cost_unit, payload, tags, created) VALUES(?,?,?,?,?,?,?,?,?,?,?)", ["n-beta", "t-beta", "n2", "Beta Node", "tech", 0, 0, "", "", "", now]);
  db.run("INSERT INTO nodes(id, tree_id, key, name, kind, tier, cost, cost_unit, payload, tags, created) VALUES(?,?,?,?,?,?,?,?,?,?,?)", ["n-alpha", "t-alpha", "n1", "Alpha Node", "tech", 0, 0, "", "", "", now]);

  const addCond = (id: string, nodeId: string, name: string, op: string, value: string) =>
    db.run(
      "INSERT INTO node_conditions(id, node_id, name, kind, expr, op, value, required, effect, weight, note, created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      [id, nodeId, name, "flag", "", op, value, 1, "gate", 1, "", now],
    );

  // 1) Overdue boolean eval
  addCond("c-3", "n-beta", "overdue_bool", "eval", "截止 2000-01-31 是否验收？");
  // 2) Same-deadline choice eval in Alpha-tree (tests COLLATE "C" tie-breaking: 'Alpha-tree' < 'beta-tree')
  addCond("c-1", "n-alpha", "overdue_choice", "eval-choice", packEvalChoiceSpec("截止 2000-01-31 选哪项？", { A: "甲", B: "乙" }, "A"));
  // 3) Score eval due far in future (excluded under default 7-day window)
  addCond("c-2", "n-alpha", "far_score", "eval-score", packEvalScoreSpec("截止 2099-12-31 达标分数？", ["低", "中", "高"], 1));
  // 4) Non-eval numeric condition with a date in value (must be excluded by `op LIKE 'eval%'`)
  addCond("c-4", "n-alpha", "non_eval_date", "gte", "2000-01-31");
  // 5) Eval without YYYY-MM-DD deadline (ignored by projection)
  addCond("c-5", "n-beta", "no_deadline_eval", "eval", "是否无日期？");
  return { ts };
}

function makePgAdapterBackedBySqlite(db: DB) {
  const seenSql: string[] = [];
  const pgAdb: any = {
    dialect: "pg",
    async all(sql: string, params: unknown[] = []) {
      seenSql.push(sql);
      // Translate PG COLLATE "C" to SQLite binary order for deterministic offline parity verification
      const sqliteSql = sql.replace(/\s+COLLATE\s+"C"/g, "");
      return db.all(sqliteSql, params as any[]);
    },
    async get(sql: string, params: unknown[] = []) {
      seenSql.push(sql);
      const sqliteSql = sql.replace(/\s+COLLATE\s+"C"/g, "");
      return db.get(sqliteSql, params as any[]) ?? null;
    },
  };
  return { pgAdb, seenSql };
}

async function captureRunWith(fn: () => Promise<number>) {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a: any[]) => { outLines.push(a.map(String).join(" ")); };
  console.error = (...a: any[]) => { errLines.push(a.map(String).join(" ")); };
  try {
    const rc = await fn();
    return { rc, out: outLines.join("\n"), err: errLines.join("\n") };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

describe("#176 W1-T6 node cond --due on PG", () => {
  it("AsyncTreeStore.dueEvalConditions uses PG COLLATE \"C\" cross-tree query and matches SQLite rows identically", async () => {
    const db = new DB(":memory:", { lock: false });
    try {
      seedMultiTreeDb(db);
      const { pgAdb, seenSql } = makePgAdapterBackedBySqlite(db);
      const pgTrees = new AsyncTreeStore(null as any, pgAdb);
      const sqTrees = new AsyncTreeStore(db);

      const pgRows = await pgTrees.dueEvalConditions();
      const sqRows = await sqTrees.dueEvalConditions();
      expect(pgRows).toEqual(sqRows);
      expect(pgRows.map((r: any) => `${r.tree}/${r.node_key}/${r.name}`)).toEqual([
        "Alpha-tree/n1/overdue_choice",
        "Alpha-tree/n1/far_score",
        "beta-tree/n2/overdue_bool",
        "beta-tree/n2/no_deadline_eval",
      ]);
      // Pin PG SQL: read-only SELECT with eval% filter and COLLATE "C" deterministic order
      expect(seenSql).toHaveLength(1);
      expect(seenSql[0]).toMatch(/WHERE nc\.op LIKE 'eval%'/);
      expect(seenSql[0]).toMatch(/ORDER BY t\.name COLLATE "C", n\.key COLLATE "C", nc\.id COLLATE "C"/);

      const now = Date.parse("2026-12-08T00:00:00Z");
      const projected = projectDueEvalConditions(pgRows, 7, now);
      expect(projected.map((d) => ({ tree: d.tree, name: d.name, op: d.op, deadline: d.deadline }))).toEqual([
        { tree: "Alpha-tree", name: "overdue_choice", op: "eval-choice", deadline: "2000-01-31" },
        { tree: "beta-tree", name: "overdue_bool", op: "eval", deadline: "2000-01-31" },
      ]);
      // Far future condition is excluded under 7-day window, included only under huge window
      expect(projectDueEvalConditions(pgRows, 7, now).some((d) => d.name === "far_score")).toBe(false);
      expect(projectDueEvalConditions(pgRows, 40000, now).some((d) => d.name === "far_score")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("runWith(PG) emits identical JSON and human output to runWith(SQLite) without touching db.all in PG mode", async () => {
    const db = new DB(":memory:", { lock: false });
    try {
      seedMultiTreeDb(db);
      const { pgAdb } = makePgAdapterBackedBySqlite(db);
      const pgTrees = new AsyncTreeStore(null as any, pgAdb);
      const sqTrees = new AsyncTreeStore(db);

      const pgEnv: any = { group: "node", ctx: { json: true, color: false, quiet: false }, db: null, home: "/nonexistent-ro", pgUrl: "postgres://u:p@127.0.0.1:5432/ygl" };
      const sqEnv: any = { group: "node", ctx: { json: true, color: false, quiet: false }, db, home: "/nonexistent-ro" };

      const pgJson = await captureRunWith(() => runWith(pgEnv, pgTrees, "cond", [], { _: ["node", "cond"], flags: { due: true, days: "7", json: true } }));
      const sqJson = await captureRunWith(() => runWith(sqEnv, sqTrees, "cond", [], { _: ["node", "cond"], flags: { due: true, days: "7", json: true } }));
      expect(pgJson.rc).toBe(0);
      expect(sqJson.rc).toBe(0);
      expect(JSON.parse(pgJson.out)).toEqual(JSON.parse(sqJson.out));

      // Human text output also matches
      const pgTxt = await captureRunWith(() => runWith({ ...pgEnv, ctx: { json: false, color: false, quiet: false } }, pgTrees, "cond", [], { _: ["node", "cond"], flags: { due: true, days: "7" } }));
      const sqTxt = await captureRunWith(() => runWith({ ...sqEnv, ctx: { json: false, color: false, quiet: false } }, sqTrees, "cond", [], { _: ["node", "cond"], flags: { due: true, days: "7" } }));
      expect(pgTxt.rc).toBe(0);
      expect(sqTxt.rc).toBe(0);
      expect(pgTxt.out).toEqual(sqTxt.out);

      // PG mode refuses --due --eval with rc=2 even if called directly via runWith
      const pgEval = await captureRunWith(() => runWith(pgEnv, pgTrees, "cond", [], { _: ["node", "cond"], flags: { due: true, eval: true, json: true } }));
      expect(pgEval.rc).toBe(2);
    } finally {
      db.close();
    }
  });

  it("preflightCondDue rejects non-boolean --due, positional args, and invalid/negative --days", () => {
    expect(preflightCondDue([], { due: true })).toBeNull();
    expect(preflightCondDue([], { due: true, days: "0" })).toBeNull();
    expect(preflightCondDue([], { due: true, days: "14" })).toBeNull();
    expect(preflightCondDue([], { due: "yes" })).toMatch(/boolean flag/);
    expect(preflightCondDue(["add", "k"], { due: true })).toMatch(/no positional arguments/);
    expect(preflightCondDue([], { due: true, days: true })).toMatch(/non-negative number/);
    expect(preflightCondDue([], { due: true, days: "" })).toMatch(/non-negative number/);
    expect(preflightCondDue([], { due: true, days: "abc" })).toMatch(/non-negative number/);
    expect(preflightCondDue([], { due: true, days: "-1" })).toMatch(/non-negative number/);
  });

  it("preflightCondDue is enforced on PG (rc=2) while SQLite preserves legacy rc=0 compatibility", async () => {
    const db = new DB(":memory:", { lock: false });
    try {
      seedMultiTreeDb(db);
      const { pgAdb } = makePgAdapterBackedBySqlite(db);
      const pgTrees = new AsyncTreeStore(null as any, pgAdb);
      const sqTrees = new AsyncTreeStore(db);
      const pgEnv: any = { group: "node", ctx: { json: true, color: false, quiet: false }, db: null, home: "/nonexistent-ro", pgUrl: "postgres://u:p@127.0.0.1:5432/ygl" };
      const sqEnv: any = { group: "node", ctx: { json: true, color: false, quiet: false }, db, home: "/nonexistent-ro" };

      const legacyCases: Array<{ label: string; rest: string[]; flags: Record<string, unknown> }> = [
        { label: "--days -1", rest: [], flags: { due: true, days: "-1", json: true } },
        { label: "--days abc", rest: [], flags: { due: true, days: "abc", json: true } },
        { label: "--days (bare boolean)", rest: [], flags: { due: true, days: true, json: true } },
        { label: "positional k", rest: ["k"], flags: { due: true, json: true } },
      ];
      for (const c of legacyCases) {
        const sqRes = await captureRunWith(() => runWith(sqEnv, sqTrees, "cond", c.rest, { _: ["node", "cond", ...c.rest], flags: c.flags }));
        expect(sqRes.rc, `SQLite ${c.label}`).toBe(0);
        const pgRes = await captureRunWith(() => runWith(pgEnv, pgTrees, "cond", c.rest, { _: ["node", "cond", ...c.rest], flags: c.flags }));
        expect(pgRes.rc, `PG ${c.label}`).toBe(2);
      }
    } finally {
      db.close();
    }
  });

  it.skipIf(!existsSync(BIN))("CLI bundle PG gate: bad --due/--days/--eval stay rc=2 before connecting; valid --due reaches PG without writing local files", () => {
    const home = mkdtempSync(join(tmpdir(), "ygl-cond-due-pg-cli-"));
    try {
      const env = { ...process.env, YGL_HOME: home, YGL_DB_URL: "postgres://secretu:secretp@127.0.0.1:1/ygl", YGL_SESSION: "due-test", YGL_NO_UPDATE_CHECK: "1" };
      const badCases: string[][] = [
        ["node", "cond", "--due", "--eval", "--json"],
        ["node", "cond", "--due", "extra", "--json"],
        ["node", "cond", "add", "k", "--due", "--json"],
        ["node", "cond", "--due", "--days", "-1", "--json"],
        ["node", "cond", "--due", "--days", "abc", "--json"],
        ["node", "cond", "--due", "--days", "--json"],
      ];
      for (const argv of badCases) {
        const r = spawnSync(process.execPath, [BIN, ...argv], { env, encoding: "utf8", timeout: 30000 });
        expect(r.status, argv.join(" ") + " => " + r.stdout + r.stderr).toBe(2);
        expect(r.stdout + r.stderr).not.toMatch(/secretu|secretp/);
      }

      // Valid read-only --due --days 7 enters PG path (rc=1 masked failure on closed port, NOT rc=2 refusal) and leaves home completely empty
      const rOk = spawnSync(process.execPath, [BIN, "node", "cond", "--due", "--days", "7", "--json"], { env, encoding: "utf8", timeout: 30000 });
      expect(rOk.status, rOk.stdout + rOk.stderr).toBe(1);
      expect(JSON.parse(rOk.stdout).error).not.toMatch(/needs the SQLite workspace face/);
      expect(rOk.stdout + rOk.stderr).not.toMatch(/secretu|secretp/);
      expect(readdirSync(home)).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 60_000);
});
