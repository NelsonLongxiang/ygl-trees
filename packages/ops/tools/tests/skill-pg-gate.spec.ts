/** #176 W1-S1: the PG allow-list and refusal text must name exactly what W1-S1 opens (skill list/show) and
 *  keep match + writes out. This runs without PG, so a regression in the gate text or the PG_SKILL predicate is caught
 *  on any machine; the behaviour itself is covered by b8-pg-skill.spec.ts on real PG. */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(__dirname, "../../../..");
const bin = () => readFileSync(resolve(ROOT, "apps/cli/src/bin.ts"), "utf8");

describe("#176 W1-S1 PG gate contract", () => {
  it("PG_SKILL allows exactly list and show", () => {
    const s = bin();
    const m = s.match(/const PG_SKILL = group === "skill" && \[([^\]]*)\]/);
    expect(m, "PG_SKILL predicate missing").toBeTruthy();
    const allowed = m![1].split(",").map((x) => x.trim().replace(/"/g, "")).filter(Boolean).sort();
    expect(allowed).toEqual(["list", "show"]);
  });

  it("PG_SKILL is wired into PG_BUSINESS", () => {
    expect(bin()).toMatch(/PG_BUSINESS = [^;]*PG_SKILL/);
  });

  it("the refusal text names skill list/show and keeps match and writes out", () => {
    const s = bin();
    const line = s.split("\n").find((l) => l.includes("PG mode (YGL_DB_URL=")) || "";
    expect(line).toContain("no add/import/rm/enable/disable/link/match");
  });

  it("skill list/show take the PG branch through asyncStore, not the SQLite store", () => {
    const s = readFileSync(resolve(ROOT, "packages/knowledge/skills/src/skill-cmds.ts"), "utf8");
    expect((s.match(/if \(env\.pgUrl\)/g) || []).length).toBeGreaterThanOrEqual(2);
    expect(s).toContain("env.asyncStore.skillList(");
    expect(s).toContain("env.asyncStore.skillRefs(");
  });

  it("asyncStore has PG SQL for skillList/skillGet/skillRefs and keeps match on the sync face", () => {
    const s = readFileSync(resolve(ROOT, "packages/research/pipeline/src/async-store.ts"), "utf8");
    expect(s).toContain('SELECT name,description,version,enabled,hits,tags,updated');
    expect(s).toContain('SELECT * FROM skills WHERE name=? OR id=?');
    expect(s).toContain('FROM skill_refs WHERE skill_id=?');
    expect(s).toContain('FROM relations WHERE src_type=\'skill\' AND src_id=? AND rel=\'promoted-with\'');
    // match 仍是纯委托（W4 才做 tsvector）
    expect(s).toMatch(/async skillMatch\(q: string, limit\?: number, includeRetired\?: boolean\): Promise<Row\[]> \{ this\.guard\(\); return this\.sync!\.skillMatch/);
  });
});
