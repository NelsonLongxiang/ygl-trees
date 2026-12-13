/** #176 W1-P1: predict list/score PG read path — offline contract tests (no PG needed).
 *  Behaviour on real PG is covered by b8-pg-predict.spec.ts; this file pins the gate wiring and the
 *  SQL shape so a regression is caught on any machine, and goes red if the sources revert. */
import { describe, it, expect } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { resolve, join } from "node:path";
import { DB } from "../../../core/database/src/db";
import { Store } from "../../../research/pipeline/src/reads";
import { AsyncResearchStore } from "../../../research/pipeline/src/async-store";
import { PgAsyncDb } from "../../../core/database/src/asyncdb";
import { run as predictRun } from "../../../research/pipeline/src/predict-cmds";

const ROOT = resolve(__dirname, "../../../..");
const bin = () => readFileSync(resolve(ROOT, "apps/cli/src/bin.ts"), "utf8");

describe("#176 W1-P1 PG gate contract", () => {
  it("PG_PREDICT allows exactly predict list and score", () => {
    const m = bin().match(/const PG_PREDICT = group === "research" && args\._\[1\] === "predict" && \[([^\]]*)\]/);
    expect(m, "PG_PREDICT predicate missing").toBeTruthy();
    const allowed = m![1].split(",").map((x) => x.trim().replace(/"/g, "")).filter(Boolean).sort();
    expect(allowed).toEqual(["list", "score"]);
  });

  it("PG_PREDICT is wired into PG_BUSINESS", () => {
    expect(bin()).toMatch(/PG_BUSINESS = [^;]*PG_PREDICT/);
  });

  it("the refusal text names predict list/score and keeps audit out", () => {
    const line = bin().split("\n").find((l) => l.includes("this command needs the SQLite workspace face;")) || "";
    expect(line).toContain("predict list/score (no audit)");
  });

  it("predict audit is explicitly refused on PG before any probe runs", () => {
    const s = readFileSync(resolve(ROOT, "packages/research/pipeline/src/predict-cmds.ts"), "utf8");
    expect(s).toContain('PG mode: predict audit needs the SQLite workspace face');
  });

  it("predict list/score take the async face on PG with the same SQL, audit keeps sync store", () => {
    const s = readFileSync(resolve(ROOT, "packages/research/pipeline/src/predict-cmds.ts"), "utf8");
    expect((s.match(/env\.pgUrl\n    \? await env\.asyncStore\.query\(/g) || []).length).toBe(2);
    expect(s).toContain("FROM claim_evidence ce JOIN evidence e ON e.id=ce.evidence_id");
    expect(s).toContain("text LIKE '[预测·%'");
    // audit 的树计数探针仍走同步 store（PG 已在 gate 拒绝，不执行到这里）
    expect(s).toContain("auditPredictions({ claims, db: store.db");
  });

  it("claimList stays a bare sync delegation (no same-name PG projection that would drift from reads.ts)", () => {
    const s = readFileSync(resolve(ROOT, "packages/research/pipeline/src/async-store.ts"), "utf8");
    // SQLite 的 reads.ts:109 投影是 id,text,status,confidence,scope,sup,ref；若在这里再留一个形状不同的 PG 面，
    // 调用方（如 webui.ts:129）会拿到少字段的行。W1-P1 只用 env.asyncStore.query，不需要这个面。
    expect(s).toContain("async claimList(projectId: string): Promise<Row[]> { this.guard(); return this.sync!.claimList(projectId); }");
    expect(s).not.toContain("SELECT id,text,status,confidence,created,channel FROM claims WHERE project_id=? ORDER BY created");
  });
});

describe("#176 W1-P1 runtime equivalence on a PG-shaped face (kills P1/P2 escapes)", () => {
  const SEED = [
    "INSERT INTO projects (id,name,question,status,created,updated) VALUES ('p1','pred','q','active','2026-01-01','2026-01-01')",
    "INSERT INTO projects (id,name,question,status,created,updated) VALUES ('p2','other','q','active','2026-01-01','2026-01-01')",
    "INSERT INTO claims (id,project_id,text,status,confidence,content_hash,created,updated,channel,scope) VALUES ('c_open','p1','[预测·7天] open prediction','unverified',0.7,'h1','2026-01-01','2026-01-01','github-issues','')",
    "INSERT INTO claims (id,project_id,text,status,confidence,content_hash,created,updated,channel,scope) VALUES ('c_settled','p1','[预测·3天] settled prediction','supported',0.8,'h2','2026-01-01','2026-01-01','review-rounds','')",
    "INSERT INTO claims (id,project_id,text,status,confidence,content_hash,created,updated,channel,scope) VALUES ('c_foreign','p2','[预测·5天] foreign project prediction','unverified',0.6,'h3','2026-01-01','2026-01-01','github-issues','')",
    "INSERT INTO sources (id,project_id,url,title,url_hash,retrieved_at,created) VALUES ('s1','p1','https://example.test/x','src','uh1','2026-01-01','2026-01-01')",
    "INSERT INTO evidence (id,project_id,source_id,quote,note,created) VALUES ('e1','p1','s1','quote','outcome=1, brier=0.04, settler=resource-seat','2026-01-02')",
    "INSERT INTO claim_evidence (claim_id,evidence_id,stance) VALUES ('c_settled','e1','supports')",
  ];

  const setup = () => {
    const dir = mkdtempSync(join(ROOT, "tmp/predict-pg-equiv-"));
    const sqlite = new DB(join(dir, "seed.sqlite"), { lock: false });
    for (const sql of SEED) sqlite.exec(sql);
    const stub = {
      async connect() {},
      async end() {},
      async query(sql: string, params: any[] = []) {
        if (sql.includes("?")) throw new Error("unrewritten placeholder reached the PG face: " + sql);
        const sq = sql.trim().replace(/;$/, "").replace(/\$\d+/g, () => "?");
        if (!/^select/i.test(sq)) throw new Error("unexpected write on the read face: " + sq);
        return { rows: sqlite.all(sq, params) };
      },
    };
    const pgStore = new AsyncResearchStore("postgres://stub@127.0.0.1:1/ygl");
    (pgStore as any).adb = new PgAsyncDb("postgres://stub@127.0.0.1:1/ygl", () => stub as any) as any;
    const mkEnv = (pgUrl?: string) => ({
      ctx: { json: true, color: false, no_color: true, quiet: false } as any,
      store: new Store(sqlite), db: sqlite, pgUrl, asyncStore: pgUrl ? pgStore : new AsyncResearchStore(sqlite),
      orm: { getOrm: () => { throw new Error("unused"); }, getPgOrm: () => { throw new Error("unused"); } },
    } as any);
    const cap = async (fn: () => Promise<number> | number) => {
      const chunks: string[] = [];
      const orig = console.log.bind(console);
      console.log = (...xs: any[]) => { chunks.push(xs.map(String).join(" ") + "\n"); };
      try { const rc = await fn(); return { rc, out: chunks.join("") }; } finally { console.log = orig; }
    };
    return { dir, sqlite, mkEnv, cap };
  };

  const project = { id: "p1", name: "pred" } as any;

  it("project-scoped list matches SQLite byte for byte (kills P1: dropped project_id filter)", async () => {
    const { dir, sqlite, mkEnv, cap } = setup();
    try {
      const pg = await cap(() => predictRun(mkEnv("postgres://stub"), project, { flags: { json: true } } as any, "list"));
      const sq = await cap(() => predictRun(mkEnv(), project, { flags: { json: true } } as any, "list"));
      expect(pg.rc).toBe(sq.rc);
      expect(pg.out).toBe(sq.out);
      const ids = JSON.parse(pg.out.trim()).map((r: any) => r.claim_id);
      expect(ids).not.toContain("c_foreign"); // 别的项目的预测不得混入
    } finally { sqlite.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  });

  it("workspace list --all matches SQLite byte for byte", async () => {
    const { dir, sqlite, mkEnv, cap } = setup();
    try {
      const pg = await cap(() => predictRun(mkEnv("postgres://stub"), project, { flags: { json: true, all: true } } as any, "list"));
      const sq = await cap(() => predictRun(mkEnv(), project, { flags: { json: true, all: true } } as any, "list"));
      expect(pg.rc).toBe(sq.rc);
      expect(pg.out).toBe(sq.out);
      expect(JSON.parse(pg.out.trim()).map((r: any) => r.claim_id).sort()).toEqual(["c_foreign", "c_open", "c_settled"]);
      // 结算 note 被读到时 settler/brier 必须原样出现在行里（P2 变异把它换成空串就会红）
      const settledRow = JSON.parse(pg.out.trim()).find((r: any) => r.claim_id === "c_settled");
      expect(settledRow).toMatchObject({ brier: "0.04", settler: "resource-seat", outcome: "1" });
    } finally { sqlite.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  });

  it("score keeps the settled brier/settler from the evidence note (kills P2: blank note)", async () => {
    const { dir, sqlite, mkEnv, cap } = setup();
    try {
      const pg = await cap(() => predictRun(mkEnv("postgres://stub"), project, { flags: { json: true, all: true } } as any, "score"));
      const sq = await cap(() => predictRun(mkEnv(), project, { flags: { json: true, all: true } } as any, "score"));
      expect(pg.rc).toBe(sq.rc);
      expect(pg.out).toBe(sq.out);
      expect(pg.out).toContain("0.04"); // note 里的 brier 必须出现在 PG 面的汇总里
    } finally { sqlite.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  });

  it("score --channel filters PG the same way as SQLite", async () => {
    const { dir, sqlite, mkEnv, cap } = setup();
    try {
      const pg = await cap(() => predictRun(mkEnv("postgres://stub"), project, { flags: { json: true, all: true, channel: "review-rounds" } } as any, "score"));
      const sq = await cap(() => predictRun(mkEnv(), project, { flags: { json: true, all: true, channel: "review-rounds" } } as any, "score"));
      expect(pg.rc).toBe(sq.rc);
      expect(pg.out).toBe(sq.out);
    } finally { sqlite.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  });
});
