/**
 * #176 W4 搜索：kb search / node search / skill match 的 PG 放行与实现面。
 * 离线门契约（沿用 skill-pg-gate.spec 的源码级形状，防变异逃逸）；
 * 以及 W4.2 的 claims 全文检索边界：两端均只提供基表、事件与 list/show。
 */
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(__dirname, "../../../..");
const bin = () => readFileSync(resolve(ROOT, "apps/cli/src/bin.ts"), "utf8");
const kbCmds = () => readFileSync(resolve(ROOT, "packages/knowledge/skills/src/cmds.ts"), "utf8");
const skillCmds = () => readFileSync(resolve(ROOT, "packages/knowledge/skills/src/skill-cmds.ts"), "utf8");
const asyncStore = () => readFileSync(resolve(ROOT, "packages/research/pipeline/src/async-store.ts"), "utf8");
const treeAsync = () => readFileSync(resolve(ROOT, "packages/techtree/model/src/async-store.ts"), "utf8");
const doc = () => readFileSync(resolve(ROOT, "docs/pg-compat.md"), "utf8");
const BUNDLE = resolve(ROOT, "dist/bundle/bin.cjs");

/** pull one bin.ts allow-list array literal out as the set of actions */
function allowList(src: string, marker: string): string[] {
  const at = src.indexOf(marker);
  expect(at, marker + " not found").toBeGreaterThan(-1);
  const open = src.indexOf("[", at);
  const close = src.indexOf("]", open);
  return src.slice(open + 1, close).split(",").map((x) => x.trim().replace(/"/g, "")).filter(Boolean);
}

describe("#176 W4 PG gate contract", () => {
  it("kb search is on the PG_BUSINESS kb allow-list", () => {
    expect(allowList(bin(), "group === \"kb\" && ")).toContain("search");
  });

  it("node search is a PG read (in PG_TECHTREE_READS)", () => {
    expect(allowList(bin(), "const PG_TECHTREE_READS = ")).toContain("search");
  });

  it("skill match is on the PG_SKILL allow-list", () => {
    expect(allowList(bin(), "const PG_SKILL = group === \"skill\" && ")).toContain("match");
  });

  it("the refusal text opens kb search / node search / skill match and drops stale exclusions", () => {
    const line = bin().split("\n").find((l) => l.includes("this command needs the SQLite workspace face;")) || "";
    expect(line).toContain("kb add/list/show/search");
    expect(line).toContain("node add/list/show/search");
    expect(line).toContain("skill add/import/list/show/match/rm/enable/disable/link");
    expect(line).not.toContain("(no search)");
  });

  it("node search is documented as W4-opened, not rc2-pending", () => {
    expect(doc()).not.toContain("`node search` | 仍返回 rc2");
    expect(doc()).toContain("`node search` | 已接入（W4）");
  });

  it("asyncStore carries the PG tsvector branch for kb/skill search", () => {
    const s = asyncStore();
    expect(s).toContain("pgKbSearch");
    expect(s).toContain("pgSkillMatch");
    expect(s).toContain("ngram_tsv @@ to_tsquery('simple', ?)");
    expect(s).toContain("ts_rank_cd");
    expect(s).toContain("pgKbRetired");
    expect(s).toContain("pgSkillRetired");
  });

  it("kb/skill command handlers route env.pgUrl through asyncStore", () => {
    expect(kbCmds()).toContain("env.asyncStore.kbSearch(");
    expect(skillCmds()).toContain("env.asyncStore.skillMatch(");
  });

  it("techtree async-store has the PG node search over the nodes base table", () => {
    const s = treeAsync();
    expect(s).toContain("n.ngram_tsv @@ to_tsquery('simple', ?)");
    expect(s).toContain("n.tree_id=?");
    expect(s).toContain("title_matched: a.boost");
  });
});

describe("#176 W4.2 claims full-text search boundary", () => {
  it.each(["", "postgres://127.0.0.1:1/w4"])("refuses before opening the workspace (YGL_DB_URL=%s)", (url) => {
    mkdirSync(resolve(ROOT, "tmp"), { recursive: true });
    const home = mkdtempSync(resolve(ROOT, "tmp/w4-claim-search-"));
    try {
      const result = spawnSync(process.execPath, [BUNDLE, "research", "claim", "search", "账单", "--json"], {
        cwd: ROOT,
        env: { ...process.env, YGL_HOME: home, YGL_DB_URL: url, YGL_NO_UPDATE_CHECK: "1" },
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(JSON.parse(result.stdout)).toEqual({
        error: "Claim full-text search is unavailable on both SQLite and PostgreSQL. Use research claim list or show.",
      });
      expect(readdirSync(home)).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
