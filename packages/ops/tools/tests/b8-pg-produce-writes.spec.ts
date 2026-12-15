/**
 * Real PG acceptance for #176 W1-P2: produce writes on PG (section / spec / design / export).
 * Also covers outline (W1-P3). Supply B8_TEST_PG_ADMIN_URL to run.
 *
 * One SQLite fixture is seeded, migrated with the official migrateToPg, and the same
 * file is copied into the SQLite home: both backends then run the SAME write commands
 * from the SAME starting state. Deterministic values are compared field by field;
 * ids and timestamps that embed a clock are compared by shape, count and relation.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DB } from "../../../core/database/src/db";
import { migrateToPg } from "../src/pgsync";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");
const adminUrl = process.env.B8_TEST_PG_ADMIN_URL || "";

let dir = "", pgHome = "", sqHome = "", exportDir = "", target = "", dbName = "";
let admin: any, client: any;
let sqDbPath = "";

const cleanEnv = () => {
  const env = { ...process.env };
  for (const key of ["YGL_DB_URL", "YGL_PG_URL", "YGL_PROJECT", "YGL_SESSION", "DSH_SESSION_ID", "NODE_OPTIONS"]) delete env[key];
  return env;
};

function cli(backend: "pg" | "sqlite", args: string[], overrides: Record<string, string> = {}, frozenAt?: number) {
  const preload = frozenAt === undefined ? [] : ["--require", join(dir, "frozen-clock.cjs")];
  const r = spawnSync(process.execPath, [...preload, BIN, ...args], {
    cwd: exportDir,
    encoding: "utf8",
    timeout: 20_000,
    env: {
      ...cleanEnv(),
      YGL_HOME: backend === "pg" ? pgHome : sqHome,
      ...(backend === "pg" ? { YGL_DB_URL: target } : {}),
      YGL_SESSION: "b8-produce-w",
      YGL_PROJECT: "alpha",
      YGL_NO_UPDATE_CHECK: "1",
      ...overrides,
      ...(frozenAt === undefined ? {} : { B8_PRODUCE_FROZEN_MS: String(frozenAt) }),
    },
  });
  return { rc: r.status ?? -1, out: r.stdout || "", err: r.stderr || "", text: (r.stdout || "") + (r.stderr || "") };
}

const json = (r: ReturnType<typeof cli>) => {
  expect(r.rc, r.text).toBe(0);
  // A usage error (e.g. a flag the parser did not see) yields the human channel; name it.
  return JSON.parse(r.out.startsWith("{") ? r.out : (() => { throw new Error("expected --json output, got:\n" + r.text); })());
};

function seedFixture(db: DB) {
  const t1 = "2026-11-01T10:00:00.000Z";
  db.run("INSERT INTO projects(id,name,question,status,created,updated) VALUES(?,?,?,?,?,?)", ["p-alpha", "alpha", "can PG write artifacts?", "active", t1, t1]);
  db.run("INSERT INTO projects(id,name,question,status,created,updated) VALUES(?,?,?,?,?,?)", ["p-beta", "beta", "other project", "active", t1, t1]);
  db.run("INSERT INTO projects(id,name,question,status,created,updated) VALUES(?,?,?,?,?,?)", ["p-arch", "old-arch", "frozen", "archived", t1, t1]);
  const t2 = "2026-11-02T10:00:00.000Z";
  for (const [id, pid, text, status, created] of [
    ["c-z", "p-alpha", "待确认", "unverified", t2],
    ["c-b", "p-alpha", "存疑", "contested", t1],
    ["c-a", "p-alpha", "往来已核对", "supported", t1],
    ["c-c", "p-alpha", "旧口径已推翻", "refuted", t2],
    ["c-other", "p-beta", "foreign claim", "supported", t1],
  ]) {
    db.run("INSERT INTO claims(id,project_id,text,status,created,content_hash) VALUES(?,?,?,?,?,?)", [id, pid, text, status, created, id]);
  }
  db.run("INSERT INTO sources(id,project_id,title,url_hash,retrieved_at) VALUES(?,?,?,?,?)", ["s-alpha", "p-alpha", "核对记录", "url-alpha", t1]);
  db.run("INSERT INTO sources(id,project_id,title,url_hash,retrieved_at) VALUES(?,?,?,?,?)", ["s-beta", "p-beta", "foreign source", "url-beta", t1]);
  for (const [id, pid, source, quote] of [
    ["e-b", "p-alpha", "s-alpha", "对".repeat(90)],
    ["e-a", "p-alpha", "s-alpha", "完成   核对"],
    ["e-other", "p-beta", "s-beta", "foreign evidence"],
  ]) {
    db.run("INSERT INTO evidence(id,project_id,source_id,quote,created,content_hash) VALUES(?,?,?,?,?,?)", [id, pid, source, quote, t1, id]);
  }
  db.run("INSERT INTO projects(id,name,created,updated) VALUES(?,?,?,?)", ["p-empty", "empty", t1, t1]);
  db.run("INSERT INTO claim_evidence(claim_id,evidence_id) VALUES(?,?),(?,?)", ["c-a", "e-b", "c-a", "e-a"]);
  for (const [id, from, to] of [["r-local", "c-c", "c-a"], ["r-foreign", "c-z", "c-other"]]) {
    db.run("INSERT INTO relations(id,src_type,src_id,dst_type,dst_id,rel) VALUES(?,'claim',?,'claim',?,'superseded-by')", [id, from, to]);
  }
  for (const [id, ts, claim, seq, payload] of [
    ["eval-middle", t2, "c-a", 5, '{"model_confidence":2,"label":"same-time old"}'],
    ["eval-a", t2, "c-a", 7, '{"model_confidence":4,"label":"latest model"}'],
    ["eval-z", t2, "c-a", null, '{"model_confidence":3,"label":"same-time no seq"}'],
    ["eval-backdated", t1, "c-a", 9, '{"model_confidence":1,"label":"backdated model"}'],
    ["eval-invalid", t2, "c-b", null, "invalid payload"],
    ["eval-unsequenced", t2, "c-z", null, '{"model_confidence":3,"label":"migrated model"}'],
  ]) {
    db.run("INSERT INTO events(id,ts,kind,entity,entity_id,seq,payload) VALUES(?,?,'claim.eval','claim',?,?,?)", [id, ts, claim, seq, payload]);
  }
  // A pre-existing section v1 so a new same-title section must become v2, and a
  // foreign artifact that export must refuse to hand out under project alpha.
  db.run(
    "INSERT INTO artifacts(id,project_id,kind,title,format,content,version,created,updated,meta) VALUES(?,?,?,?,?,?,?,?,?,?)",
    ["art-sec-v1", "p-alpha", "section", "架构背景", "markdown", "第一版正文", 1, t1, "", ""],
  );
  db.run(
    "INSERT INTO artifacts(id,project_id,kind,title,format,content,version,created,updated,meta) VALUES(?,?,?,?,?,?,?,?,?,?)",
    ["art-beta-1", "p-beta", "section", "beta only", "markdown", "belongs to beta", 1, t1, "", ""],
  );
}

/** Fields that do not embed a clock: the whole point of the write. */
const DETERMINISTIC = ["project_id", "kind", "title", "format", "content", "version", "meta"];
const clockFree = (a: any) => Object.fromEntries(DETERMINISTIC.map((k) => [k, a[k]]));

describe.skipIf(!adminUrl)("B8 W1-P2 produce writes on PG (official migration)", () => {
  beforeAll(async () => {
    const { Client } = require("pg");
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    dir = mkdtempSync(join(ROOT, "tmp/b8-produce-w-"));
    pgHome = join(dir, "pg-home"); mkdirSync(pgHome, { recursive: true });
    sqHome = join(dir, "sq-home"); mkdirSync(sqHome, { recursive: true });
    exportDir = join(dir, "exports"); mkdirSync(exportDir, { recursive: true });
    // Preload the clock only in the CLI children that generate reports for the parity check.
    writeFileSync(join(dir, "frozen-clock.cjs"), `
const frozenAt = Number(process.env.B8_PRODUCE_FROZEN_MS);
if (!Number.isSafeInteger(frozenAt)) throw new Error("missing frozen CLI clock");
globalThis.Date = new Proxy(Date, {
  construct(RealDate, args, newTarget) {
    return Reflect.construct(RealDate, args.length ? args : [frozenAt], newTarget);
  },
  apply(RealDate) {
    return new RealDate(frozenAt).toString();
  },
  get(RealDate, property, receiver) {
    return property === "now" ? () => frozenAt : Reflect.get(RealDate, property, receiver);
  },
});
`);

    dbName = "b8_prod_w_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
    admin = new Client({ connectionString: adminUrl }); await admin.connect();
    await admin.query('CREATE DATABASE "' + dbName + '"');
    const u = new URL(adminUrl); u.pathname = "/" + dbName; target = u.toString();

    const seedPath = join(dir, "seed.sqlite");
    const seed = new DB(seedPath, { lock: false });
    try { seedFixture(seed); await migrateToPg(seed, target); } finally { seed.close(); }
    sqDbPath = join(sqHome, "ygl-trees.db");
    copyFileSync(seedPath, sqDbPath);

    client = new Client({ connectionString: target }); await client.connect();
    // PG business writes require a writable backend_binding; one config write establishes it.
    const bind = cli("pg", ["config", "set", "search.limit", "20", "--json"]);
    expect(bind.rc, bind.text).toBe(0);
  }, 60_000);

  afterAll(async () => {
    await client?.end();
    if (admin) {
      if (dbName) await admin.query('DROP DATABASE IF EXISTS "' + dbName + '" WITH (FORCE)');
      await admin.end();
    }
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const pgArtifacts = async (pid = "p-alpha") =>
    (await client.query("SELECT project_id,kind,title,format,content,version,meta FROM artifacts WHERE project_id=$1 ORDER BY created, id", [pid])).rows;
  // shortId() salts every id with Date.now()+Math.random() by design, so an event id
  // differs per invocation on purpose. Compare everything an event MEANS, and the id shape.
  // entity_id is the artifact id, which is random per write; it is checked as a pointer, not compared.
  const EVENT_MEANING = ["kind", "entity", "payload"];
  const meaning = (rows: any[]) => rows.map((e) => Object.fromEntries(EVENT_MEANING.map((k) => [k, e[k]])));
  const pgEvents = async (kind: string) =>
    (await client.query("SELECT id,ts,kind,entity,entity_id,payload FROM events WHERE kind=$1 ORDER BY ts, id", [kind])).rows;
  const sqArtifacts = (pid = "p-alpha") => {
    const db = new DB(sqDbPath, { lock: false });
    try {
      return db.all("SELECT project_id,kind,title,format,content,version,meta FROM artifacts WHERE project_id=? ORDER BY created, id", [pid]) as any[];
    } finally { db.close(); }
  };
  const sqEvents = (kind: string) => {
    const db = new DB(sqDbPath, { lock: false });
    try {
      return db.all("SELECT id,ts,kind,entity,entity_id,payload FROM events WHERE kind=? ORDER BY ts, id", [kind]) as any[];
    } finally { db.close(); }
  };

  it("produce section writes the same row and artifact.add event on both backends, and bumps the version", async () => {
    const newId: Record<"pg" | "sqlite", string> = { pg: "", sqlite: "" };
    for (const backend of ["pg", "sqlite"] as const) {
      const r = json(cli(backend, ["produce", "section", "--json", "架构背景", "--body", "第二版正文：PG 与 SQLite 同写"]));
      newId[backend] = r.id;
      expect(r, backend).toMatchObject({ project_id: "p-alpha", kind: "section", title: "架构背景", format: "markdown", content: "第二版正文：PG 与 SQLite 同写", version: 2, meta: "" });
      // shortId(["art", project, kind, title, ver], 10): a 10-hex digest, no literal prefix.
      expect(r.id, backend).toMatch(/^[0-9a-f]{10}$/);
      expect(typeof r.created, backend).toBe("string");
    }
    const pg = await pgArtifacts(), sq = sqArtifacts();
    expect(pg.map(clockFree)).toEqual(sq.map(clockFree));
    expect(pg.map(clockFree)).toEqual([
      { project_id: "p-alpha", kind: "section", title: "架构背景", format: "markdown", content: "第一版正文", version: 1, meta: "" },
      { project_id: "p-alpha", kind: "section", title: "架构背景", format: "markdown", content: "第二版正文：PG 与 SQLite 同写", version: 2, meta: "" },
    ]);
    // Same event on both backends in meaning, count and id shape.
    const pa = await pgEvents("artifact.add"), sa = sqEvents("artifact.add");
    expect(pa).toHaveLength(1); expect(sa).toHaveLength(1);
    // The payload is identical; entity_id is the artifact id each backend generated for itself.
    expect(pa[0]).toMatchObject({ kind: "artifact.add", entity: "artifact", payload: "section:架构背景 v2", entity_id: newId.pg });
    expect(sa[0]).toMatchObject({ kind: "artifact.add", entity: "artifact", payload: "section:架构背景 v2", entity_id: newId.sqlite });
    for (const e of [...pa, ...sa]) expect(e.id).toMatch(/^[0-9a-f]{12}$/);
  });

  it("produce spec and design persist identical rows (design carries its design_type in meta)", async () => {
    for (const backend of ["pg", "sqlite"] as const) {
      json(cli(backend, ["produce", "spec", "--json", "检索契约", "--body", "## 需求\n两端一致"]));
      const d = json(cli(backend, ["produce", "design", "--json", "写入方案", "--body", "## Context\n一个决定", "--design-type", "decision"]));
      expect(d, backend).toMatchObject({ kind: "design", title: "写入方案", meta: JSON.stringify({ design_type: "decision" }) });
    }
    const pick = (rows: any[]) => rows.filter((r) => r.kind === "spec" || r.kind === "design").map(clockFree);
    expect(pick(await pgArtifacts())).toEqual(pick(sqArtifacts()));
    expect(pick(await pgArtifacts())).toHaveLength(2); // spec v1 + design v1; each backend writes its own store
    expect(pick(sqArtifacts())).toHaveLength(2);
    expect(pick(await pgArtifacts()).filter((r) => r.kind === "design").map((r) => r.meta)).toEqual([JSON.stringify({ design_type: "decision" })]);
    expect(meaning(await pgEvents("artifact.add"))).toEqual(meaning(sqEvents("artifact.add")));
    expect(await pgEvents("artifact.add")).toHaveLength(3); expect(sqEvents("artifact.add")).toHaveLength(3);
    // Every artifact.add event points at an artifact row of this project.
    for (const e of await pgEvents("artifact.add")) {
      const row = await client.query("SELECT kind FROM artifacts WHERE id=$1 AND project_id=$2", [e.entity_id, "p-alpha"]);
      expect(row.rowCount, e.entity_id).toBe(1);
    }
  });

  it("produce export writes the same file bytes and the same artifact.export event", async () => {
    for (const backend of ["pg", "sqlite"] as const) {
      const r = json(cli(backend, ["produce", "export", "--json", "art-sec-v1", backend + "-out.md"]));
      expect(r, backend).toMatchObject({ artifact_id: "art-sec-v1", path: backend + "-out.md", chars: "第一版正文".length });
    }
    for (const backend of ["pg", "sqlite"]) {
      expect(readFileSync(join(exportDir, backend + "-out.md"), "utf8")).toBe("第一版正文");
    }
    expect(await pgEvents("artifact.export")).toMatchObject([{ entity: "artifact", entity_id: "art-sec-v1" }]);
    expect(sqEvents("artifact.export")).toMatchObject([{ entity: "artifact", entity_id: "art-sec-v1" }]);
    expect(meaning(await pgEvents("artifact.export"))).toEqual([{ kind: "artifact.export", entity: "artifact", payload: "pg-out.md" }]);
    expect(meaning(sqEvents("artifact.export"))).toEqual([{ kind: "artifact.export", entity: "artifact", payload: "sqlite-out.md" }]);
    for (const e of [...(await pgEvents("artifact.export")), ...sqEvents("artifact.export")]) expect(e.id).toMatch(/^[0-9a-f]{12}$/);
    // export itself adds no artifact and its payload is the destination path, which differs per backend by design.
    const pe = (await pgEvents("artifact.export")).map((e) => e.payload), se = sqEvents("artifact.export").map((e) => e.payload);
    expect(pe).toEqual(["pg-out.md"]); expect(se).toEqual(["sqlite-out.md"]);
  });

  it("keeps project isolation and refuses what SQLite refuses, writing nothing", async () => {
    const before = (await client.query("SELECT (SELECT COUNT(*)::int AS n FROM artifacts) AS artifacts, (SELECT COUNT(*)::int AS n FROM events) AS events")).rows[0];
    // Another project's artifact is "not found" under alpha on both backends (owner hint), rc 1.
    for (const backend of ["pg", "sqlite"] as const) {
      const r = cli(backend, ["produce", "export", "art-beta-1", "x.md", "--json"]);
      expect(r.rc, backend + " " + r.text).toBe(1);
      expect(JSON.parse(r.out).error, backend).toContain("artifact not found: art-beta-1");
      expect(JSON.parse(r.out).error, backend).toContain("beta");
    }
    // Usage refusals are decided before any write: missing body, bad design type, --design-type on spec.
    for (const backend of ["pg", "sqlite"] as const) {
      expect(cli(backend, ["produce", "section", "t"]).rc, backend).toBe(2);
      expect(cli(backend, ["produce", "spec", "t", "--design-type", "arch", "--body", "b"]).rc, backend).toBe(2);
      expect(cli(backend, ["produce", "design", "t", "--body", "b", "--design-type", "nope"]).rc, backend).toBe(2);
      expect(cli(backend, ["produce", "export"]).rc, backend).toBe(2);
    }
    // An archived project is refused on both (the produce router gate), rc 1.
    for (const backend of ["pg", "sqlite"] as const) {
      const r = cli(backend, ["produce", "section", "frozen", "--body", "x"], { YGL_PROJECT: "old-arch" });
      expect(r.rc, backend + " " + r.text).toBe(1);
    }
    expect(cli("pg", ["produce", "export", "art-beta-1", "leak.md"]).rc).toBe(1);
    expect(existsSync(join(exportDir, "leak.md"))).toBe(false);
    const after = (await client.query("SELECT (SELECT COUNT(*)::int AS n FROM artifacts) AS artifacts, (SELECT COUNT(*)::int AS n FROM events) AS events")).rows[0];
    expect(after).toEqual(before);
    expect(existsSync(join(exportDir, "x.md"))).toBe(false);
  });

  it("generates and versions the same project-scoped outline on PG and SQLite", async () => {
    const markdown = [
      "# alpha", "", "> can PG write artifacts?", "", "## 结论要点", "",
      "1. [已证实] 往来已核对", "2. [存争议] 存疑", "3. [已推翻] 旧口径已推翻", "4. [待验证] 待确认",
      "", "## 证据基础", "", "- [1] 核对记录：完成 核对", "- [2] 核对记录：" + "对".repeat(79) + "…",
    ].join("\n");
    const rows: Record<"pg" | "sqlite", any[]> = { pg: [], sqlite: [] };
    for (const backend of ["pg", "sqlite"] as const) {
      for (const version of [1, 2]) {
        const r = json(cli(backend, ["produce", "outline", "--json"]));
        expect(r).toMatchObject({ project_id: "p-alpha", kind: "outline", title: "alpha outline", version, format: "markdown", content: markdown, meta: "" });
        expect(json(cli(backend, ["produce", "show", r.id, "--json"]))).toEqual({ ...r, updated: "" });
        rows[backend].push(r);
      }
    }
    expect(rows.pg.map(clockFree)).toEqual(rows.sqlite.map(clockFree));
    for (const backend of ["pg", "sqlite"] as const) {
      const events = backend === "pg" ? await pgEvents("artifact.add") : sqEvents("artifact.add");
      for (const r of rows[backend]) {
        expect(events.filter((e) => e.entity_id === r.id)).toMatchObject([
          { kind: "artifact.add", entity: "artifact", payload: "outline:alpha outline v" + r.version },
        ]);
      }
    }
    expect(readdirSync(pgHome).filter((f) => f.endsWith(".db"))).toEqual([]);
  });

  it("compares raw reports at the same instant and isolates the timestamp across a second boundary", async () => {
    const boundary = Date.parse("2026-12-15T10:30:00.000Z");
    const beforeBoundary = boundary - 1;
    const afterBoundary = boundary + 1;
    // Preserve all Markdown except the runtime value on the third line for the cross-second check.
    const normalizeGeneratedAt = (markdown: string) => {
      const lines = markdown.split("\n");
      const header = /^_generated \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC by ygl-trees_$/;
      expect(lines[2]).toMatch(header);
      lines[2] = "_generated <UTC timestamp> UTC by ygl-trees_";
      return lines.join("\n");
    };
    const reports: Record<"pg" | "sqlite", any[]> = { pg: [], sqlite: [] };
    for (const backend of ["pg", "sqlite"] as const) {
      json(cli(backend, ["produce", "section", "报告背景", "--body", "obsolete body", "--json"]));
      json(cli(backend, ["produce", "section", "报告方法", "--body", "method body", "--json"]));
      json(cli(backend, ["produce", "section", "报告背景", "--body", "current body", "--json"]));
      for (const version of [1, 2]) {
        const frozenAt = version === 2 && backend === "sqlite" ? afterBoundary : beforeBoundary;
        const report = json(cli(backend, ["produce", "report", "--json"], {}, frozenAt));
        expect(report).toMatchObject({ project_id: "p-alpha", title: "alpha report", kind: "report", format: "markdown", version });
        expect(json(cli(backend, ["produce", "show", report.id, "--json"]))).toEqual({ ...report, updated: "" });
        reports[backend].push(report);
      }
      const body = reports[backend][0].content;
      expect(body).toContain("共 3 条断言（1 条已证实、1 条存争议、1 条待验证），基于 2 条证据、1 个来源。");
      expect(body).toContain("已由新版替代：旧口径已推翻 → \u0060c-a\u0060");
      expect(body).toContain("✓ 往来已核对  [1][2]");
      expect(body).toContain("[1] 核对记录 — 完成   核对");
      expect(body).toContain("模型置信度 latest model（4/5）");
      expect(body).toContain("模型置信度 migrated model（3/5）");
      expect(body).toContain("待补证据：待确认");
      expect(body).not.toMatch(/same-time|backdated|obsolete body|foreign claim|foreign source|foreign evidence|beta only/);
      expect(body).toContain("## 报告背景\n\ncurrent body\n\n## 报告方法\n\nmethod body");
      const events = backend === "pg" ? await pgEvents("artifact.add") : sqEvents("artifact.add");
      for (const report of reports[backend]) {
        expect(events.filter((event) => event.entity_id === report.id)).toMatchObject([
          { kind: "artifact.add", entity: "artifact", payload: "report:alpha report v" + report.version },
        ]);
      }
    }
    for (const [i, pgReport] of reports.pg.entries()) {
      const { content: pgContent, ...pgFields } = clockFree(pgReport);
      const { content: sqliteContent, ...sqliteFields } = clockFree(reports.sqlite[i]);
      expect(pgFields).toEqual(sqliteFields);
      const before = "_generated 2026-12-15 10:29:59 UTC by ygl-trees_";
      const after = "_generated 2026-12-15 10:30:00 UTC by ygl-trees_";
      expect(pgContent.split("\n")[2]).toBe(before);
      if (i === 0) {
        expect(pgContent).toBe(sqliteContent);
      } else {
        expect(sqliteContent.split("\n")[2]).toBe(after);
        expect(pgContent).not.toBe(sqliteContent);
        expect(normalizeGeneratedAt(pgContent)).toBe(normalizeGeneratedAt(sqliteContent));
      }
    }
    expect(readdirSync(pgHome).filter((file) => file.endsWith(".db"))).toEqual([]);
  });

  it("keeps empty outlines and archived-project refusals consistent across both backends", async () => {
    for (const backend of ["pg", "sqlite"] as const) {
      const empty = json(cli(backend, ["produce", "outline", "--json"], { YGL_PROJECT: "empty" }));
      expect(empty.content).toBe([
        "# empty", "", "## 结论要点", "", "_（尚无 claim，先跑 research claim add）_", "",
        "", "## 证据基础", "", "_（尚无 evidence）_", "",
      ].join("\n"));
      const archived = cli(backend, ["produce", "outline", "--json"], { YGL_PROJECT: "old-arch" });
      expect(archived.rc, archived.text).toBe(1);
      expect(JSON.parse(archived.out).error).toContain("project old-arch is archived");
    }
    expect(await pgArtifacts("p-arch")).toEqual([]);
    expect(sqArtifacts("p-arch")).toEqual([]);
  });
});
