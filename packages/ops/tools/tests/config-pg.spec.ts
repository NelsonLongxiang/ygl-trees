/**
 * #176 W1-C1 offline dialect-seam & CLI command tests for `config` on PG.
 * Verifies preflight rc=2 before DB I/O, read-only list/get (no tx/writes),
 * transactional set/reset with session + backend_binding FOR SHARE guard,
 * #150 secret masking & legacy event redaction on PG, and pgFailure() masking.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { pgTargetHash, pgFailure } from "../../../core/database/src/pg-workspace";
import { CONFIG_REGISTRY, REDACTED, configPg, maskSecret } from "../src/config";
import { run as runConfigCmd } from "../src/config-cmds";

const PG_URL = "postgres://alice:s3cretPW@127.0.0.1:5432/ygl_test";
const TOKEN = "test-only-not-a-real-token-1234567890wxyz";

interface QueryCall { sql: string; params?: any[] }

function makeMockPg(opts: {
  configRows?: Array<{ key: string; value: string }>;
  binding?: { mode: string; url_hash: string } | null;
  url?: string | null;
  failOnQuery?: Error;
} = {}) {
  const queries: QueryCall[] = [];
  let txCount = 0;
  const rows = opts.configRows ?? [];
  const binding = opts.binding === undefined
    ? { mode: "pg", url_hash: pgTargetHash(PG_URL) }
    : opts.binding;

  const exec = async (sql: string, params?: any[]): Promise<any[]> => {
    queries.push({ sql, params });
    if (opts.failOnQuery) throw opts.failOnQuery;
    if (/SELECT value FROM meta WHERE key=\$1/i.test(sql)) {
      return binding ? [{ value: JSON.stringify(binding) }] : [];
    }
    if (/SELECT key, value FROM config/i.test(sql)) return rows;
    if (/SELECT value FROM config WHERE key=\$1/i.test(sql)) {
      const hit = rows.find((r) => r.key === params?.[0]);
      return hit ? [{ value: hit.value }] : [];
    }
    return [];
  };

  const mgr: any = {
    query: exec,
    connection: { options: opts.url === null ? {} : { url: opts.url ?? PG_URL } },
  };
  const ds = {
    query: exec,
    async transaction<T>(fn: (m: any) => Promise<T>): Promise<T> {
      txCount++;
      return fn(mgr);
    },
  };
  return { ds, queries, get txCount() { return txCount; } };
}

function makeCtx() {
  const out: string[] = [];
  const err: string[] = [];
  const ctx: any = {
    json: true,
    color: false,
    quiet: false,
    emitJson: (p: unknown) => out.push(JSON.stringify(p)),
    failJson: (m: string) => err.push(JSON.stringify({ error: m })),
  };
  return { ctx, out, err };
}

describe("#176 W1-C1 configPg dialect seam", () => {
  const prevSession = process.env.YGL_SESSION;
  const prevDsh = process.env.DSH_SESSION_ID;

  beforeEach(() => {
    process.env.YGL_SESSION = "w1-c1-unit";
    delete process.env.DSH_SESSION_ID;
  });

  afterEach(() => {
    if (prevSession === undefined) delete process.env.YGL_SESSION;
    else process.env.YGL_SESSION = prevSession;
    if (prevDsh === undefined) delete process.env.DSH_SESSION_ID;
    else process.env.DSH_SESSION_ID = prevDsh;
  });

  it("preflight validates usage, keys, types, and ranges without DB I/O", () => {
    expect(configPg.preflight("", [])).toBeNull();
    expect(configPg.preflight("list", [])).toBeNull();
    expect(configPg.preflight("get", ["search.limit"])).toBeNull();
    expect(configPg.preflight("get", [])).toContain("usage: config get");
    expect(configPg.preflight("get", ["no.such.key"])).toContain("unknown config key: no.such.key");
    expect(configPg.preflight("set", ["search.limit", "25"])).toBeNull();
    expect(configPg.preflight("set", ["search.limit"])).toContain("usage: config set");
    expect(configPg.preflight("set", ["search.limit", "abc"])).toContain("需要数值");
    expect(configPg.preflight("set", ["eval.offline", "maybe"])).toContain("需要布尔");
    expect(configPg.preflight("set", ["default_confidence", "D"])).toContain("取值 A|B|C");
    expect(configPg.preflight("set", ["eval.pass_threshold", "1.5"])).toContain("取值范围 [0,1]");
    expect(configPg.preflight("reset", ["search.limit"])).toBeNull();
    expect(configPg.preflight("reset", [])).toContain("usage: config reset");
    expect(configPg.preflight("reset", ["no.such.key"])).toContain("unknown config key: no.such.key");
    expect(configPg.preflight("bogus", [])).toContain("unknown config action: bogus");
  });

  it("all() runs one read-only SELECT, merges registry defaults, and masks secrets (#150)", async () => {
    const mock = makeMockPg({
      configRows: [
        { key: "search.limit", value: "42" },
        { key: "decision_model_llm_token", value: TOKEN },
      ],
    });
    const rows = await configPg.all(mock.ds);
    expect(mock.txCount).toBe(0);
    expect(mock.queries).toHaveLength(1);
    expect(mock.queries[0].sql).toBe("SELECT key, value FROM config");
    expect(rows).toHaveLength(CONFIG_REGISTRY.length);
    expect(rows.find((r) => r.key === "search.limit")).toMatchObject({ value: "42", is_default: false });
    expect(rows.find((r) => r.key === "fetch.timeout_ms")).toMatchObject({ value: "15000", is_default: true });
    const secret = rows.find((r) => r.key === "decision_model_llm_token")!;
    expect(secret.value).toBe(maskSecret(TOKEN));
    expect(secret.value).not.toContain(TOKEN.slice(0, 8));
    expect(secret.is_default).toBe(false);
  });

  it("get() rejects unknown keys before DB, uses $1 placeholder, and falls back to registry default", async () => {
    const mock = makeMockPg({ configRows: [{ key: "search.limit", value: "50" }] });
    await expect(configPg.get(mock.ds, "unknown.key")).rejects.toThrow(/unknown config key/);
    expect(mock.queries).toHaveLength(0);

    expect(await configPg.get(mock.ds, "search.limit")).toBe("50");
    expect(await configPg.get(mock.ds, "fetch.timeout_ms")).toBe("15000");
    expect(mock.txCount).toBe(0);
    expect(mock.queries[0]).toEqual({ sql: "SELECT value FROM config WHERE key=$1", params: ["search.limit"] });
  });

  it("set() writes config upsert + events row inside one transaction with binding FOR SHARE", async () => {
    const mock = makeMockPg();
    const r = await configPg.set(mock.ds, "search.limit", "33");
    expect(r).toEqual({ key: "search.limit", value: "33" });
    expect(mock.txCount).toBe(1);
    expect(mock.queries.map((q) => q.sql)).toEqual([
      "SELECT value FROM meta WHERE key=$1 FOR SHARE",
      "INSERT INTO config(key,value,note,updated) VALUES($1,$2,$3,$4) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated=excluded.updated",
      "INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload) VALUES($1,$2,$3,$4,$5,$6,$7)",
    ]);
    expect(mock.queries[1].params?.slice(0, 2)).toEqual(["search.limit", "33"]);
    expect(mock.queries[2].params?.slice(2)).toEqual(["cli", "config.set", "config", "search.limit", "33"]);
  });

  it("set() on secret key masks return, logs REDACTED event, and scrubs legacy PG events (#150)", async () => {
    const mock = makeMockPg();
    const r = await configPg.set(mock.ds, "decision_model_llm_token", TOKEN);
    expect(r).toEqual({ key: "decision_model_llm_token", value: maskSecret(TOKEN) });
    expect(r.value).not.toContain(TOKEN.slice(0, 8));
    expect(mock.txCount).toBe(1);
    expect(mock.queries).toHaveLength(4);
    // Event row stores [redacted], never raw token
    expect(mock.queries[2].params?.[6]).toBe(REDACTED);
    expect(JSON.stringify(mock.queries[2].params)).not.toContain(TOKEN);
    // Legacy plaintext events are scrubbed in the same transaction
    expect(mock.queries[3].sql).toContain("UPDATE events SET payload=$1 WHERE kind='config.set' AND payload != $2 AND entity_id = ANY($3)");
    expect(mock.queries[3].params?.[0]).toBe(REDACTED);
    expect(mock.queries[3].params?.[2]).toContain("decision_model_llm_token");
  });

  it("reset() deletes key in one tx and scrubs legacy secret events when resetting a secret key", async () => {
    const mock = makeMockPg();
    const r1 = await configPg.reset(mock.ds, "search.limit");
    expect(r1).toEqual({ key: "search.limit", value: "20" });
    expect(mock.queries.map((q) => q.sql)).toEqual([
      "SELECT value FROM meta WHERE key=$1 FOR SHARE",
      "DELETE FROM config WHERE key=$1",
    ]);

    const mockSecret = makeMockPg();
    const r2 = await configPg.reset(mockSecret.ds, "decision_model_llm_token");
    expect(r2).toEqual({ key: "decision_model_llm_token", value: "" });
    expect(mockSecret.queries).toHaveLength(3);
    expect(mockSecret.queries[2].sql).toContain("UPDATE events SET payload=$1");
  });

  it("set/reset fail closed when session or backend_binding mismatches (no config write)", async () => {
    delete process.env.YGL_SESSION;
    const noSess = makeMockPg();
    await expect(configPg.set(noSess.ds, "search.limit", "10")).rejects.toThrow(/session/i);
    expect(noSess.queries).toHaveLength(0);

    process.env.YGL_SESSION = "w1-c1-unit";
    const badBind = makeMockPg({ binding: { mode: "pg", url_hash: "sha256:other" } });
    await expect(configPg.reset(badBind.ds, "search.limit")).rejects.toThrow(/binding mismatch/i);
    expect(badBind.queries).toHaveLength(1);
  });

  it("config-cmds run() masks PG driver errors via pgFailure() and returns rc=2 on bad args without touching ORM", async () => {
    let ormCalls = 0;
    const { ctx, err } = makeCtx();
    const badRc = await runConfigCmd(
      {
        ctx,
        db: null as any,
        pgUrl: PG_URL,
        orm: { getPgOrm: async () => { ormCalls++; return makeMockPg().ds as any; }, getOrm: async () => { throw new Error("no sqlite"); } } as any,
      } as any,
      "set",
      ["eval.pass_threshold", "99"],
      {}
    );
    expect(badRc).toBe(2);
    expect(ormCalls).toBe(0);
    expect(JSON.parse(err.join("")).error).toContain("取值范围 [0,1]");

    // Driver error containing credentials must be masked via pgFailure() with rc=1
    const c2 = makeCtx();
    const failMock = makeMockPg({ failOnQuery: new Error(`connect failed ${PG_URL}`) });
    const errRc = await runConfigCmd(
      {
        ctx: c2.ctx,
        db: null as any,
        pgUrl: PG_URL,
        orm: { getPgOrm: async () => failMock.ds as any, getOrm: async () => { throw new Error("no sqlite"); } } as any,
      } as any,
      "list",
      [],
      {}
    );
    expect(errRc).toBe(1);
    const errText = c2.out.join("") + c2.err.join("");
    expect(errText).not.toContain("s3cretPW");
    expect(JSON.parse(c2.err.join("")).error).toBe(pgFailure());

    // Happy-path get, set (secret), and reset in PG mode
    const c3 = makeCtx();
    const okMock = makeMockPg({ configRows: [{ key: "decision_model_llm_token", value: TOKEN }] });
    const orm = { getPgOrm: async () => okMock.ds as any, getOrm: async () => { throw new Error("no sqlite"); } } as any;
    const okRc = await runConfigCmd({ ctx: c3.ctx, db: null as any, pgUrl: PG_URL, orm } as any, "get", ["decision_model_llm_token"], {});
    expect(okRc).toBe(0);
    expect(JSON.parse(c3.out.join(""))).toEqual({ key: "decision_model_llm_token", value: maskSecret(TOKEN) });
    expect(c3.out.join("")).not.toContain(TOKEN);

    const c4 = makeCtx();
    const setRc = await runConfigCmd({ ctx: c4.ctx, db: null as any, pgUrl: PG_URL, orm } as any, "set", ["decision_model_llm_token", TOKEN], {});
    expect(setRc).toBe(0);
    expect(JSON.parse(c4.out.join(""))).toEqual({ key: "decision_model_llm_token", value: maskSecret(TOKEN) });
    expect(c4.out.join("")).not.toContain(TOKEN);

    const c5 = makeCtx();
    const rstRc = await runConfigCmd({ ctx: c5.ctx, db: null as any, pgUrl: PG_URL, orm } as any, "reset", ["decision_model_llm_token"], {});
    expect(rstRc).toBe(0);
    expect(JSON.parse(c5.out.join(""))).toEqual({ key: "decision_model_llm_token", value: "", reset: true });
  });
});
