/**
 * B8 real PG: `webui export` and the read-only dashboard on a PG workspace (#176 W2-S6).
 *
 * The same data is written through the CLI to a SQLite workspace and to an isolated PG database. The dashboard
 * payload must be the same on both backends (one reader over one snapshot), nothing may be written to PG, and
 * the write endpoints must refuse by name. `serve` is driven over real HTTP on the loopback interface.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import { Client } from "pg";

const root = resolve(__dirname, "../../../..");
const bin = join(root, "dist/bundle/bin.cjs");
const adminUrl = process.env.B8_TEST_PG_ADMIN_URL || "";
const session = "session-deadbeefcafe1760";
const project = "panel-project";
const secret = "w2-s6-synthetic-config-value";

type CliResult = { rc: number; json: any; output: string };

/** Rows differ by generated id and timestamp across two workspaces; compare the stable projection of each. */
function stable(value: any): any {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    const out: Record<string, any> = {};
    for (const key of Object.keys(value).sort()) {
      if (/^(id|db|workspace|session|created|updated|retrieved_at|status_at|content_hash|url_hash|sha256)$/.test(key)) continue;
      out[key] = stable(value[key]);
    }
    return out;
  }
  return value;
}

describe.skipIf(!adminUrl)("B8 real PG webui (W2-S6, read-only dashboard, isolated database)", () => {
  let scratch: string, sqliteHome: string, pgHome: string, dbName: string, target: string;
  let admin: Client | undefined, client: Client | undefined;
  let sqlite: any, pg: any;

  function cli(args: string[], home: string, url?: string, extra: Record<string, string> = {}): CliResult {
    const env: Record<string, string | undefined> = { ...process.env, YGL_HOME: home, YGL_SESSION: session, YGL_NO_UPDATE_CHECK: "1", ...extra };
    for (const key of ["YGL_PG_URL", "YGL_DB_URL", "YGL_PROJECT", "YGL_TREE", "DSH_SESSION_ID", "NODE_OPTIONS"]) delete env[key];
    if (url) env.YGL_DB_URL = url;
    const r = spawnSync(process.execPath, [bin, ...args, "--json"], { cwd: root, env, encoding: "utf8", timeout: 120_000 });
    if (r.error) throw r.error;
    expect(r.stdout, r.stderr).not.toBe("");
    return { rc: r.status ?? -1, json: JSON.parse(r.stdout), output: r.stdout + r.stderr };
  }
  function ok(args: string[], home: string, url?: string): any {
    const r = cli(args, home, url);
    expect(r.rc, r.output).toBe(0);
    return r.json;
  }
  /** One fixture, built with the CLI on SQLite, then carried into PG through the merged export → import chain (#463/#464):
   *  the two workspaces then hold the same rows, ids included, so the dashboard comparison is exact. Returns the ids
   *  the payload refers to by role. */
  function seed(home: string): Record<string, string> {
    ok(["db", "init"], home);
    ok(["project", "new", project, "-q", "面板是否按后端等价"], home);
    ok(["tree", "new", "wt"], home);
    ok(["node", "add", "root", "--tree", "wt"], home);
    ok(["node", "add", "leaf", "--tree", "wt", "--tier", "1"], home);
    ok(["node", "link", "root", "leaf", "-t", "wt"], home);
    ok(["node", "index", "-t", "wt"], home);
    ok(["research", "source", "add", "--title", "来源A", "--url", "https://example.invalid/a", "--abstract", "摘要", "--relevance", "4", "--confidence", "A", "-p", project], home);
    const source = ok(["research", "source", "list", "-p", project], home)[0].id;
    ok(["research", "evidence", "add", source, "--quote", "关键摘录原文", "--locator", "§2", "-p", project], home);
    ok(["research", "claim", "add", "单测断言：面板可用", "-p", project], home);
    const evidence = ok(["research", "evidence", "list", "-p", project], home)[0].id;
    const claim = ok(["research", "claim", "list", "-p", project], home)[0].id;
    ok(["research", "claim", "link", claim, evidence, "supports", "-p", project], home);
    ok(["task", "add", "面板任务", "-p", project], home);
    ok(["produce", "outline", "大纲", "-p", project], home);
    ok(["kb", "add", "--title", "笔记一", "--body", "正文", "-p", project], home);
    ok(["skill", "import", join(root, "skills/ygl-trees-quickstart/SKILL.md")], home);
    ok(["rel", "add", "node:wt/root", "claim:" + claim], home);
    ok(["rel", "add", "kb:笔记一", "claim:" + claim], home);
    ok(["project", "use", project], home);
    ok(["tree", "use", "wt"], home);
    return { source, evidence, claim };
  }
  /** Every generated id becomes its role, so two workspaces holding the same data compare equal. */
  function byRole(value: any, ids: Record<string, string>): any {
    const map = new Map(Object.entries(ids).map(([role, id]) => [id, "@" + role]));
    const walk = (v: any): any => Array.isArray(v) ? v.map(walk)
      : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, walk(v[k])]))
      : typeof v === "string" ? v.replace(/[0-9a-f]{10}/g, (hex) => map.get(hex) ?? "#") : v;
    return walk(stable(value));
  }
  function payload(home: string, url?: string, name: string): any {
    const file = join(scratch, name);
    const r = ok(["webui", "export", "--out", file], home, url);
    expect(r.bytes).toBeGreaterThan(0);
    return JSON.parse(readFileSync(file, "utf8"));
  }
  async function serve(url: string | undefined, home = pgHome): Promise<{ base: string; stop: () => Promise<void> }> {
    const port = await new Promise<number>((yes, no) => {
      const s = createServer();
      s.once("error", no);
      s.listen(0, "127.0.0.1", () => { const { port: p } = s.address() as { port: number }; s.close(() => yes(p)); });
    });
    const env: Record<string, string | undefined> = { ...process.env, YGL_HOME: home, YGL_SESSION: session, YGL_NO_UPDATE_CHECK: "1" };
    for (const key of ["YGL_PG_URL", "YGL_DB_URL", "YGL_PROJECT", "YGL_TREE", "DSH_SESSION_ID", "NODE_OPTIONS"]) delete env[key];
    if (url) env.YGL_DB_URL = url;
    const child = spawn(process.execPath, [bin, "webui", "serve", "--port", String(port)], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    let log = "";
    child.stdout!.on("data", (d) => { log += String(d); });
    child.stderr!.on("data", (d) => { log += String(d); });
    const base = `http://127.0.0.1:${port}`;
    const stop = () => child.exitCode !== null || child.signalCode !== null ? Promise.resolve()
      : new Promise<void>(yes => { child.once("exit", () => yes()); child.kill(); });
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null) throw new Error("serve exited early: " + log);
      try {
        const r = await fetch(base + "/", { signal: AbortSignal.timeout(1000) });
        await r.arrayBuffer();
        if (r.ok) return { base, stop };
      } catch { /* not listening yet */ }
      await new Promise((yes) => setTimeout(yes, 100));
    }
    await stop();
    throw new Error("dashboard did not start: " + log);
  }

  beforeAll(async () => {
    mkdirSync(join(root, "tmp"), { recursive: true });
    scratch = mkdtempSync(join(root, "tmp", "w2-s6-webui-"));
    sqliteHome = join(scratch, "sqlite-home");
    pgHome = join(scratch, "pg-home");
    dbName = "w2_s6_" + randomUUID().replaceAll("-", "");
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query("CREATE DATABASE " + dbName);
    const u = new URL(adminUrl);
    u.pathname = "/" + dbName;
    target = u.toString();
    client = new Client({ connectionString: target });
    await client.connect();
    const ids = seed(sqliteHome);
    sqlite = { ids, data: payload(sqliteHome, undefined, "sqlite-panel.json") };
    // Carry the very same rows into an EMPTY PG database (W2-S1 export → W2-S2 import migrates and binds it; `db init` first would
    // make the target non-empty and the import refuses that). Session selection keys are not exported,
    // so the dashboard's session selection is set again on the PG side with the same value.
    const dump = join(scratch, "fixture.sql");
    ok(["db", "export", dump], sqliteHome);
    ok(["db", "import", dump], pgHome, target);
    ok(["project", "use", project], pgHome, target);
    ok(["tree", "use", "wt"], pgHome, target);
    pg = { ids, data: payload(pgHome, target, "pg-panel.json") };
  }, 240_000);

  afterAll(async () => {
    try {
      await client?.end();
      if (dbName) await admin?.query("DROP DATABASE IF EXISTS " + dbName);
    } finally {
      await admin?.end();
      if (scratch) rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 60_000);

  it("webui export on PG equals the SQLite dashboard for the same data", () => {
    const a = (v: any) => JSON.stringify(byRole(v, sqlite.ids));
    const b = (v: any) => JSON.stringify(byRole(v, pg.ids));
    for (const key of ["tree", "tree_selection_source", "claims", "sources", "evidence", "claim_evidence", "tasks", "artifacts", "knowledge_graph"]) {
      expect(b(pg.data[key]), key).toBe(a(sqlite.data[key]));
    }
    for (const key of ["project", "current_project", "selection_source", "top_skills", "recent_notes", "unverified_claims", "next_actions"]) {
      expect(b(pg.data.brief[key]), "brief." + key).toBe(a(sqlite.data.brief[key]));
    }
    // The import and PG selection commands generate their own audit events.
    // Local maintenance identity is deliberately excluded from PG migration and mirror data.
    const { events: pgEvents, workspace_identity: pgIdentity, ...pgCounts } = pg.data.brief.counts;
    const { events: sqliteEvents, workspace_identity: sqliteIdentity, ...sqliteCounts } = sqlite.data.brief.counts;
    expect(sqliteIdentity).toBe(1);
    expect(pgIdentity).toBe(0);
    expect(pgCounts).toEqual(sqliteCounts);
    expect(pgEvents).toBeGreaterThanOrEqual(sqliteEvents);
    expect(pg.data.brief.selection_source).toBe("session");
  });

  it("agent brief shares the SQLite projection and leaves PG state intact", async () => {
    const state = async () => (await client!.query(
      "SELECT (SELECT COUNT(*) FROM events) AS events, (SELECT pg_catalog.json_agg(meta ORDER BY key) FROM meta) AS meta",
    )).rows[0];
    const before = await state();
    const binding = readFileSync(join(pgHome, "pg-binding.json"));
    const selected = ok(["agent", "brief", "--project", project], pgHome, target);
    const expected = ok(["agent", "brief", "--project", project], sqliteHome);
    for (const key of ["project", "current_project", "selection_source", "top_skills", "recent_notes", "unverified_claims", "next_actions"]) {
      expect(selected[key], key).toEqual(expected[key]);
    }
    expect(selected).toMatchObject({ current_project: project, selection_source: "flag", db: null });
    expect(ok(["agent", "brief"], pgHome, target)).toMatchObject({ current_project: project, selection_source: "session" });
    const unknown = cli(["agent", "brief", "--project", "missing-project"], pgHome, target);
    expect(unknown).toMatchObject({ rc: 1, json: { error: "project not found: missing-project" } });
    expect(await state()).toEqual(before);
    expect(readFileSync(join(pgHome, "pg-binding.json"))).toEqual(binding);
    expect(existsSync(join(pgHome, "ygl-trees.db"))).toBe(false);
  });

  it("agent log and agent metrics read PG snapshots without writing PG or local SQLite", async () => {
    const state = async () => (await client!.query(
      "SELECT (SELECT COUNT(*) FROM events) AS events, (SELECT pg_catalog.json_agg(meta ORDER BY key) FROM meta) AS meta",
    )).rows[0];
    const before = await state();
    const binding = readFileSync(join(pgHome, "pg-binding.json"));

    const logs = ok(["agent", "log", "--limit", "5"], pgHome, target) as Array<{ ts: string; seq?: number | null; kind: string; payload: string }>;
    expect(Array.isArray(logs)).toBe(true);
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.length).toBeLessThanOrEqual(5);
    for (let i = 1; i < logs.length; i += 1) {
      expect(logs[i - 1]!.ts >= logs[i]!.ts).toBe(true);
    }
    const usage = ok(["agent", "log", "--usage"], pgHome, target);
    expect(usage).toMatchObject({ calls: expect.any(Number), inputTokens: expect.any(Number), outputTokens: expect.any(Number) });

    const pgMetrics = ok(["agent", "metrics"], pgHome, target);
    const sqliteMetrics = ok(["agent", "metrics"], sqliteHome);
    expect(pgMetrics.knowledge.total_notes).toBe(sqliteMetrics.knowledge.total_notes);
    expect(pgMetrics.research).toEqual(sqliteMetrics.research);
    expect(pgMetrics.skills).toEqual(sqliteMetrics.skills);
    expect(pgMetrics.trees).toEqual(sqliteMetrics.trees);

    const refusedAsk = cli(["agent", "ask", "what projects"], pgHome, target);
    expect(refusedAsk.rc).toBe(2);

    expect(await state()).toEqual(before);
    expect(readFileSync(join(pgHome, "pg-binding.json"))).toEqual(binding);
    expect(existsSync(join(pgHome, "ygl-trees.db"))).toBe(false);
  });

  it("reads PG without writing it, the binding, or any SQLite workspace", async () => {
    const counts = async () => (await client!.query("SELECT (SELECT count(*) FROM events) AS events, (SELECT count(*) FROM projects) AS projects")).rows[0];
    const before = await counts();
    const binding = join(pgHome, "pg-binding.json");
    const bindingBefore = readFileSync(binding);
    payload(pgHome, target, "pg-panel-again.json");
    expect(await counts()).toEqual(before);
    expect(readFileSync(binding)).toEqual(bindingBefore);
    expect(existsSync(join(pgHome, "ygl-trees.db"))).toBe(false);
    expect(readdirSync(pgHome).filter((f) => /\.sqlite$|\.db$/.test(f))).toEqual([]);
  });

  it("serve: /api/data and /api/node read a PG snapshot; write endpoints refuse by name", async () => {
    const s = await serve(target);
    try {
      const data = await (await fetch(s.base + "/api/data")).json();
      expect(data.brief.current_project).toBe(project);
      expect(data.tree.nodes.map((n: any) => n.key)).toEqual(["root", "leaf"]);
      const node = await fetch(s.base + "/api/node?tree=wt&key=leaf");
      expect(node.status).toBe(200);
      const detail = await node.json();
      expect(detail.node.key).toBe("leaf");
      expect(detail.parents.map((p: any) => p.key)).toEqual(["root"]);
      expect(detail.can).toBeDefined();
      expect((await fetch(s.base + "/api/node?tree=wt&key=missing")).status).toBe(404);
      const task = await fetch(s.base + "/api/task", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "any", status: "doing" }) });
      expect(task.status).toBe(403);
      expect((await task.json()).error).toMatch(/read-only snapshot/);
      const material = await fetch(s.base + "/api/verify/material", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(material.status).toBe(403);
      const artifact = await fetch(s.base + "/api/artifact?id=" + data.artifacts[0].id);
      expect(artifact.status).toBe(200);
      expect((await artifact.json()).content).toContain(project);
      expect(existsSync(join(pgHome, "verify", ".list-index.sqlite"))).toBe(false);
      expect((await fetch(s.base + "/")).status).toBe(200);
    } finally { await s.stop(); }
  }, 120_000);

  it("serve: verifier lists, pagination and details match SQLite without changing the PG workspace", async () => {
    const report = (run_id: string, overall: string, finished: string) => ({ run_id, spec_id: "spec_panel", overall, finished });
    const first = report("run_first", "PASS", "2026-12-12T00:00:00Z");
    const latest = report("run_latest", "FAIL", "2026-12-13T00:00:00Z");
    const archive = { archive_id: "arc_latest", filename: "run_latest.zip", created: latest.finished };
    const spec = { spec_id: "spec_panel", spec_version: 1, title: "面板验证" };
    for (const home of [sqliteHome, pgHome]) {
      const root = join(home, "verify");
      for (const dir of ["reports", "archives", "specs/spec_panel"]) mkdirSync(join(root, dir), { recursive: true });
      for (const row of [first, latest]) writeFileSync(join(root, "reports", row.run_id + ".json"), JSON.stringify(row));
      writeFileSync(join(root, "archives", "run_latest.json"), JSON.stringify({ archives: [archive] }));
      writeFileSync(join(root, "specs", "spec_panel", "spec.json"), JSON.stringify(spec));
    }
    const state = async () => (await client!.query(
      "SELECT (SELECT count(*) FROM events) AS events, (SELECT json_agg(meta ORDER BY key) FROM meta) AS meta",
    )).rows;
    const before = await state();
    const bindingPath = join(pgHome, "pg-binding.json");
    const binding = readFileSync(bindingPath);
    const sqliteServer = await serve(undefined, sqliteHome);
    try {
      const pgServer = await serve(target);
      try {
        const get = async (base: string, path: string) => {
          const res = await fetch(base + path, { signal: AbortSignal.timeout(10_000) });
          return { status: res.status, body: await res.json() };
        };
        const both = async (path: string) => {
          const [sq, pg] = await Promise.all([get(sqliteServer.base, path), get(pgServer.base, path)]);
          expect(pg, path).toEqual(sq);
          return pg;
        };
        const listPath = "/api/verify/reports?spec=spec_panel&limit=1";
        const [page, detail] = await Promise.all([
          both(listPath), both("/api/verify/report?run=run_latest"),
        ]);
        expect(page).toMatchObject({ status: 200, body: {
          items: [{ run_id: "run_latest", archived: 1 }], total: 2, next_cursor: expect.any(String),
        } });
        expect(detail).toEqual({ status: 200, body: { report: latest, archives: [archive], source_warning: null } });
        expect(await both(listPath + "&cursor=" + encodeURIComponent(page.body.next_cursor))).toMatchObject({
          status: 200, body: { items: [{ run_id: "run_first", archived: 0 }], total: 2, next_cursor: null },
        });
        expect(await both("/api/verify/reports?spec=spec_panel&only_bad=1")).toMatchObject({
          status: 200, body: { items: [{ run_id: "run_latest" }], total: 1, next_cursor: null },
        });
        expect(await both("/api/verify/archives")).toMatchObject({ status: 200, body: {
          items: [{ run_id: "run_latest", archive_id: "arc_latest" }], total: 1, next_cursor: null,
        } });
        expect(await both("/api/verify/specs")).toMatchObject({ status: 200, body: [
          { spec_id: "spec_panel", runs: 2, last_run: "run_latest" },
        ] });
        expect(await both("/api/verify/reports?limit=0")).toMatchObject({ status: 400 });
        expect(await both("/api/verify/report?run=missing")).toMatchObject({ status: 404 });
        const write = await fetch(pgServer.base + "/api/verify/run", { method: "POST", body: "{}" });
        expect(write.status).toBe(403);
        expect((await write.json()).error).toMatch(/read-only snapshot/);
        expect(await state()).toEqual(before);
        expect(readFileSync(bindingPath)).toEqual(binding);
        expect(existsSync(join(pgHome, "ygl-trees.db"))).toBe(false);
        expect(existsSync(join(pgHome, "verify", ".list-index.sqlite"))).toBe(true);
      } finally { await pgServer.stop(); }
    } finally { await sqliteServer.stop(); }
  }, 120_000);

  it("SSE emits current PG data and picks up an external task write", async () => {
    const s = await serve(target);
    const abort = new AbortController();
    try {
      const r = await fetch(s.base + "/api/events", { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)]) });
      expect(r.status).toBe(200);
      const reader = r.body!.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      async function nextData(): Promise<any> {
        for (;;) {
          const boundary = buffer.indexOf("\n\n");
          if (boundary >= 0) {
            const frame = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const data = frame.split("\n").find(line => line.startsWith("data: "));
            if (data) return JSON.parse(data.slice(6));
            continue;
          }
          const chunk = await reader.read();
          if (chunk.done) throw new Error("dashboard closed its event stream");
          buffer += chunk.value;
        }
      }
      expect((await nextData()).brief.current_project).toBe(project);
      const task = ok(["task", "add", "SSE event from another process", "-p", project], pgHome, target);
      for (;;) {
        const data = await nextData();
        if (data.tasks.some((row: any) => row.id === task.id)) break;
      }
    } finally {
      abort.abort();
      await s.stop();
    }
  }, 30_000);

  it("a failed PG read answers 503 with a redacted reason", async () => {
    const wrong = new URL(target);
    wrong.pathname = "/" + dbName + "_missing";
    const s = await serve(wrong.toString(), join(scratch, "unbound-home"));
    try {
      const r = await fetch(s.base + "/api/data");
      expect(r.status).toBe(503);
      const body = await r.json();
      expect(body.error).toBeTruthy();
      expect(JSON.stringify(body)).not.toContain(wrong.toString());
      expect(JSON.stringify(body)).not.toContain("127.0.0.1");
    } finally { await s.stop(); }
  }, 120_000);

  it("secret config and secret audit payloads never reach the dashboard", async () => {
    await client!.query("INSERT INTO config(key,value,updated) VALUES ('decision_model_llm_token',$1,'2026-12-13T00:00:00Z')", [secret]);
    await client!.query("INSERT INTO events(id,ts,kind,entity_id,payload) VALUES ('w2-s6-fixture','2026-12-13T00:00:00Z','config.set','decision_model_llm_token',$1)", [secret]);
    try {
      expect(JSON.stringify(payload(pgHome, target, "pg-panel-secret.json"))).not.toContain(secret);
    } finally {
      await client!.query("DELETE FROM events WHERE id='w2-s6-fixture'");
      await client!.query("DELETE FROM config WHERE key='decision_model_llm_token'");
    }
  });
});
