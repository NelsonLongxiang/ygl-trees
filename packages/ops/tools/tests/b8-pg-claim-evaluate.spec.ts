/**
 * #176 W1: `research claim evaluate` on real PostgreSQL (official migration).
 *
 * Two layers, because the verdict comes from a decision model the CLI loads from
 * the environment:
 *  - through the real CLI with no model configured: the command is past the PG gate,
 *    returns the same JSON on both backends and leaves claim evaluation state untouched;
 *  - in-process with a stubbed `ops.evalClaim` against the same PG target: a
 *    successful verdict lands as one `claim.eval` audit row, and `claim calibration`
 *    (the consumer that already runs on PG) reads the same verdict from both backends.
 * Supply an isolated admin URL; the suite creates/drops its own random database.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { DB } from "../../../core/database/src/db";
import { migrateToPg } from "../src/pgsync";
import { createWorkspaceOrm } from "../../../../apps/cli/src/workspace-orm";
import { AsyncResearchStore } from "../../../research/pipeline/src/async-store";
import { run as runResearch } from "../../../research/pipeline/src/cmds";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");
const adminUrl = process.env.B8_TEST_PG_ADMIN_URL || "";
let dir = "", home = "", sqHome = "", target = "", dbName = "";
let admin: any, client: any;

const cleanEnv = () => {
  const env = { ...process.env };
  for (const key of ["YGL_DB_URL", "YGL_PG_URL", "YGL_PROJECT", "YGL_SESSION", "DSH_SESSION_ID", "NODE_OPTIONS", "AI_GATEWAY_API_KEY"]) delete env[key];
  return env;
};
function cli(args: string[], overrides: Record<string, string> = {}) {
  const withPg = target && overrides.YGL_DB_URL !== "";
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT, encoding: "utf8", timeout: 20000,
    env: { ...cleanEnv(), YGL_HOME: home, YGL_NO_UPDATE_CHECK: "1", YGL_EVAL_OFFLINE: "1", ...(withPg ? { YGL_DB_URL: target } : {}), ...overrides },
  });
  return { rc: r.status, out: r.stdout || "", err: r.stderr || "", text: (r.stdout || "") + (r.stderr || "") };
}
const json = (r: ReturnType<typeof cli>) => { expect(r.rc, r.text).toBe(0); return JSON.parse(r.out); };
const evalEvents = async () => (await client.query("SELECT actor, entity_id, payload FROM events WHERE kind='claim.eval' ORDER BY id")).rows;
const state = async () => (await client.query("SELECT (SELECT COUNT(*)::int AS n FROM events) AS events, (SELECT COUNT(*)::int AS n FROM claim_evidence) AS links, (SELECT json_agg(c ORDER BY id) FROM claims c) AS claims")).rows[0];

/** In-process env shaped like the PG env the CLI builds (bin.ts:1017), with the verdict stubbed. */
async function evaluateInProcess(claimId: string, verdict: any) {
  const orm = createWorkspaceOrm({ dialect: "postgres", url: target });
  const asyncStore = new AsyncResearchStore(target);
  let payload: any, err = "";
  const ctx: any = { json: true, color: false, quiet: false, emitJson: (p: unknown) => { payload = p; }, failJson: (m: string) => { err = m; } };
  const env: any = { ctx, db: null, store: null, asyncStore, orm, pgUrl: target, cordis: { ops: { evalClaim: async () => verdict } } };
  try {
    const rc = await runResearch(env, "claim", ["evaluate", claimId], { flags: { p: "evalp", project: "evalp" }, _: ["research", "claim", "evaluate", claimId] });
    return { rc, payload, err };
  } finally {
    await asyncStore.close();
    await orm.close();
  }
}

describe.skipIf(!adminUrl)("B8 #176 W1 claim evaluate on PG (official migration)", () => {
  beforeAll(async () => {
    const { Client } = require("pg");
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    dir = mkdtempSync(join(ROOT, "tmp/b8-claim-eval-"));
    home = join(dir, "home"); mkdirSync(home, { recursive: true });
    dbName = "b8_claim_eval_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
    admin = new Client({ connectionString: adminUrl }); await admin.connect();
    await admin.query(`CREATE DATABASE "${dbName}"`);
    const u = new URL(adminUrl); u.pathname = "/" + dbName; target = u.toString();
    // The SQLite twin gets the same rows so the offline JSON can be compared field by field.
    sqHome = join(dir, "sq-home"); mkdirSync(sqHome, { recursive: true });
    const seed = new DB(join(sqHome, "ygl-trees.db"), { lock: false });
    try {
      seed.exec("INSERT INTO projects (id,name,question,status,created,updated) VALUES ('p1','evalp','q','active','2026-01-01','2026-01-01')");
      seed.exec("INSERT INTO claims (id,project_id,text,status,confidence,content_hash,created,updated,channel,scope) VALUES ('c_eval','p1','invoice totals reconcile with the ledger','unverified',0.7,'h_eval','2026-01-02','2026-01-02','manual','')");
      seed.exec("INSERT INTO sources (id,project_id,url,title,url_hash,retrieved_at,created) VALUES ('s1','p1','https://example.test/ledger','ledger export','uh1','2026-01-01','2026-01-01')");
      seed.exec("INSERT INTO evidence (id,project_id,source_id,quote,note,created) VALUES ('e1','p1','s1','totals match to the cent','','2026-01-02')");
      seed.exec("INSERT INTO claim_evidence (claim_id,evidence_id,stance) VALUES ('c_eval','e1','supports')");
      seed.exec("INSERT INTO projects (id,name,question,status,created,updated) VALUES ('p2','other','q','active','2026-01-01','2026-01-01')");
      seed.exec("INSERT INTO claims (id,project_id,text,status,confidence,content_hash,created,updated,channel,scope) VALUES ('c_foreign','p2','foreign claim','unverified',0.5,'h_foreign','2026-01-03','2026-01-03','manual','')");
      await migrateToPg(seed, target);
    } finally { seed.close(); }
    const chk = new DB(join(sqHome, "ygl-trees.db"), { lock: false });
    chk.close();
    client = new Client({ connectionString: target }); await client.connect();
    // PG business reads require meta.backend_binding; one PG write command establishes it.
    const bind = cli(["config", "set", "search.limit", "20", "--json"], { YGL_SESSION: "b8-claim-eval" });
    expect(bind.rc, bind.text).toBe(0);
  }, 60000);

  afterAll(async () => {
    await client?.end();
    if (admin) {
      if (dbName) await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await admin.end();
    }
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const PG = { YGL_SESSION: "eval-session", YGL_PROJECT: "evalp" };
  // Built per call: sqHome is assigned in beforeAll, after the describe body runs.
  const sqOpts = () => ({ YGL_DB_URL: "", YGL_HOME: sqHome, YGL_PROJECT: "evalp" });

  it("returns identical offline evaluation receipts without changing business state", async () => {
    const sqliteState = () => {
      const db = new DB(join(sqHome, "ygl-trees.db"), { lock: false });
      try {
        return {
          claims: db.all("SELECT * FROM claims ORDER BY id"),
          evidence: db.all("SELECT * FROM evidence ORDER BY id"),
          links: db.all("SELECT * FROM claim_evidence ORDER BY claim_id, evidence_id"),
          evaluationEvents: db.all("SELECT * FROM events WHERE kind='claim.eval' ORDER BY id"),
        };
      } finally { db.close(); }
    };
    const beforePg = await state();
    const beforeSqlite = sqliteState();
    const args = ["research", "claim", "evaluate", "c_eval", "--json"];
    const pg = json(cli(args, PG));
    const sqlite = json(cli(args, sqOpts()));
    expect(pg).toEqual(sqlite);
    expect(pg).toEqual({
      claim_id: "c_eval", claim_text: "invoice totals reconcile with the ledger",
      current_status: "unverified", current_confidence: "0.7", evidence_count: 1,
      model_confidence: null, model_label: "uncertain",
      reasoning: "决策模型不可用，使用手动置信度",
    });
    expect(await state()).toEqual(beforePg);
    expect(sqliteState()).toEqual(beforeSqlite);
  });

  it("writes nothing when no verdict was produced (no model), and nothing for a foreign or missing claim", async () => {
    const before = await state();
    json(cli(["research", "claim", "evaluate", "c_eval", "--json"], PG));
    expect(await state()).toEqual(before);

    const foreign = cli(["research", "claim", "evaluate", "c_foreign", "--json"], PG);
    expect(foreign.rc, foreign.text).toBe(1);
    expect(JSON.parse(foreign.out).error).toContain("other");
    const missing = cli(["research", "claim", "evaluate", "c_nope", "--json"], PG);
    expect(missing.rc, missing.text).toBe(1);
    expect(JSON.parse(missing.out).error).toContain("claim not found: c_nope");
    expect(await state()).toEqual(before);
    expect(await evalEvents()).toEqual([]);
  });

  async function withSessionEnv<T>(yglSession: string | undefined, dshSession: string | undefined, fn: () => Promise<T>): Promise<T> {
    const prevYgl = process.env.YGL_SESSION;
    const prevDsh = process.env.DSH_SESSION_ID;
    if (yglSession === undefined) delete process.env.YGL_SESSION; else process.env.YGL_SESSION = yglSession;
    if (dshSession === undefined) delete process.env.DSH_SESSION_ID; else process.env.DSH_SESSION_ID = dshSession;
    try {
      return await fn();
    } finally {
      if (prevYgl === undefined) delete process.env.YGL_SESSION; else process.env.YGL_SESSION = prevYgl;
      if (prevDsh === undefined) delete process.env.DSH_SESSION_ID; else process.env.DSH_SESSION_ID = prevDsh;
    }
  }

  it("a successful verdict lands as one claim.eval audit row with the session actor and the SQLite payload", async () => {
    // Set the claim to supported so the calibration consumer below can compare the
    // model grade against an arbitrated human grade.
    const verdict = { ok: true, confidence_score: 4, confidence_label: "A", reasoning: "stubbed verdict" };
    await withSessionEnv("eval-session", undefined, async () => {
      const r = await evaluateInProcess("c_eval", verdict);
      expect(r.err).toBe("");
      expect(r.rc).toBe(0);
      expect(r.payload).toMatchObject({ model_confidence: 4, model_label: "A", evidence_count: 1 });
    });

    const rows = await evalEvents();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ entity_id: "c_eval", actor: "eval-session" });
    expect(JSON.parse(rows[0].payload)).toMatchObject({
      model_confidence: 4, label: "A", mode: "manual",
      human_status: "unverified", human_confidence: "0.7", evidence_count: 1, via: "flag",
    });
  });

  it("claim calibration, the consumer, reads that verdict from PG like SQLite reads its own", () => {
    // calibration compares the model grade with the claim CURRENT arbitration, so both
    // backends arbitrate the claim through the real `claim resolve` command first.
    json(cli(["research", "claim", "resolve", "c_eval", "--as", "supported", "-p", "evalp", "--json"], PG));
    json(cli(["research", "claim", "resolve", "c_eval", "--as", "supported", "-p", "evalp", "--json"], sqOpts()));
    // The SQLite twin cannot produce a verdict without a model, so give it the
    // identical audit row the PG evaluate path wrote above.
    const sq = new DB(join(sqHome, "ygl-trees.db"), { lock: false });
    try {
      const auditPayload = JSON.stringify({ model_confidence: 4, label: "A", mode: "manual", human_status: "unverified", human_confidence: "0.7", evidence_count: 1 });
      sq.run("INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload,level) VALUES(?,?,?,?,?,?,?,?)",
        ["ev_sq", "2026-03-01T00:00:00.000Z", "eval-session", "claim.eval", "claim", "c_eval", auditPayload, "info"]);
    } finally { sq.close(); }
    const pgCal = json(cli(["research", "claim", "calibration", "--json"], PG));
    const sqCal = json(cli(["research", "claim", "calibration", "--json"], sqOpts()));
    expect(pgCal).toEqual(sqCal);
    expect(pgCal).toMatchObject({ evaluated: 1, comparable: 1, model_lower_1plus: 0, share_pct: 0 });
    expect(pgCal.rows[0]).toMatchObject({ claim: "c_eval", model: "A(4)", human: "supported", gap: "同档", mode: "manual" });
  });

  it("a failed verdict is not recorded, and a missing session is refused by the PG write guard", async () => {
    const before = (await evalEvents()).length;
    const offline = { ok: false, confidence_score: null, confidence_label: "uncertain", reasoning: "no model" };
    await withSessionEnv("eval-session", undefined, async () => {
      const r = await evaluateInProcess("c_eval", offline);
      expect(r.rc).toBe(0);
      expect(r.payload.model_confidence).toBeNull();
    });
    expect((await evalEvents()).length).toBe(before);

    // Clear BOTH YGL_SESSION and DSH_SESSION_ID so an ambient DSH host shell cannot satisfy the PG write guard.
    await withSessionEnv(undefined, undefined, async () => {
      const r = await evaluateInProcess("c_eval", { ok: true, confidence_score: 4, confidence_label: "A", reasoning: "x" });
      expect(r.rc).toBe(1);
      expect(String(r.err)).toContain("YGL_SESSION");
    });
    expect((await evalEvents()).length).toBe(before);
  });
});