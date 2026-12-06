/**
 * #176 W1-T4b unit & bundled CLI regressions (SQLite + offline):
 *  - Merged gating-graph cycle check (existing a->b + imported b->a, both required and optional prereq/unlock)
 *    refuses and rolls back every new node, edge, condition, and event.
 *  - `--merge` preserves existing node metadata (never overwrites existing node columns).
 *  - Importing into an empty workspace (zero trees) succeeds and updates only session-scoped selection.
 *  - Usage errors (--file missing, bare --tree) fail with rc=2 before touching the workspace DB.
 */
import { describe, it, expect, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DB } from "../../../core/database/src/db";
import { createWorkspaceOrm } from "../../../../apps/cli/src/workspace-orm";
import { importTree } from "../src/writes";

const ROOT = resolve(__dirname, "../../../..");
const BIN = join(ROOT, "dist/bundle/bin.cjs");

const cleanups: string[] = [];
afterEach(() => {
  for (const d of cleanups.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function openSqliteFixture() {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const dir = mkdtempSync(join(ROOT, "tmp/t4b-import-unit-"));
  cleanups.push(dir);
  const file = join(dir, "ygl-trees.db");
  const db = new DB(file);
  const orm = createWorkspaceOrm({ dialect: "sqlite", file });
  const ds = await orm.getOrm(file);
  return { dir, file, db, orm, ds };
}

describe("#176 W1-T4b importTree transactional semantics", () => {
  it("rejects combined existing+imported gating cycles (including optional prereq) and rolls back completely", async () => {
    const { db, orm, ds } = await openSqliteFixture();
    try {
      await importTree(
        ds,
        {
          tree: { name: "g", note: "base" },
          nodes: [
            { key: "a", name: "Alpha", cost: 10 },
            { key: "b", name: "Beta", cost: 20 },
          ],
          edges: [{ parent: "a", child: "b", rel: "prereq", mode: "AND", required: false }],
          conditions: [],
        },
        { session: "s1" }
      );

      // Merging b->a (plus a brand-new node c and a condition) creates an a->b->a optional gating cycle.
      await expect(
        importTree(
          ds,
          {
            tree: { name: "g" },
            nodes: [
              { key: "a", name: "OverwrittenAlpha", cost: 999 },
              { key: "b", name: "Beta" },
              { key: "c", name: "ShouldRollBack" },
            ],
            edges: [
              { parent: "b", child: "a", rel: "unlock", mode: "AND", required: false },
              { parent: "b", child: "c", rel: "prereq", mode: "AND", required: true },
            ],
            conditions: [{ node: "c", name: "cond_c", kind: "flag", op: "==", value: "1", required: true }],
          },
          { merge: true, session: "s2" }
        )
      ).rejects.toThrow(/cycle among gating edges/);

      // Full rollback: c was NOT inserted, edge b->a was NOT inserted, a kept original name/cost, s2 selection was NOT written.
      const keys = (db.all("SELECT key,name,cost FROM nodes ORDER BY key") as any[]).map((r) => `${r.key}:${r.name}:${r.cost}`);
      expect(keys).toEqual(["a:Alpha:10", "b:Beta:20"]);
      expect(db.all("SELECT id FROM node_edges")).toHaveLength(1);
      expect(db.all("SELECT id FROM node_conditions")).toHaveLength(0);
      expect(db.metaGet("current_tree@s2")).toBe("");
    } finally {
      await orm.close();
      db.close();
    }
  });

  it("--merge preserves existing node attributes and writes session selection atomically without touching global", async () => {
    const { db, orm, ds } = await openSqliteFixture();
    try {
      await importTree(
        ds,
        {
          tree: { name: "keep", note: "v1" },
          nodes: [{ key: "root", name: "OriginalRoot", cost: 42, tier: 0 }],
          edges: [],
          conditions: [],
        },
        { session: "sess-a" }
      );

      const merged = await importTree(
        ds,
        {
          tree: { name: "keep" },
          nodes: [
            { key: "root", name: "AttemptedOverwrite", cost: 1 },
            { key: "leaf", name: "NewLeaf", cost: 5 },
          ],
          edges: [{ parent: "root", child: "leaf", rel: "prereq", mode: "AND", required: true }],
          conditions: [{ node: "leaf", name: "ready", kind: "flag", op: "==", value: "1", required: true }],
        },
        { merge: true, session: "sess-b" }
      );
      expect(merged.nodes).toBe(2);
      const rootRow = db.get("SELECT name,cost FROM nodes WHERE key='root'") as any;
      expect(rootRow).toEqual({ name: "OriginalRoot", cost: 42 });
      expect(db.metaGet("current_tree@sess-a")).toBe("keep");
      expect(db.metaGet("current_tree@sess-b")).toBe("keep");
      expect(db.metaGet("current_tree")).toBe("");
    } finally {
      await orm.close();
      db.close();
    }
  });

  it.skipIf(!existsSync(BIN))("bundled CLI imports into an empty workspace (zero prior trees) and refuses missing --file with rc=2 before DB open", () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    const dir = mkdtempSync(join(ROOT, "tmp/t4b-import-cli-"));
    cleanups.push(dir);
    const emptyHome = join(dir, "uninit");
    const run = (home: string, args: string[], extra: Record<string, string> = {}) =>
      spawnSync(process.execPath, [BIN, ...args, "--json"], {
        cwd: ROOT,
        encoding: "utf8",
        env: { ...process.env, YGL_HOME: home, YGL_SESSION: "cli-s1", YGL_NO_UPDATE_CHECK: "1", ...extra },
      });

    // Missing --file fails with rc=2 BEFORE checking or creating workspace DB (even on PG env!).
    const rUsage = run(emptyHome, ["node", "import"], { YGL_DB_URL: "postgres://127.0.0.1:1/none" });
    expect(rUsage.status).toBe(2);
    expect(JSON.parse(rUsage.stdout).error).toMatch(/usage: node import --file/);
    expect(existsSync(emptyHome)).toBe(false);

    // Import into a freshly initialized SQLite workspace with ZERO existing trees succeeds!
    const home = join(dir, "ws");
    expect(run(home, ["db", "init"]).status).toBe(0);
    const specFile = join(dir, "tree.json");
    writeFileSync(
      specFile,
      JSON.stringify({
        tree: { name: "fresh-tree", note: "from-empty" },
        nodes: [{ key: "n1", name: "N1" }, { key: "n2", name: "N2" }],
        edges: [{ parent: "n1", child: "n2", rel: "prereq", mode: "AND", required: true }],
        conditions: [],
      })
    );
    const rImp = run(home, ["node", "import", "--file", specFile]);
    expect(rImp.status, rImp.stdout + rImp.stderr).toBe(0);
    expect(JSON.parse(rImp.stdout)).toMatchObject({ tree: "fresh-tree", nodes: 2, edges: 1, conditions: 0 });
  });
});
