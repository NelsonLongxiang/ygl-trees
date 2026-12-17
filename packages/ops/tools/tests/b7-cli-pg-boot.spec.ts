/**
 * B7（总工 direct-f7d3b5da 裁：CLI boot PG 分支——最后一公里）。
 * 语义钉：PG 模式（YGL_DB_URL=postgres://）不要求/不创建 SQLite 工作区；
 * 直连面 = db stats | db path | doctor（连通性+N/A 明细）；其余命令组点名 rc2
 * 拒绝——绝不静默回落 SQLite（评审席信息差补报钉死的缺口）。
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";

const REPO = resolve(__dirname, "../../../..");
const BIN = resolve(REPO, "dist/bundle/bin.cjs");
const HAS_BIN = spawnSync(process.execPath, [BIN, "--version"], { encoding: "utf8" }).status === 0;
const PG = "postgres://u:secret@127.0.0.1:1/none"; // 端口 1 = 不可达（连接超时/拒绝即命名错误）

let HOME = "";

function run(args: string[], envExtra: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, YGL_HOME: HOME, ...envExtra },
  });
  return { rc: r.status ?? -1, out: r.stdout || "", err: r.stderr || "", raw: (r.stdout || "") + (r.stderr || "") };
}

describe.skipIf(!HAS_BIN)("B7 CLI boot PG branch", () => {
  beforeAll(() => { HOME = mkdtempSync(join(tmpdir(), "ygl-b7-")); });
  afterAll(() => rmSync(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  it("write command in PG mode → rc2 named refusal, no SQLite file created", () => {
    const r = run(["job", "tick", "--json"], { YGL_DB_URL: PG });
    expect(r.rc).toBe(2);
    expect(r.raw).toMatch(/PG mode/);
    expect(r.raw).toMatch(/PG-direct faces: db stats/);
    expect(existsSync(join(HOME, "ygl-trees.db"))).toBe(false); // 不静默建库
  });

  it("W1 S3: kb ingest enters PG business path (preflight rc2, session rc2, masked rc1, no SQLite fallback)", () => {
    const badHome = join(HOME, "kb-ingest-bad");
    for (const argv of [
      ["kb", "ingest", "--json"],
      ["kb", "ingest", "art-1", "--scope", "--json"],
      ["kb", "ingest", "art-1", "--scope=bad:scope:extra", "--json"],
    ]) {
      const r = run(argv, { YGL_HOME: badHome, YGL_DB_URL: PG, YGL_SESSION: "w1-s3", YGL_NO_UPDATE_CHECK: "1" });
      expect(r.rc, argv.join(" ") + ": " + r.raw).toBe(2);
      expect(r.raw).not.toContain("secret");
      expect(() => JSON.parse(r.out)).not.toThrow();
    }
    expect(existsSync(join(badHome, "ygl-trees.db"))).toBe(false);

    const noSessHome = join(HOME, "kb-ingest-no-sess");
    const rNoSess = run(["kb", "ingest", "art-1", "--json"], {
      YGL_HOME: noSessHome, YGL_DB_URL: PG, YGL_SESSION: "", DSH_SESSION_ID: "", YGL_NO_UPDATE_CHECK: "1",
    });
    expect(rNoSess.rc, rNoSess.raw).toBe(2);
    expect(JSON.parse(rNoSess.out).error).toContain("YGL_SESSION or DSH_SESSION_ID");
    expect(existsSync(join(noSessHome, "ygl-trees.db"))).toBe(false);

    const connHome = join(HOME, "kb-ingest-conn");
    const rConn = run(["kb", "ingest", "art-1", "--scope=dept:ops", "--json"], {
      YGL_HOME: connHome, YGL_DB_URL: PG, YGL_SESSION: "w1-s3", YGL_NO_UPDATE_CHECK: "1",
    });
    expect(rConn.rc, rConn.raw).toBe(1);
    expect(JSON.parse(rConn.out).error).not.toContain("needs the SQLite workspace face");
    expect(rConn.raw).not.toContain("secret");
    expect(existsSync(join(connHome, "ygl-trees.db"))).toBe(false);
  });

  // #176 W4: node search moved to the PG read face — it now enters the PG business
  // path (session gate + PG failure), not the rc2 refusal. Kept as a companion
  // assertion to the R1/T5/K1 pattern below.
  it("W1 (W4 update): node search enters the PG business path (no SQLite fallback)", () => {
    const home = join(HOME, "w4-search");
    const r = run(["node", "search", "fixture", "--json"], {
      YGL_HOME: home, YGL_DB_URL: PG, YGL_SESSION: "w4-search", YGL_NO_UPDATE_CHECK: "1",
    });
    expect(r.rc, r.raw).toBe(1); // connects, then connection failure (dead PG) — not the rc2 refusal
    expect(r.raw).not.toMatch(/this command needs the SQLite workspace face/);
    expect(existsSync(join(home, "ygl-trees.db"))).toBe(false);
  });

  it("W1-R1: research query done enters PG business path (session gate + PG failure, no SQLite fallback)", () => {
    const noSessHome = join(HOME, "qdone-no-sess");
    const rNoSess = run(["research", "query", "done", "q-123", "--json"], {
      YGL_HOME: noSessHome, YGL_DB_URL: PG, YGL_SESSION: "", DSH_SESSION_ID: "", YGL_NO_UPDATE_CHECK: "1",
    });
    expect(rNoSess.rc, rNoSess.raw).toBe(2);
    expect(JSON.parse(rNoSess.out).error).toContain("YGL_SESSION or DSH_SESSION_ID");
    expect(existsSync(join(noSessHome, "ygl-trees.db"))).toBe(false);

    const connHome = join(HOME, "qdone-pg-conn");
    const rConn = run(["research", "query", "done", "q-123", "--json"], {
      YGL_HOME: connHome, YGL_DB_URL: PG, YGL_SESSION: "w1-r1", YGL_NO_UPDATE_CHECK: "1",
    });
    expect(rConn.rc, rConn.raw).toBe(1);
    expect(JSON.parse(rConn.out).error).not.toContain("needs the SQLite workspace face");
    expect(rConn.raw).not.toContain("secret");
    expect(existsSync(join(connHome, "ygl-trees.db"))).toBe(false);
  });

  it("W1-T5: node timeline enters PG business path (session gate + PG failure, no SQLite fallback)", () => {
    const noSessHome = join(HOME, "timeline-no-sess");
    const rNoSess = run(["node", "timeline", "--json"], {
      YGL_HOME: noSessHome, YGL_DB_URL: PG, YGL_SESSION: "", DSH_SESSION_ID: "", YGL_NO_UPDATE_CHECK: "1",
    });
    expect(rNoSess.rc, rNoSess.raw).toBe(2);
    expect(JSON.parse(rNoSess.out).error).toContain("YGL_SESSION or DSH_SESSION_ID");
    expect(existsSync(join(noSessHome, "ygl-trees.db"))).toBe(false);

    const connHome = join(HOME, "timeline-pg-conn");
    const rConn = run(["node", "timeline", "--json"], {
      YGL_HOME: connHome, YGL_DB_URL: PG, YGL_SESSION: "w1-t5", YGL_NO_UPDATE_CHECK: "1",
    });
    expect(rConn.rc, rConn.raw).toBe(1);
    expect(JSON.parse(rConn.out).error).not.toContain("needs the SQLite workspace face");
    expect(rConn.raw).not.toContain("secret");
    expect(existsSync(join(connHome, "ygl-trees.db"))).toBe(false);
  });

  it("W1-K1/K2: task add (with or without --node)/list/status/cancel/assign/stale enter PG path; bad stale flags stay rc2 before connection", () => {
    // W1-K2: invalid stale day flags fail rc2 BEFORE attempting PG connection
    const badStaleHome = join(HOME, "task-stale-bad");
    for (const badArgs of [
      ["task", "stale", "--doing-days", "x", "--json"],
      ["task", "stale", "--todo-days", "-1", "--json"],
      ["task", "stale", "--doing-days", "--json"],
    ]) {
      const rBad = run(badArgs, {
        YGL_HOME: badStaleHome, YGL_DB_URL: PG, YGL_SESSION: "w1-k2", YGL_NO_UPDATE_CHECK: "1",
      });
      expect(rBad.rc, badArgs.join(" ") + ": " + rBad.raw).toBe(2);
      expect(JSON.parse(rBad.out).error).toMatch(/whole days/);
      expect(rBad.raw).not.toContain("secret");
    }
    expect(existsSync(join(badStaleHome, "ygl-trees.db"))).toBe(false);

    const noSessHome = join(HOME, "task-no-sess");
    for (const noSessArgs of [["task", "list", "--json"], ["task", "stale", "--all", "--json"]]) {
      const rNoSess = run(noSessArgs, {
        YGL_HOME: noSessHome, YGL_DB_URL: PG, YGL_SESSION: "", DSH_SESSION_ID: "", YGL_NO_UPDATE_CHECK: "1",
      });
      expect(rNoSess.rc, rNoSess.raw).toBe(2);
      expect(JSON.parse(rNoSess.out).error).toContain("YGL_SESSION or DSH_SESSION_ID");
    }
    expect(existsSync(join(noSessHome, "ygl-trees.db"))).toBe(false);

    for (const args of [
      ["task", "list"],
      ["task", "stale"],
      ["task", "stale", "--all"],
      ["task", "stale", "--doing-days", "0", "--todo-days", "0"],
      ["task", "add", "probe"],
      ["task", "add", "linked", "--node", "t/k"],
      ["task", "doing", "t1"],
      ["task", "done", "t1"],
      ["task", "todo", "t1"],
      ["task", "reopen", "t1"],
      ["task", "cancel", "t1", "--reason", "why"],
      ["task", "assign", "t1", "alice"],
    ]) {
      const h = join(HOME, "task-pg-" + args.slice(1).join("-").replace(/[^a-z0-9-]/gi, ""));
      const r = run([...args, "--json"], {
        YGL_HOME: h, YGL_DB_URL: PG, YGL_SESSION: "w1-k1", YGL_NO_UPDATE_CHECK: "1",
      });
      expect(r.rc, r.raw).toBe(1);
      expect(JSON.parse(r.out).error).not.toContain("needs the SQLite workspace face");
      expect(r.raw).not.toContain("secret");
      expect(existsSync(join(h, "ygl-trees.db"))).toBe(false);
    }
  });

  it("W1-C1: config list/get/set/reset enter PG business path (session gate, preflight rc2, masked rc1, no SQLite fallback)", () => {
    const noSessHome = join(HOME, "cfg-no-sess");
    const rNoSess = run(["config", "list", "--json"], {
      YGL_HOME: noSessHome, YGL_DB_URL: PG, YGL_SESSION: "", DSH_SESSION_ID: "", YGL_NO_UPDATE_CHECK: "1",
    });
    expect(rNoSess.rc, rNoSess.raw).toBe(2);
    expect(JSON.parse(rNoSess.out).error).toContain("YGL_SESSION or DSH_SESSION_ID");
    expect(existsSync(join(noSessHome, "ygl-trees.db"))).toBe(false);

    // Invalid usage / key / value must return rc=2 before attempting PG connection
    const badHome = join(HOME, "cfg-bad");
    for (const argv of [
      ["config", "get", "no.such.key", "--json"],
      ["config", "set", "eval.pass_threshold", "2", "--json"],
      ["config", "reset", "no.such.key", "--json"],
      ["config", "bogus", "--json"],
    ]) {
      const r = run(argv, { YGL_HOME: badHome, YGL_DB_URL: PG, YGL_SESSION: "w1-c1", YGL_NO_UPDATE_CHECK: "1" });
      expect(r.rc, argv.join(" ") + ": " + r.raw).toBe(2);
      expect(r.raw).not.toContain("secret");
    }
    expect(existsSync(join(badHome, "ygl-trees.db"))).toBe(false);

    // Valid config commands enter PG path (rc=1 unreachable port 1, password masked, not allowlist-refused)
    const connHome = join(HOME, "cfg-conn");
    for (const argv of [
      ["config", "--json"],
      ["config", "list", "--json"],
      ["config", "get", "search.limit", "--json"],
      ["config", "set", "search.limit", "25", "--json"],
      ["config", "reset", "search.limit", "--json"],
    ]) {
      const r = run(argv, { YGL_HOME: connHome, YGL_DB_URL: PG, YGL_SESSION: "w1-c1", YGL_NO_UPDATE_CHECK: "1" });
      expect(r.rc, argv.join(" ") + ": " + r.raw).toBe(1);
      expect(JSON.parse(r.out).error).not.toContain("needs the SQLite workspace face");
      expect(r.raw).not.toContain("secret");
    }
    expect(existsSync(join(connHome, "ygl-trees.db"))).toBe(false);
  });

  it("W1-L1: rel add/rm/list/prune enter PG business path (session gate, preflight rc2, masked rc1, no SQLite fallback)", () => {
    const noSessHome = join(HOME, "rel-no-sess");
    const rNoSess = run(["rel", "list", "--json"], {
      YGL_HOME: noSessHome, YGL_DB_URL: PG, YGL_SESSION: "", DSH_SESSION_ID: "", YGL_NO_UPDATE_CHECK: "1",
    });
    expect(rNoSess.rc, rNoSess.raw).toBe(2);
    expect(JSON.parse(rNoSess.out).error).toContain("YGL_SESSION or DSH_SESSION_ID");
    expect(existsSync(join(noSessHome, "ygl-trees.db"))).toBe(false);

    // Invalid usage / refs / flags must return rc=2 before attempting PG connection
    const badHome = join(HOME, "rel-bad");
    for (const argv of [
      ["rel", "add", "claim:c1", "--json"],
      ["rel", "add", "badref", "claim:c2", "--json"],
      ["rel", "rm", "unknown:x", "claim:c2", "--json"],
      ["rel", "list", "--src", "badref", "--json"],
      ["rel", "prune", "--dry-run=yes", "--json"],
      ["rel", "bogus", "--json"],
    ]) {
      const r = run(argv, { YGL_HOME: badHome, YGL_DB_URL: PG, YGL_SESSION: "w1-l1", YGL_NO_UPDATE_CHECK: "1" });
      expect(r.rc, argv.join(" ") + ": " + r.raw).toBe(2);
      expect(r.raw).not.toContain("secret");
    }
    expect(existsSync(join(badHome, "ygl-trees.db"))).toBe(false);

    // Valid rel commands enter PG path (rc=1 unreachable port 1, password masked, not allowlist-refused)
    const connHome = join(HOME, "rel-conn");
    for (const argv of [
      ["rel", "--json"],
      ["rel", "list", "--json"],
      ["rel", "add", "claim:c1", "claim:c2", "--json"],
      ["rel", "rm", "claim:c1", "claim:c2", "--json"],
      ["rel", "prune", "--dry-run", "--json"],
      ["rel", "prune", "--json"],
    ]) {
      const r = run(argv, { YGL_HOME: connHome, YGL_DB_URL: PG, YGL_SESSION: "w1-l1", YGL_NO_UPDATE_CHECK: "1" });
      expect(r.rc, argv.join(" ") + ": " + r.raw).toBe(1);
      expect(JSON.parse(r.out).error).not.toContain("needs the SQLite workspace face");
      expect(r.raw).not.toContain("secret");
    }
    expect(existsSync(join(connHome, "ygl-trees.db"))).toBe(false);
  });

  it("#205 S5 Slice 3: verify instance cutover-check enters PG read-only path (preflight rc2, session rc2, masked rc1, zero SQLite files)", () => {
    const badHome = join(HOME, "cutover-bad");
    for (const argv of [
      ["verify", "instance", "cutover-check", "stray-arg", "--json"],
      ["verify", "instance", "cutover-check", "--strict=yes", "--json"],
      ["verify", "instance", "cutover-check", "--owner", "--json"],
    ]) {
      const r = run(argv, { YGL_HOME: badHome, YGL_DB_URL: PG, YGL_SESSION: "s5-cutover", YGL_NO_UPDATE_CHECK: "1" });
      expect(r.rc, argv.join(" ") + ": " + r.raw).toBe(2);
      expect(r.raw).not.toContain("secret");
    }
    expect(existsSync(join(badHome, "ygl-trees.db"))).toBe(false);

    const noSessHome = join(HOME, "cutover-no-sess");
    const rNoSess = run(["verify", "instance", "cutover-check", "--json"], {
      YGL_HOME: noSessHome, YGL_DB_URL: PG, YGL_SESSION: "", DSH_SESSION_ID: "", YGL_NO_UPDATE_CHECK: "1",
    });
    expect(rNoSess.rc, rNoSess.raw).toBe(2);
    expect(JSON.parse(rNoSess.out).error).toContain("YGL_SESSION or DSH_SESSION_ID");
    expect(existsSync(join(noSessHome, "ygl-trees.db"))).toBe(false);

    const connHome = join(HOME, "cutover-conn");
    for (const argv of [
      ["verify", "instance", "cutover-check", "--json"],
      ["verify", "instance", "cutover-check", "--strict", "--owner", "alice", "--json"],
    ]) {
      const r = run(argv, { YGL_HOME: connHome, YGL_DB_URL: PG, YGL_SESSION: "s5-cutover", YGL_NO_UPDATE_CHECK: "1" });
      expect(r.rc, argv.join(" ") + ": " + r.raw).toBe(1);
      expect(JSON.parse(r.out).error).not.toContain("needs the SQLite workspace face");
      expect(r.raw).not.toContain("secret");
    }
    expect(existsSync(join(connHome, "ygl-trees.db"))).toBe(false);
  });

  it("#205 S5 Slice 4: verify instance fleet enters PG read-only path (preflight rc2, session rc2, masked rc1, zero SQLite files)", () => {
    const badHome = join(HOME, "fleet-bad");
    for (const argv of [
      ["verify", "instance", "fleet", "stray-arg", "--json"],
      ["verify", "instance", "fleet", "--strict=yes", "--json"],
      ["verify", "instance", "fleet", "--kind", "bogus", "--json"],
      ["verify", "instance", "fleet", "--owner", "--json"],
    ]) {
      const r = run(argv, { YGL_HOME: badHome, YGL_DB_URL: PG, YGL_SESSION: "s5-fleet", YGL_NO_UPDATE_CHECK: "1" });
      expect(r.rc, argv.join(" ") + ": " + r.raw).toBe(2);
      expect(r.raw).not.toContain("secret");
    }
    expect(existsSync(join(badHome, "ygl-trees.db"))).toBe(false);

    const noSessHome = join(HOME, "fleet-no-sess");
    const rNoSess = run(["verify", "instance", "fleet", "--json"], {
      YGL_HOME: noSessHome, YGL_DB_URL: PG, YGL_SESSION: "", DSH_SESSION_ID: "", YGL_NO_UPDATE_CHECK: "1",
    });
    expect(rNoSess.rc, rNoSess.raw).toBe(2);
    expect(JSON.parse(rNoSess.out).error).toContain("YGL_SESSION or DSH_SESSION_ID");
    expect(existsSync(join(noSessHome, "ygl-trees.db"))).toBe(false);

    const connHome = join(HOME, "fleet-conn");
    for (const argv of [
      ["verify", "instance", "fleet", "--json"],
      ["verify", "instance", "fleet", "--strict", "--kind", "pack", "--owner", "alice", "--json"],
    ]) {
      const r = run(argv, { YGL_HOME: connHome, YGL_DB_URL: PG, YGL_SESSION: "s5-fleet", YGL_NO_UPDATE_CHECK: "1" });
      expect(r.rc, argv.join(" ") + ": " + r.raw).toBe(1);
      expect(JSON.parse(r.out).error).not.toContain("needs the SQLite workspace face");
      expect(r.raw).not.toContain("secret");
    }
    expect(existsSync(join(connHome, "ygl-trees.db"))).toBe(false);
  });

  it("db stats in PG mode → pg connection error (not sqlite no-database)", () => {
    const r = run(["db", "stats", "--json"], { YGL_DB_URL: PG });
    expect(r.rc).toBe(1);
    expect(r.raw).not.toMatch(/no database at/);
  });

  it("db path in PG mode → dialect pg + redacted url, rc0", () => {
    const r = run(["db", "path", "--json"], { YGL_DB_URL: PG });
    expect(r.rc).toBe(0);
    const j = JSON.parse(r.out);
    expect(j).toMatchObject({ dialect: "pg" });
    expect(String(j.url)).not.toContain("secret");
  });

  it("doctor in PG mode → pg_connectivity fail + named N/A rows, rc1", () => {
    const r = run(["doctor", "--json"], { YGL_DB_URL: PG });
    expect(r.rc).toBe(1);
    const checks = JSON.parse(r.out);
    const conn = checks.find((c: any) => c.name === "pg_connectivity");
    expect(conn.status).toBe("fail");
    expect(String(conn.detail)).not.toContain("secret");
    expect(checks.filter((c: any) => /N\/A in PG mode/.test(c.detail)).length).toBeGreaterThanOrEqual(8);
  });

  it("webui export against unavailable PG → redacted connection failure, rc1", () => {
    const r = run(["webui", "export", "--json"], { YGL_DB_URL: PG });
    expect(r.rc).toBe(1);
    expect(r.raw).toMatch(/PG operation failed/);
    expect(r.raw).not.toContain("secret");
  });

  it("db init still works without PG env (no regression)", () => {
    const r = run(["db", "init"]);
    expect(r.rc).toBe(0);
    expect(existsSync(join(HOME, "ygl-trees.db"))).toBe(true);
  });
});

describe.skipIf(!HAS_BIN)("#93 B7 PG boot hardening", () => {
  beforeAll(() => { HOME = mkdtempSync(join(tmpdir(), "ygl-b93-")); });
  afterAll(() => rmSync(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  it("#93-② query-string credentials redacted in db path --json", () => {
    const r = run(["db", "path", "--json"], { YGL_DB_URL: "postgres://127.0.0.1:1/ygl?user=alice&password=s3cretPW" });
    expect(r.rc).toBe(0);
    expect(r.out).not.toContain("s3cretPW");
    expect(r.out).toContain("password=***");
  });

  it("#93-② redacted in refusal message (write cmd under PG env)", () => {
    const r = run(["job", "add", "t", "--", "echo", "hi", "--json"], { YGL_DB_URL: "postgres://127.0.0.1:1/ygl?password=s3cretPW&user=alice" });
    expect(r.rc).toBe(2);
    expect(r.raw).not.toContain("s3cretPW");
  });

  it("#93-② redacted in doctor --json connectivity detail", () => {
    const r = run(["doctor", "--json"], { YGL_DB_URL: "postgres://127.0.0.1:1/ygl?user=alice&password=s3cretPW" });
    expect(r.rc).toBe(1);
    expect(r.out).not.toContain("s3cretPW");
  });

  it("PG diagnostics hide credentials and SQLite-only refusals give only target status and length", () => {
    const secret = "fixture-private-value";
    const key = [..."PaSsWoRd"].map(c => "%" + c.charCodeAt(0).toString(16)).join("");
    const targets = [
      { value: "postgres://fixture-user:" + secret + "@127.0.0.1:1/none?application_name=reader&" + key + "=" + secret, valid: true },
      { value: "postgres://fixture-user:" + secret + "@[invalid/none?password=" + secret, valid: false },
    ];
    for (const target of targets) {
      for (const json of [true, false]) {
        for (const [argv, expected] of [
          [["db", "path"], 0],
          [["doctor"], 1],
          [["job", "tick"], 2],
        ] as Array<[string[], number]>) {
          const caseHome = mkdtempSync(join(HOME, "formatting-"));
          const r = run([...argv, ...(json ? ["--json"] : [])], { YGL_HOME: caseHome, YGL_DB_URL: target.value, YGL_NO_UPDATE_CHECK: "1" });
          expect(r.rc, argv.join(" ") + (target.valid ? " valid target" : " invalid target")).toBe(target.valid ? expected : 2);
          expect(r.raw).not.toContain(secret);
          expect(r.raw).not.toContain("fixture-user");
          if (argv[0] === "job") {
            const message = json ? JSON.parse(r.out).error : r.raw;
            expect(message).toContain(`PG mode (YGL_DB_URL is set, ${target.value.length} chars): this command needs the SQLite workspace face`);
            for (const part of ["postgres://", "127.0.0.1:1", "[invalid", "/none", "application_name", "reader"]) {
              expect(r.raw).not.toContain(part);
            }
          }
          if (json) expect(() => JSON.parse(r.out)).not.toThrow();
          expect(existsSync(join(caseHome, "ygl-trees.db"))).toBe(false);
        }
      }
    }
  });

  it("#93-② userinfo + query creds both stripped (redactPgUrl unit)", async () => {
    const { redactPgUrl } = await import("../../../core/database/src/asyncdb");
    const out = redactPgUrl("postgres://bob:hunter2@h:5/db?sslpassword=zz&sslkey=k1&SSLCERT=c2&passfile=pf&x=1");
    expect(out).not.toContain("hunter2");
    expect(out).not.toContain("bob@");
    for (const v of ["zz", "k1", "c2", "pf"]) expect(out).not.toContain(v + "&");
    expect(out).toContain("x=1");
  });

  it("#93-③(a) --db postgres:// refused rc2 pointing to env", () => {
    const r = run(["db", "path", "--db", "postgres://alice:s3cretPW@127.0.0.1:1/y"], {});
    expect(r.rc).toBe(2);
    expect(r.raw).toMatch(/YGL_DB_URL/);
    expect(r.raw).not.toContain("s3cretPW");
  });

  it("#93-③(b) env PG + explicit --db sqlite → fail-closed naming both", () => {
    const secret = "s3cretPW";
    const r = run(["db", "stats", "--db", "x.db", "--json"], { YGL_DB_URL: `postgres://bob:${secret}@127.0.0.1:1/ygl?passfile=pf` });
    expect(r.rc).toBe(2);
    expect(r.raw).toMatch(/conflicting targets/);
    expect(r.raw).toContain("x.db");
    // #464 review: the conflict diagnostic reports only whether the URL is
    // set and its length — no host, credentials, query params, or redacted URL.
    expect(r.raw).toMatch(/\(PG, \d+ chars\)/);
    expect(r.raw).not.toMatch(/postgres/);
    expect(r.raw).not.toContain(secret);
    expect(r.raw).not.toContain("bob");
    expect(r.raw).not.toContain("127.0.0.1");
    expect(r.raw).not.toContain("passfile");
  });

  it("PG db init connection failure is redacted and leaves a fresh home untouched", () => {
    const home = join(HOME, "pg-init-unreachable");
    const r = run(["db", "init", "--json"], { YGL_HOME: home, YGL_DB_URL: PG });
    expect(r.rc).toBe(1);
    expect(JSON.parse(r.out).error).toContain("PG operation failed");
    expect(r.raw).not.toContain("secret");
    expect(r.raw).not.toContain("postgres://");
    expect(existsSync(home)).toBe(false);
  });

  it("PG db init rejects an explicit SQLite path or a SQLite home before connecting", () => {
    expect(run(["db", "init", "--db", "x.db", "--json"], { YGL_DB_URL: PG }).rc).toBe(2);
    const home = join(HOME, "pg-init-conflict");
    expect(run(["db", "init", "--json"], { YGL_HOME: home, YGL_DB_URL: "" }).rc).toBe(0);
    const binding = run(["db", "init", "--json"], { YGL_HOME: home, YGL_DB_URL: PG });
    expect(binding.rc).toBe(2);
    expect(JSON.parse(binding.out).error).toMatch(/existing|SQLite file/);
    expect(existsSync(join(home, "pg-binding.json"))).toBe(false);
  });

  it("#93-① verify self-check under PG env not refused by allowlist", () => {
    const r = run(["verify", "self-check", "--json"], { YGL_DB_URL: "postgres://127.0.0.1:1/ygl" });
    expect(r.rc, r.raw).not.toBe(2);
    expect(r.raw).not.toMatch(/PG mode/);
  });

  it("#93-① matrix PG-leg consistency: no step refused rc2 by boot allowlist", () => {
    // PG init is now an expected-refusal probe; self-check remains a DB-free positive face.
    const steps = [
      ["verify", "self-check", "--json"],
    ];
    for (const args of steps) {
      const r = run(args, { YGL_DB_URL: "postgres://127.0.0.1:1/ygl" });
      const refused = r.rc === 2 && /PG mode/.test(r.raw);
      expect(refused, args.join(" ") + " must not be allowlist-refused").toBe(false);
    }
  });
});

describe.skipIf(!HAS_BIN)("#93 复核补钉（direct-929d02dd/7b99c88e）", () => {
  beforeAll(() => { HOME = mkdtempSync(join(tmpdir(), "ygl-b93b-")); });
  afterAll(() => rmSync(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  it("#93-③ every --db value checked: postgres:// + later sqlite path → rc2", () => {
    const r = run(["db", "stats", "--db", "postgres://alice:pw@127.0.0.1:1/ygl", "--db", "./ygl-trees.db", "--json"], {});
    expect(r.rc).toBe(2);
    expect(r.raw).toMatch(/YGL_DB_URL/);
    expect(r.raw).not.toContain(":pw@");
  });

  it("#93-①(a) matrix pg-stats step fails on dead PG (rc≠0, connect error)", () => {
    // 矩阵 PG 腿新增的 pg-stats 步——对着无监听端口，db stats 必须 rc1 连接错误（名存实亡断根）
    const r = run(["db", "stats", "--json"], { YGL_DB_URL: "postgres://127.0.0.1:1/ygl" });
    expect(r.rc).toBe(1);
    expect(r.raw).not.toMatch(/no database at/);
    expect(r.raw.length).toBeGreaterThan(0);
  });
});

describe("#93-1(b) 矩阵 PG 腿步骤清单钉（删 pg-stats 行 → 本测试红）", () => {
  it("matrix PG leg steps include pg-stats (reads the actual script)", () => {
    const src = readFileSync(resolve(REPO, "scripts/dual-backend-matrix.mjs"), "utf8");
    // PG 腿块：从 pgUrl 分支起截到 legs.push(backend pg)
    const i = src.indexOf("pgHome");
    const j = src.indexOf('backend: "pg"', i);
    const leg = src.slice(i, j);
    expect(leg).toContain('["pg-stats"');
    expect(leg).toContain('["pg-stats"');
    // 监督席 direct-51eb5832：env 断言**绑定 pg-stats 行本身**——只在其它步带 env 而
    // pg-stats 被剥掉时本测试必须红（db stats 读 SQLite 空转不再隐形）。
    const pgStatsLine = leg.split("\n").find((l) => l.includes('["pg-stats"'));
    expect(pgStatsLine, "pg-stats step line not found in PG leg").toBeTruthy();
    expect(pgStatsLine).toContain('"db", "stats", "--json"');
    expect(pgStatsLine).toContain("YGL_DB_URL: pgUrl"); // pg-stats 这一行必须带 PG env
});
});

describe.skipIf(!HAS_BIN)("#176 S5: skill refs on PG and permanent SQLite boundaries", () => {
  let s5Home = "";
  beforeAll(() => { s5Home = mkdtempSync(join(tmpdir(), "ygl-b7-s5-")); });
  afterAll(() => rmSync(s5Home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  it("skill refs enters PG path: usage errors rc2 before connect, missing session rc2, valid args masked rc1, zero SQLite", () => {
    const badHome = join(s5Home, "refs-bad");
    for (const argv of [
      ["skill", "refs", "--json"],
      ["skill", "refs", "add", "--json"],
      ["skill", "refs", "add", "alpha", "--json"],
      ["skill", "refs", "show", "--json"],
      ["skill", "refs", "show", "alpha", "--json"],
    ]) {
      const r = run(argv, { YGL_HOME: badHome, YGL_DB_URL: PG, YGL_SESSION: "s5-refs", YGL_NO_UPDATE_CHECK: "1" });
      expect(r.rc, argv.join(" ") + ": " + r.raw).toBe(2);
      expect(JSON.parse(r.out).error).toContain("usage: skill refs");
      expect(r.raw).not.toContain("secret");
    }
    expect(existsSync(join(badHome, "ygl-trees.db"))).toBe(false);

    const noSessHome = join(s5Home, "refs-no-sess");
    const rNoSess = run(["skill", "refs", "alpha", "--json"], {
      YGL_HOME: noSessHome, YGL_DB_URL: PG, YGL_SESSION: "", DSH_SESSION_ID: "", YGL_NO_UPDATE_CHECK: "1",
    });
    expect(rNoSess.rc, rNoSess.raw).toBe(2);
    expect(JSON.parse(rNoSess.out).error).toContain("YGL_SESSION or DSH_SESSION_ID");
    expect(existsSync(join(noSessHome, "ygl-trees.db"))).toBe(false);

    const connHome = join(s5Home, "refs-conn");
    for (const argv of [
      ["skill", "refs", "alpha", "--json"],
      ["skill", "refs", "show", "alpha", "guide.md", "--json"],
      ["skill", "refs", "add", "alpha", "guide.md", "--body", "hi", "--json"],
    ]) {
      const r = run(argv, { YGL_HOME: connHome, YGL_DB_URL: PG, YGL_SESSION: "s5-refs", YGL_NO_UPDATE_CHECK: "1" });
      expect(r.rc, argv.join(" ") + ": " + r.raw).toBe(1);
      expect(JSON.parse(r.out).error).not.toContain("needs the SQLite workspace face");
      expect(r.raw).not.toContain("secret");
    }
    expect(existsSync(join(connHome, "ygl-trees.db"))).toBe(false);
  });

  it("all documented W1 permanent SQLite boundary commands stay refused rc2 with actionable next-step guidance and zero SQLite", () => {
    const boundaryHome = join(s5Home, "perm-boundaries");
    const permanentBoundaryCases: Array<{ argv: string[]; expectAlt: RegExp }> = [
      { argv: ["skill", "init", "demo", "--json"], expectAlt: /skill add\/import on PG/ },
      { argv: ["agent", "ask", "what is next", "--json"], expectAlt: /agent brief\/log\/metrics\/match on PG/ },
      { argv: ["plugin", "list", "--json"], expectAlt: /~\/\.ygl-trees\/plugins/ },
      { argv: ["plugin", "init", "demo", "--json"], expectAlt: /~\/\.ygl-trees\/plugins/ },
      { argv: ["project", "sync", "demo", "--json"], expectAlt: /db migrate pg\/snapshot\/export on PG/ },
      { argv: ["db", "sql", "SELECT 1", "--json"], expectAlt: /PG db ops \(stats\/path\/upgrade\/bind-pg\/export\/import\/init\/snapshot\)/ },
      { argv: ["db", "reset", "--json"], expectAlt: /PG db ops/ },
      { argv: ["db", "export-markdown", "--json"], expectAlt: /PG db ops/ },
      { argv: ["db", "obsidian", "--json"], expectAlt: /PG db ops/ },
      { argv: ["db", "time-travel", "--json"], expectAlt: /PG db ops/ },
      { argv: ["db", "timeline", "--json"], expectAlt: /PG db ops/ },
      { argv: ["db", "dups", "--json"], expectAlt: /PG db ops/ },
      { argv: ["db", "unlock", "--json"], expectAlt: /PG db ops/ },
      { argv: ["db", "workspace", "--json"], expectAlt: /PG db ops/ },
      { argv: ["db", "unarchive", "--json"], expectAlt: /PG db ops/ },
      { argv: ["verify", "submit", "--json"], expectAlt: /db snapshot -> verify run\/self-check or verify instance\/lease\/pack on PG/ },
      { argv: ["verify", "prepare", "m1", "--json"], expectAlt: /verify instance\/lease\/pack on PG/ },
      { argv: ["verify", "list", "--json"], expectAlt: /verify instance\/lease\/pack on PG/ },
      { argv: ["verify", "report", "r1", "--json"], expectAlt: /verify instance\/lease\/pack on PG/ },
      { argv: ["verify", "archive", "r1", "--json"], expectAlt: /verify instance\/lease\/pack on PG/ },
      { argv: ["verify", "trace", "s1", "--json"], expectAlt: /verify instance\/lease\/pack on PG/ },
      { argv: ["verify", "graduate", "s1", "--json"], expectAlt: /verify instance\/lease\/pack on PG/ },
      { argv: ["verify", "prune", "--json"], expectAlt: /verify instance\/lease\/pack on PG/ },
      { argv: ["job", "tick", "--json"], expectAlt: /external scheduler \/ PG job list\/show\/logs/ },
    ];
    for (const { argv, expectAlt } of permanentBoundaryCases) {
      const r = run(argv, { YGL_HOME: boundaryHome, YGL_DB_URL: PG, YGL_SESSION: "s5-boundary", YGL_NO_UPDATE_CHECK: "1" });
      expect(r.rc, argv.join(" ") + ": " + r.raw).toBe(2);
      const err: string = JSON.parse(r.out).error;
      expect(err, argv.join(" ")).toContain("PG mode");
      expect(err, argv.join(" ")).toContain("unset YGL_DB_URL to run on local SQLite");
      expect(err, argv.join(" ")).toMatch(expectAlt);
      expect(err, argv.join(" ")).toContain("patrol list/findings/add/rm/run/ack/fp/fix");
      expect(err, argv.join(" ")).toContain("library list/show");
      expect(err, argv.join(" ")).toContain("skill add/import/list/show/match/rm/enable/disable/link/refs");
      expect(err, argv.join(" ")).toContain("ingest");
      expect(r.raw, argv.join(" ")).not.toContain("secret");
    }
    expect(existsSync(join(boundaryHome, "ygl-trees.db"))).toBe(false);
  });

  it("PG project/tree use --global and project rm --force refusals include actionable next steps without creating SQLite", () => {
    const flagHome = join(s5Home, "perm-flag-boundaries");
    const cases: Array<{ argv: string[]; expectMsg: RegExp; expectNext: RegExp }> = [
      {
        argv: ["project", "use", "demo", "--global", "--json"],
        expectMsg: /PG project use does not support --global; selection is session-scoped/,
        expectNext: /next: drop --global to select the project for the current session/,
      },
      {
        argv: ["tree", "use", "demo", "--global", "--json"],
        expectMsg: /PG tree use does not support --global; selection is session-scoped/,
        expectNext: /next: drop --global to select the tree for the current session/,
      },
      {
        argv: ["project", "rm", "demo", "--force", "--json"],
        expectMsg: /project rm --force \(hard delete\) is not available/,
        expectNext: /drop --force to archive/,
      },
    ];
    for (const { argv, expectMsg, expectNext } of cases) {
      const r = run(argv, { YGL_HOME: flagHome, YGL_DB_URL: PG, YGL_SESSION: "s5-flag-boundary", YGL_NO_UPDATE_CHECK: "1" });
      expect(r.rc, argv.join(" ") + ": " + r.raw).toBe(2);
      const err: string = JSON.parse(r.out).error;
      expect(err, argv.join(" ")).toMatch(expectMsg);
      expect(err, argv.join(" ")).toMatch(expectNext);
      expect(r.raw, argv.join(" ")).not.toContain("secret");
    }
    expect(existsSync(join(flagHome, "ygl-trees.db"))).toBe(false);
  });
});
