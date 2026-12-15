/** Real PG acceptance for #176 W1-P1 (`produce list/show` read-only artifact projections). Supply B8_TEST_PG_ADMIN_URL to run. */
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
      YGL_SESSION: "b8-produce",
      YGL_NO_UPDATE_CHECK: "1",
      ...overrides,
    },
  });
  return { rc: r.status ?? -1, out: r.stdout || "", err: r.stderr || "", text: (r.stdout || "") + (r.stderr || "") };
}

function seedFixture(db: DB) {
  const t1 = "2026-11-01T10:00:00.000Z";
  const t2 = "2026-11-02T10:00:00.000Z";
  const t3 = "2026-11-03T10:00:00.000Z";

  db.run("INSERT INTO projects(id,name,status,created,updated) VALUES(?,?,?,?,?)", ["p-alpha", "alpha", "active", t1, t1]);
  db.run("INSERT INTO projects(id,name,status,created,updated) VALUES(?,?,?,?,?)", ["p-beta", "beta", "active", t1, t1]);
  db.run("INSERT INTO projects(id,name,status,created,updated) VALUES(?,?,?,?,?)", ["p-arch", "old-arch", "archived", t1, t1]);

  const artifacts = [
    { id: "art-out-1", project_id: "p-alpha", kind: "outline", title: "alpha outline", format: "markdown", content: "# alpha\n## 结论要点\n1. [已证实] PG 只读一致", version: 1, created: t1, updated: "", meta: "" },
    { id: "art-sec-b", project_id: "p-alpha", kind: "section", title: "架构背景", format: "markdown", content: "第二版正文内容", version: 2, created: t2, updated: t2, meta: "" },
    { id: "art-sec-a", project_id: "p-alpha", kind: "section", title: "架构背景", format: "markdown", content: "第一版正文内容", version: 1, created: t2, updated: "", meta: "" },
    { id: "art-rep-1", project_id: "p-alpha", kind: "report", title: "alpha report", format: "markdown", content: "# alpha\n## 摘要\n完整报告", version: 1, created: t3, updated: "", meta: "" },
    { id: "art-des-1", project_id: "p-alpha", kind: "design", title: "PG Read ADR", format: "markdown", content: "## Context\nRead-only projection.", version: 1, created: t3, updated: "", meta: JSON.stringify({ design_type: "decision" }) },
    { id: "art-beta-1", project_id: "p-beta", kind: "report", title: "beta report", format: "markdown", content: "# beta\nBeta only.", version: 1, created: t1, updated: "", meta: "" },
  ];
  for (const a of artifacts) {
    db.run(
      "INSERT INTO artifacts(id,project_id,kind,title,format,content,version,created,updated,meta) VALUES(?,?,?,?,?,?,?,?,?,?)",
      [a.id, a.project_id, a.kind, a.title, a.format, a.content, a.version, a.created, a.updated, a.meta],
    );
  }
}

describe.skipIf(!adminUrl)("B8 W1-P1 produce read-only CLI (official PG migration)", () => {
  beforeAll(async () => {
    const { Client } = require("pg");
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    dir = mkdtempSync(join(ROOT, "tmp/b8-produce-"));
    bindHome = join(dir, "bind-home");
    roHome = join(dir, "ro-home");
    sqHome = join(dir, "sq-home");
    mkdirSync(sqHome, { recursive: true });

    dbName = "b8_prod_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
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

    // Establish PG backend_binding via explicit read-only binding entry (zero business writes); roHome stays untouched/unbound
    const eventsBefore = Number((await client.query("SELECT COUNT(*)::int AS c FROM events")).rows[0].c);
    const bindRes = cli("pg", ["db", "bind-pg", "--read-only", "--json"], { YGL_HOME: bindHome, YGL_SESSION: "" });
    expect(bindRes.rc, bindRes.text).toBe(0);
    expect(JSON.parse(bindRes.out)).toMatchObject({ mode: "pg", created: true, local_created: true, read_only: true });
    expect(readdirSync(bindHome)).toEqual(["pg-binding.json"]);
    // Re-running is idempotent and performs zero business writes
    const bindAgain = cli("pg", ["db", "bind-pg", "--read-only", "--json"], { YGL_HOME: bindHome, YGL_SESSION: "" });
    expect(bindAgain.rc, bindAgain.text).toBe(0);
    expect(JSON.parse(bindAgain.out)).toMatchObject({ mode: "pg", created: false, local_created: false, read_only: true });
    expect(Number((await client.query("SELECT COUNT(*)::int AS c FROM events")).rows[0].c)).toBe(eventsBefore);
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

  it("produce list/show match SQLite contract (JSON + human text + cross-project owner hint) with zero files created in roHome", async () => {
    // 1. produce list -p alpha / beta (JSON + human text)
    expect(json(cli("pg", ["produce", "list", "-p", "alpha", "--json"]))).toEqual(json(cli("sqlite", ["produce", "list", "-p", "alpha", "--json"])));
    expect(json(cli("pg", ["produce", "list", "-p", "beta", "--json"]))).toEqual(json(cli("sqlite", ["produce", "list", "-p", "beta", "--json"])));
    const pgListText = cli("pg", ["produce", "list", "-p", "alpha"]);
    const sqListText = cli("sqlite", ["produce", "list", "-p", "alpha"]);
    expect(pgListText.rc, pgListText.text).toBe(0);
    expect(pgListText.out).toBe(sqListText.out);

    // 2. produce show (outline, section, report, design — JSON + human text)
    for (const id of ["art-out-1", "art-sec-b", "art-rep-1", "art-des-1"]) {
      expect(json(cli("pg", ["produce", "show", id, "-p", "alpha", "--json"]))).toEqual(json(cli("sqlite", ["produce", "show", id, "-p", "alpha", "--json"])));
    }
    const pgShowText = cli("pg", ["produce", "show", "art-rep-1", "-p", "alpha"]);
    const sqShowText = cli("sqlite", ["produce", "show", "art-rep-1", "-p", "alpha"]);
    expect(pgShowText.rc, pgShowText.text).toBe(0);
    expect(pgShowText.out).toBe(sqShowText.out);

    // 3. Cross-project refusal names owning project, archived project refused rc1, missing artifact rc1
    const cross = cli("pg", ["produce", "show", "art-beta-1", "-p", "alpha", "--json"]);
    expect(cross.rc).toBe(1);
    expect(JSON.parse(cross.out).error).toContain("belongs to project 'beta' — use -p beta");
    expect(cli("pg", ["produce", "list", "-p", "old-arch", "--json"]).rc).toBe(1);
    expect(cli("pg", ["produce", "show", "nope", "-p", "alpha", "--json"]).rc).toBe(1);

    // 4. outline/report stay refused rc2 (W1-P3: they still need the SQLite aggregate reads).
    expect(cli("pg", ["produce", "outline", "-p", "alpha", "--json"]).rc).toBe(2);
    expect(cli("pg", ["produce", "report", "-p", "alpha", "--json"]).rc).toBe(2);
    // roHome was never bound: read commands create nothing there.
    expect(existsSync(roHome)).toBe(false);
    // bindHome carries only the file written by `db bind-pg --read-only` itself.
    expect(readdirSync(bindHome)).toEqual(["pg-binding.json"]);
  });

  it("newly allowed writes succeed on the bound PG workspace and read back through list/show (W1-P2)", () => {
    // `--read-only` on bind-pg means the BIND step writes no business rows; it is not a write
    // guard for later commands (docs/pg-compat.md, PG read-only binding entry).
    const before = json(cli("pg", ["produce", "list", "-p", "alpha", "--json"])).length;
    const s = json(cli("pg", ["produce", "section", "w1p2", "--body", "written on PG", "-p", "alpha", "--json"]));
    expect(s).toMatchObject({ kind: "section", title: "w1p2", version: 1, content: "written on PG" });
    expect(json(cli("pg", ["produce", "show", s.id, "-p", "alpha", "--json"]))).toMatchObject({ id: s.id, content: "written on PG" });
    expect(json(cli("pg", ["produce", "list", "-p", "alpha", "--json"])).length).toBe(before + 1);
    // Same title again bumps the version, read back through the PG projection.
    const s2 = json(cli("pg", ["produce", "section", "w1p2", "--body", "revised", "-p", "alpha", "--json"]));
    expect(s2.version).toBe(2);
    expect(json(cli("pg", ["produce", "show", s2.id, "-p", "alpha", "--json"])).version).toBe(2);
    // A write without a session is refused before touching the database.
    const noSession = cli("pg", ["produce", "section", "x", "--body", "y", "-p", "alpha", "--json"], { YGL_SESSION: "" });
    expect(noSession.rc, noSession.text).toBe(2);
    expect(noSession.text).toContain("YGL_SESSION");
    expect(existsSync(roHome)).toBe(false);
  });
});
