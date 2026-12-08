/** #176 W1-L1 real-PG B8 verification for `rel add/rm/list/prune` (skipped without B8_TEST_PG_ADMIN_URL). */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { DB } from "../../../core/database/src/db";
import { migrateToPg } from "../src/pgsync";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");
const adminUrl = process.env.B8_TEST_PG_ADMIN_URL || "";

let admin: any, client: any, dbName = "", target = "", dir = "", home = "";

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of ["YGL_HOME", "YGL_DB_URL", "YGL_PROJECT", "YGL_SESSION", "DSH_SESSION_ID", "YGL_TREE"]) delete env[k];
  return env;
}

function cli(args: string[], extra: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    encoding: "utf8",
    timeout: 20000,
    env: { ...cleanEnv(), YGL_HOME: home, YGL_DB_URL: target, YGL_SESSION: "b8-rel", YGL_NO_UPDATE_CHECK: "1", ...extra },
  });
  return { rc: r.status ?? -1, out: r.stdout || "", err: r.stderr || "", text: (r.stdout || "") + (r.stderr || "") };
}

function cliAsync(args: string[], extra: Record<string, string> = {}) {
  return new Promise<{ rc: number; out: string; err: string; text: string }>((res) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      env: { ...cleanEnv(), YGL_HOME: home, YGL_DB_URL: target, YGL_SESSION: "b8-rel", YGL_NO_UPDATE_CHECK: "1", ...extra },
    });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += String(d); });
    child.stderr.on("data", (d) => { err += String(d); });
    child.on("close", (code) => res({ rc: code ?? -1, out, err, text: out + err }));
  });
}

describe.skipIf(!adminUrl)("B8 W1-L1 rel CLI on PG (official migration)", () => {
  let c1 = "", c2 = "", cBeta = "", k1 = "", k2 = "", kBeta = "", taskId = "";

  beforeAll(async () => {
    const { Client } = require("pg");
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    dir = mkdtempSync(join(ROOT, "tmp/b8-rel-"));
    home = join(dir, "home");
    dbName = "b8_rel_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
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

    // Seed entities via PG CLI
    const j = (r: ReturnType<typeof cli>) => { expect(r.rc, r.text).toBe(0); return JSON.parse(r.out); };
    j(cli(["project", "new", "alpha", "--json"]));
    j(cli(["project", "new", "beta", "--json"]));
    j(cli(["project", "use", "alpha", "--json"]));
    j(cli(["tree", "new", "main", "--json"]));
    j(cli(["node", "add", "root", "--name", "Root", "--json"]));
    c1 = j(cli(["research", "claim", "add", "Claim one", "--json"])).id;
    c2 = j(cli(["research", "claim", "add", "Claim two", "--json"])).id;
    cBeta = j(cli(["research", "claim", "add", "Beta claim", "-p", "beta", "--json"])).id;
    taskId = j(cli(["task", "add", "Track root", "--json"])).id;
    const alphaRefTaskId = j(cli(["task", "add", "Alpha ref task", "--json"])).id;
    const betaTaskId = j(cli(["task", "add", "Beta task", "-p", "beta", "--json"])).id;
    k1 = j(cli(["kb", "add", "KB One", "--body", "one", "--json"])).id;
    k2 = j(cli(["kb", "add", "KB Two", "--body", "two", "--json"])).id;
    kBeta = j(cli(["kb", "add", "KB Beta", "--body", "beta", "--json"])).id;
    // `kb add` has no --origin flag; a note's project comes from origin=artifact:<id>, so seed that column directly.
    for (const [note, artifact] of [[k1, alphaRefTaskId], [k2, alphaRefTaskId], [kBeta, betaTaskId]]) {
      await client.query("UPDATE kb_notes SET origin=$1 WHERE id=$2", [`artifact:${artifact}`, note]);
    }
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

  it("rel add/list/rm/prune round-trip on PG with read-only unbound home and zero SQLite file", async () => {
    const added = json(cli(["rel", "add", "node:main/root", `task:${taskId}`, "--rel", "tracked-by", "--json"]));
    expect(added).toMatchObject({ dst: `task:${taskId}`, rel: "tracked-by", duplicate: false });

    const cross = json(cli(["rel", "add", `claim:${c1}`, `claim:${cBeta}`, "--json"]));
    expect(cross.cross_project).toEqual({ src: "alpha", dst: "beta" });

    // Read-only list and prune --dry-run from unbound YGL_HOME must not create pg-binding.json or SQLite DB
    const roHome = join(dir, "ro-home");
    const listed = json(cli(["rel", "list", "--src", "node:main/root", "--rel", "tracked-by", "--json"], { YGL_HOME: roHome }));
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ dst: `task:${taskId}`, rel: "tracked-by", src_display: "Root", dst_display: "Track root" });
    const dry0 = json(cli(["rel", "prune", "--dry-run", "--json"], { YGL_HOME: roHome }));
    expect(dry0).toEqual({ pruned: 0, dry_run: true, rows: [] });
    expect(existsSync(roHome)).toBe(false);

    // Unlink cross-project relation from a separate home -> write command MUST bind pg-binding.json (no SQLite DB)
    const rmHome = join(dir, "rm-home");
    expect(json(cli(["rel", "rm", `claim:${c1}`, `claim:${cBeta}`, "--json"], { YGL_HOME: rmHome })).removed).toContain(c1);
    expect(readdirSync(rmHome)).toEqual(["pg-binding.json"]);

    // Create orphan by deleting task row directly, verify dry-run + prune
    await client.query("DELETE FROM artifacts WHERE id=$1", [taskId]);
    const dry1 = json(cli(["rel", "prune", "--dry-run", "--json"], { YGL_HOME: roHome }));
    expect(dry1.pruned).toBe(0);
    expect(dry1.rows).toHaveLength(1);
    expect(existsSync(roHome)).toBe(false);

    const pruned = json(cli(["rel", "prune", "--json"]));
    expect(pruned.pruned).toBe(1);
    expect(pruned.dry_run).toBe(false);
    expect(readdirSync(home)).toEqual(["pg-binding.json"]);
  });

  it("enforces claim/kb superseded-by guards and concurrent idempotent rel add on PG", async () => {
    // Concurrent identical rel add must produce 1 row + 1 duplicate
    const [a, b] = await Promise.all([
      cliAsync(["rel", "add", `claim:${c1}`, `claim:${c2}`, "--rel", "superseded-by", "--json"]),
      cliAsync(["rel", "add", `claim:${c1}`, `claim:${c2}`, "--rel", "superseded-by", "--json"]),
    ]);
    expect(a.rc, a.text).toBe(0);
    expect(b.rc, b.text).toBe(0);
    const dupFlags = [JSON.parse(a.out).duplicate, JSON.parse(b.out).duplicate].sort();
    expect(dupFlags).toEqual([false, true]);

    // Cycle rejected
    const cyc = cli(["rel", "add", `claim:${c2}`, `claim:${c1}`, "--rel", "superseded-by", "--json"]);
    expect(cyc.rc).toBe(2);
    expect(JSON.parse(cyc.out).error).toContain("close a cycle");

    // Cross-project claim superseded-by rejected
    const xp = cli(["rel", "add", `claim:${c2}`, `claim:${cBeta}`, "--rel", "superseded-by", "--json"]);
    expect(xp.rc).toBe(2);
    expect(JSON.parse(xp.out).error).toContain("crosses projects");

    // KB superseded-by valid + cross-project rejected + cycle rejected
    expect(json(cli(["rel", "add", `kb:${k1}`, `kb:${k2}`, "--rel", "superseded-by", "--json"])).duplicate).toBe(false);
    const kbXp = cli(["rel", "add", `kb:${k2}`, `kb:${kBeta}`, "--rel", "superseded-by", "--json"]);
    expect(kbXp.rc).toBe(2);
    expect(JSON.parse(kbXp.out).error).toContain("crosses projects");
    const kbCyc = cli(["rel", "add", `kb:${k2}`, `kb:${k1}`, "--rel", "superseded-by", "--json"]);
    expect(kbCyc.rc).toBe(2);
    expect(JSON.parse(kbCyc.out).error).toContain("close a cycle");
  });

  it("mid-event failure rolls back rel add atomically", async () => {
    await client.query("CREATE FUNCTION b8_rel_abort() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.kind = 'rel.add' THEN RAISE EXCEPTION 'rel event failure'; END IF; RETURN NEW; END $$");
    await client.query("CREATE TRIGGER b8_rel_abort BEFORE INSERT ON events FOR EACH ROW EXECUTE FUNCTION b8_rel_abort()");
    try {
      const r = cli(["rel", "add", `claim:${c2}`, `kb:${k1}`, "--rel", "evidenced-by", "--json"]);
      expect(r.rc).toBe(1);
      const cnt = (await client.query("SELECT COUNT(*)::int AS n FROM relations WHERE src_id=$1 AND dst_id=$2", [c2, k1])).rows[0].n;
      expect(cnt).toBe(0);
    } finally {
      await client.query("DROP TRIGGER IF EXISTS b8_rel_abort ON events");
      await client.query("DROP FUNCTION IF EXISTS b8_rel_abort()");
    }
  });
});
