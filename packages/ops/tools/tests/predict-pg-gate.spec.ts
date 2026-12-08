/** #176 W1-P1: predict list/score PG read path — offline contract tests (no PG needed).
 *  Behaviour on real PG is covered by b8-pg-predict.spec.ts; this file pins the gate wiring and the
 *  SQL shape so a regression is caught on any machine, and goes red if the sources revert. */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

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
    const line = bin().split("\n").find((l) => l.includes("PG mode (YGL_DB_URL=")) || "";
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
