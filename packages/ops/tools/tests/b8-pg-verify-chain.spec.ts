/**
 * #518 S7 (`verify chain`) real-PostgreSQL acceptance suite (`B8_TEST_PG_ADMIN_URL`):
 *  - Refuses all construction steps (`submit`, `prepare`, `tree-prepare`) on PG (`rc=2`)
 *  - Bridges frozen specs from SQLite construction home via `export-portable` / `import-portable`
 *  - Executes `verify chain` (`import-portable -> run`) against real PG with zero SQLite residue,
 *    persisting immutable receipts in PG `command_receipts` (`backend='postgres'`,
 *    `contract_id='ygl-workflow/1'`, `namespace='verify.chain'`, fail-closed `pg:` scope)
 *  - Re-runs with `--resume` reading persisted receipts back from PG without re-executing steps
 *  - Mutates snapshot input -> `--resume` re-executes `run` with FAIL verdict, preserves the
 *    original PASS receipt row verbatim alongside the new FAIL receipt row, atomically writes
 *    `verifier_runs` and degrades the PG `verifier_instances` row from `graduated` to `stale`.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { DB } from "../../../core/database/src/db";
import { pgTargetHash } from "../../../core/database/src/pg-workspace";
import { migrateToPg } from "../src/pgsync";
import { WORKFLOW_FORMAT } from "../src/verify-chain";
import { assertNoPgPassword } from "./fixtures/pg-output-guard";

const REPO = resolve(__dirname, "../../../..");
const BIN = join(REPO, "dist/bundle/bin.cjs");
const adminUrl = process.env.B8_TEST_PG_ADMIN_URL || "";

let root = "";
let admin: any;
const dbs: string[] = [];

async function newDb(tag: string): Promise<string> {
  const name = "s7chain_" + tag + "_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
  await admin.query(`CREATE DATABASE "${name}"`);
  dbs.push(name);
  const u = new URL(adminUrl);
  u.pathname = "/" + name;
  return u.toString();
}

async function withClient<T>(url: string, fn: (c: any) => Promise<T>): Promise<T> {
  const { Client } = require("pg");
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

async function seedMigratedPg(tag: string): Promise<string> {
  const url = await newDb(tag);
  const seed = new DB(join(root, `${tag}.sqlite`), { managed: true });
  try {
    await migrateToPg(seed, url);
  } finally {
    seed.closeStrict();
  }
  await withClient(url, (c) =>
    c.query(
      `INSERT INTO meta(key,value) VALUES('backend_binding',$1) ON CONFLICT (key) DO UPDATE SET value=excluded.value`,
      [JSON.stringify({ mode: "pg", url_hash: pgTargetHash(url) })],
    ),
  );
  return url;
}

function cli(url: string | null, home: string, args: string[], expectedRc?: number, session = "s7-chain-pg") {
  const p = spawnSync(process.execPath, [BIN, ...args, "--json"], {
    cwd: REPO,
    encoding: "utf8",
    timeout: 60000,
    env: {
      ...process.env,
      YGL_HOME: home,
      YGL_DB_URL: url ?? "",
      YGL_PG_URL: "",
      YGL_PROJECT: "",
      YGL_SESSION: session,
      YGL_NO_UPDATE_CHECK: "1",
      YGL_EVAL_OFFLINE: "1",
    },
  });
  expect(p.error).toBeUndefined();
  expect(p.signal).toBeNull();
  const text = (p.stdout || "") + (p.stderr || "");
  if (adminUrl) assertNoPgPassword(text, adminUrl);
  if (expectedRc !== undefined) expect(p.status, text).toBe(expectedRc);
  return { rc: p.status, json: p.stdout.trim() ? JSON.parse(p.stdout) : null, text };
}

describe.skipIf(!adminUrl)("#518 S7 verify chain over central PG (real PG)", () => {
  beforeAll(async () => {
    const target = new URL(adminUrl);
    if (!["127.0.0.1", "[::1]"].includes(target.hostname) || target.pathname !== "/postgres" || !target.port || target.search) {
      throw new Error("isolated numeric-loopback PG admin required");
    }
    mkdirSync(join(REPO, "tmp"), { recursive: true });
    root = mkdtempSync(join(REPO, "tmp/b8-s7-chain-"));
    const { Client } = require("pg");
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    vi.stubEnv("YGL_SESSION", "s7-chain-pg");
  }, 60000);

  afterAll(async () => {
    if (admin) {
      for (const name of dbs) await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end();
    }
    vi.unstubAllEnvs();
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("refuses construction on PG, runs import-portable -> run with PG command_receipts (backend=postgres), resumes, preserves old receipts on input drift, and degrades graduated instance on FAIL", async () => {
    const url = await seedMigratedPg("chain");
    const sqliteHome = join(root, "sqlite-construct");
    const pgHome = join(root, "pg-exec");
    mkdirSync(sqliteHome, { recursive: true });
    mkdirSync(pgHome, { recursive: true });

    // Prepare fixture snapshot + material/candidates/reviews
    const snapFile = join(root, "bills.sqlite");
    const sdb = new DatabaseSync(snapFile);
    sdb.exec("CREATE TABLE bills(id TEXT PRIMARY KEY, amount INTEGER); INSERT INTO bills VALUES ('b1', 100);");
    sdb.close();

    const clause = "R1 bill amount must be nonnegative.";
    const anchor = { quote: clause, locator: "material.txt#R1" };
    const materialFile = join(root, "material.txt");
    const candidatesFile = join(root, "candidates.json");
    const reviewsFile = join(root, "reviews.json");
    writeFileSync(materialFile, `${clause}\n`, "utf8");
    writeFileSync(
      candidatesFile,
      JSON.stringify([
        {
          source_clause: clause,
          anchor,
          checker: {
            type: "sql",
            fail_when: "rows==0",
            predicate: {
              from: "bills",
              select: ["id"],
              where: { op: "and", conditions: [{ col: "amount", op: ">=", value: 0 }] },
            },
          },
        },
      ]),
      "utf8",
    );
    writeFileSync(
      reviewsFile,
      JSON.stringify([
        {
          source_clause: clause,
          findings: [
            { question: "faithful", verdict: "ok", reason: "exact", anchor },
            { question: "decidable", verdict: "ok", reason: "mechanical", anchor },
            { question: "not-vacuous", verdict: "ok", reason: "empty fails", anchor },
          ],
        },
      ]),
      "utf8",
    );

    // 1) Construction on local SQLite: init + submit -> prepare -> export-portable
    cli(null, sqliteHome, ["db", "init"], 0);
    const portableOut = join(root, "carried.yglverify.json");
    const constructPlan = join(root, "construct-sqlite.json");
    writeFileSync(constructPlan, JSON.stringify({
      format: WORKFLOW_FORMAT,
      name: "sqlite-construct",
      steps: [
        { id: "sub", cmd: "submit", args: { title: "pg-chain-spec", text: materialFile, no_meta: true } },
        {
          id: "prep",
          cmd: "prepare",
          args: {
            material: "@sub.material_id",
            candidates: candidatesFile,
            reviews: reviewsFile,
            db: snapFile,
            as_of: "2026-12-18T00:00:00.000Z",
            no_meta: true,
            candidates_author: "seat-a",
            reviews_author: "seat-b",
          },
        },
        { id: "exp", cmd: "export-portable", args: { spec: "@prep.spec_id", out: portableOut } },
      ],
    }));
    const cRes = cli(null, sqliteHome, ["verify", "chain", constructPlan], 0);
    expect(cRes.json.ok).toBe(true);
    expect(existsSync(portableOut)).toBe(true);
    const specId = String(cRes.json.steps[1].output.spec_id);

    // 2) PG refuses all construction steps (submit, prepare, tree-prepare) with rc=2
    for (const [cmd, args] of [
      ["submit", { title: "x", text: materialFile }],
      ["prepare", { material: "mat_1", candidates: candidatesFile, reviews: reviewsFile, db: snapFile, as_of: "2026-12-18T00:00:00.000Z" }],
      ["tree-prepare", { material: "mat_1" }],
    ] as const) {
      const badPlan = join(root, `pg-refuse-${cmd}.json`);
      writeFileSync(badPlan, JSON.stringify({ format: WORKFLOW_FORMAT, name: `pg-refuse-${cmd}`, steps: [{ id: "c1", cmd, args }] }));
      const refused = cli(url, pgHome, ["verify", "chain", badPlan], 2);
      expect(refused.text).toMatch(/PG mode does not permit construction step/);
    }

    // 3) Seed a graduated verifier_instance on PG for FAIL degradation test
    const instId = "vi_pgchain0000000000000001";
    const nowIso = new Date().toISOString();
    await withClient(url, (c) =>
      c.query(
        `INSERT INTO verifier_instances(id,identity_sha256,kind,pack,pack_version,binding,owner,schedule,state,note,created,updated,incarnation,binding_rev)
         VALUES($1,$2,'pack','ygl-v-core-aggregate','1.0.0',$3,'team-pg','every:60m','graduated','ready',$4,$4,'inc_pg_01',1)`,
        [instId, "9".repeat(64), JSON.stringify({ target: "git:org/pg-chain", rev: "main", params: {} }), nowIso],
      ),
    );

    // 4) Run import-portable -> run chain on real PG -> PASS, zero SQLite residue
    const pgPlan = join(root, "pg-run.json");
    writeFileSync(pgPlan, JSON.stringify({
      format: WORKFLOW_FORMAT,
      name: "pg-bridge-run",
      mode: "patrol",
      steps: [
        { id: "imp", cmd: "import-portable", args: { file: portableOut } },
        { id: "exec", cmd: "run", args: { spec: "@imp.spec_id", db: snapFile, no_archive: true } },
      ],
      on_fail: { instance_id: instId, degrade_to: "stale", reason: "pg chain review failed" },
    }));

    const firstPg = cli(url, pgHome, ["verify", "chain", pgPlan], 0);
    expect(firstPg.json.ok).toBe(true);
    expect(firstPg.json.verdict).toBe("PASS");
    expect(firstPg.json.steps.map((s: any) => s.status)).toEqual(["executed", "executed"]);
    expect(existsSync(join(pgHome, "workspace.db"))).toBe(false);

    const pgReceipts1 = await withClient(url, async (c) =>
      (await c.query("SELECT workspace_id, database_incarnation, backend, namespace, operation, request_key, contract_id, receipt_id, intent_sha256, canonical_intent FROM command_receipts WHERE namespace='verify.chain' ORDER BY operation")).rows,
    );
    expect(pgReceipts1).toHaveLength(2);
    expect(pgReceipts1.map((r: any) => r.operation)).toEqual(["step.import-portable", "step.run"]);
    for (const r of pgReceipts1) {
      expect(r.backend).toBe("postgres");
      expect(r.contract_id).toBe(WORKFLOW_FORMAT);
      expect(r.workspace_id).toMatch(/^pg:/);
      expect(r.workspace_id).not.toBe("default");
    }
    const firstRunReceipt = pgReceipts1.find((r: any) => r.operation === "step.run");

    // 5) --resume on real PG reads back persisted receipts without re-executing
    const resumedPg = cli(url, pgHome, ["verify", "chain", pgPlan, "--resume"], 0);
    expect(resumedPg.json.ok).toBe(true);
    expect(resumedPg.json.verdict).toBe("PASS");
    expect(resumedPg.json.steps.map((s: any) => s.status)).toEqual(["resumed", "resumed"]);
    expect(resumedPg.json.steps[1].receipt_id).toBe(firstRunReceipt.receipt_id);

    // 6) Mutate snapshot input -> --resume re-executes `exec` with FAIL, preserves original PASS receipt, writes PG verifier_runs & degrades PG verifier_instances
    const sdbBad = new DatabaseSync(snapFile);
    sdbBad.exec("UPDATE bills SET amount = -42 WHERE id='b1';");
    sdbBad.close();

    const failPg = cli(url, pgHome, ["verify", "chain", pgPlan, "--resume"], 0);
    expect(failPg.json.ok).toBe(true);
    expect(failPg.json.verdict).toBe("FAIL");
    expect(failPg.json.steps.map((s: any) => s.status)).toEqual(["resumed", "executed"]);
    expect(failPg.json.degraded_instances[0]).toMatchObject({
      instance_id: instId,
      run_recorded: true,
      verdict: "fail",
      previous_state: "graduated",
      state: "stale",
      degraded: true,
    });
    const failRunId = String(failPg.json.degraded_instances[0].run_id);

    const pgRunReceipts = await withClient(url, async (c) =>
      (await c.query("SELECT receipt_id, request_key, intent_sha256, canonical_intent FROM command_receipts WHERE namespace='verify.chain' AND operation='step.run'")).rows,
    );
    expect(pgRunReceipts).toHaveLength(2);
    expect(pgRunReceipts.find((r: any) => r.receipt_id === firstRunReceipt.receipt_id)).toMatchObject({
      request_key: firstRunReceipt.request_key,
      intent_sha256: firstRunReceipt.intent_sha256,
      canonical_intent: firstRunReceipt.canonical_intent,
    });

    const pgInst = await withClient(url, async (c) => (await c.query("SELECT state FROM verifier_instances WHERE id=$1", [instId])).rows[0]);
    expect(pgInst.state).toBe("stale");
    const pgRunRow = await withClient(url, async (c) => (await c.query("SELECT id, instance_id, verdict, spec_id FROM verifier_runs WHERE id=$1", [failRunId])).rows[0]);
    expect(pgRunRow).toEqual({ id: failRunId, instance_id: instId, verdict: "fail", spec_id: specId });
  }, 90000);
});
