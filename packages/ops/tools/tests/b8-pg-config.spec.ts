/** #176 W1-C1 real-PG B8 verification for `config list/get/set/reset` (skipped without B8_TEST_PG_ADMIN_URL). */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { DB } from "../../../core/database/src/db";
import { migrateToPg } from "../src/pgsync";
import { REDACTED, maskSecret } from "../src/config";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");
const adminUrl = process.env.B8_TEST_PG_ADMIN_URL || "";
const TOKEN = "test-only-not-a-real-token-1234567890wxyz";

let admin: any, client: any, dbName = "", target = "", dir = "", home = "";

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of ["YGL_HOME", "YGL_DB_URL", "YGL_PROJECT", "YGL_SESSION", "DSH_SESSION_ID"]) delete env[k];
  return env;
}

function cli(args: string[], extra: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    encoding: "utf8",
    timeout: 20000,
    env: { ...cleanEnv(), YGL_HOME: home, YGL_DB_URL: target, YGL_SESSION: "b8-config", YGL_NO_UPDATE_CHECK: "1", ...extra },
  });
  return { rc: r.status ?? -1, out: r.stdout || "", err: r.stderr || "", text: (r.stdout || "") + (r.stderr || "") };
}

describe.skipIf(!adminUrl)("B8 W1-C1 config CLI on PG (official migration)", () => {
  beforeAll(async () => {
    const { Client } = require("pg");
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    dir = mkdtempSync(join(ROOT, "tmp/b8-config-"));
    home = join(dir, "home");
    dbName = "b8_cfg_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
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

  it("set/get/list/reset round-trip on PG with zero SQLite file and read-only unbound home", async () => {
    expect(json(cli(["config", "set", "search.limit", "42", "--json"]))).toEqual({ key: "search.limit", value: "42" });
    expect(json(cli(["config", "get", "search.limit", "--json"]))).toEqual({ key: "search.limit", value: "42" });

    // Read-only list/get from a separate unbound YGL_HOME must not create pg-binding.json or SQLite DB
    const roHome = join(dir, "ro-home");
    const listRows = json(cli(["config", "list", "--json"], { YGL_HOME: roHome }));
    expect(listRows.find((r: any) => r.key === "search.limit")).toMatchObject({ value: "42", is_default: false });
    expect(json(cli(["config", "get", "search.limit", "--json"], { YGL_HOME: roHome }))).toEqual({ key: "search.limit", value: "42" });
    expect(existsSync(roHome)).toBe(false);

    expect(json(cli(["config", "reset", "search.limit", "--json"]))).toEqual({ key: "search.limit", value: "20", reset: true });
    expect(json(cli(["config", "get", "search.limit", "--json"]))).toEqual({ key: "search.limit", value: "20" });
    expect(readdirSync(home)).toEqual(["pg-binding.json"]);
  });

  it("#150 secret key stays masked in output, redacted in PG events, and scrubs legacy history", async () => {
    await client.query(
      "INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload) VALUES($1,$2,'cli','config.set','config','decision_model_llm_token',$3)",
      ["legacy-pg-150", "2026-10-01T00:00:00Z", TOKEN]
    );
    const setRes = cli(["config", "set", "decision_model_llm_token", TOKEN, "--json"]);
    expect(setRes.rc, setRes.text).toBe(0);
    expect(setRes.text).not.toContain(TOKEN);
    expect(JSON.parse(setRes.out)).toEqual({ key: "decision_model_llm_token", value: maskSecret(TOKEN) });

    const getRes = cli(["config", "get", "decision_model_llm_token", "--json"]);
    expect(getRes.rc, getRes.text).toBe(0);
    expect(getRes.text).not.toContain(TOKEN);
    expect(JSON.parse(getRes.out)).toEqual({ key: "decision_model_llm_token", value: maskSecret(TOKEN) });

    const leaked = (await client.query("SELECT COUNT(*)::int AS n FROM events WHERE payload LIKE $1", [`%${TOKEN}%`])).rows[0].n;
    expect(leaked).toBe(0);
    const legacy = (await client.query("SELECT payload FROM events WHERE id='legacy-pg-150'")).rows[0]?.payload;
    expect(legacy).toBe(REDACTED);

    expect(json(cli(["config", "reset", "decision_model_llm_token", "--json"]))).toEqual({ key: "decision_model_llm_token", value: "", reset: true });
  });

  it("mid-event failure rolls back config set atomically", async () => {
    await client.query("CREATE FUNCTION b8_cfg_abort() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.kind = 'config.set' THEN RAISE EXCEPTION 'cfg event failure'; END IF; RETURN NEW; END $$");
    await client.query("CREATE TRIGGER b8_cfg_abort BEFORE INSERT ON events FOR EACH ROW EXECUTE FUNCTION b8_cfg_abort()");
    try {
      const r = cli(["config", "set", "search.limit", "99", "--json"]);
      expect(r.rc).toBe(1);
      expect(json(cli(["config", "get", "search.limit", "--json"]))).toEqual({ key: "search.limit", value: "20" });
    } finally {
      await client.query("DROP TRIGGER IF EXISTS b8_cfg_abort ON events");
      await client.query("DROP FUNCTION IF EXISTS b8_cfg_abort()");
    }
  });
});
