/** #518 S16 / V9: a real 4-layer x 64-leaf tree completes inside the verification gate. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { neutralCwd } from "../../../../tests/support/verification-fixtures";
import { readArchiveReport } from "../src/archive";

const REPO = resolve(__dirname, "../../../..");
const BIN = join(REPO, "dist/bundle/bin.cjs");
const HAS_BIN = spawnSync(process.execPath, [BIN, "--version"], { encoding: "utf8" }).status === 0;
const leaves = Array.from({ length: 64 }, (_, i) => "l" + i);
const layer2 = Array.from({ length: 8 }, (_, i) => ({ id: "g2_" + i, children: leaves.slice(i * 8, i * 8 + 8) }));
const layer1 = Array.from({ length: 2 }, (_, i) => ({ id: "g1_" + i, children: layer2.slice(i * 4, i * 4 + 4).map((n) => n.id) }));
const tree = {
  tree_spec_version: 1, root: "root",
  nodes: [
    { id: "root", kind: "group", aggregate: "all_pass", children: layer1.map((n) => n.id) },
    ...layer1.map((n) => ({ id: n.id, kind: "group", aggregate: "all_pass", children: n.children })),
    ...layer2.map((n) => ({ id: n.id, kind: "group", aggregate: "all_pass", children: n.children })),
    ...leaves.map((id) => ({ id, kind: "leaf", spec_id: "spec_scale" })),
  ],
};

describe.skipIf(!HAS_BIN)("V9 four-layer sixty-four-leaf tree", () => {
  let home = "";
  function cli(args: string[]) {
    const r = spawnSync(process.execPath, [BIN, ...args, "--json"], {
      cwd: neutralCwd(), encoding: "utf8", timeout: 180_000,
      env: { ...process.env, YGL_HOME: home, YGL_SESSION: "tree-v9-scale", YGL_DB_URL: "", YGL_NO_UPDATE_CHECK: "1" },
    });
    expect(r.status, (r.error?.message ?? "") + r.stdout + r.stderr).toBe(0);
    return JSON.parse(r.stdout);
  }
  beforeAll(() => {
    mkdirSync(join(REPO, "tmp"), { recursive: true });
    home = mkdtempSync(join(REPO, "tmp", "tree-v9-scale-"));
    cli(["db", "init"]); cli(["project", "new", "v9"]);
    const id = "spec_scale";
    mkdirSync(join(home, "verify", "materials", "mat_" + id), { recursive: true });
    mkdirSync(join(home, "verify", "specs", id), { recursive: true });
    writeFileSync(join(home, "verify", "materials", "mat_" + id, "material.txt"), "scale fixture");
    writeFileSync(join(home, "verify", "materials", "mat_" + id, "material.json"), JSON.stringify({ material_id: "mat_" + id, title: id, created: "2026-10-22T00:00:00.000Z", text_sha256: "", text_path: "material.txt", files: [] }));
    writeFileSync(join(home, "verify", "specs", id, "prepare.json"), JSON.stringify({ material_id: "mat_" + id }));
    writeFileSync(join(home, "verify", "specs", id, "spec.json"), JSON.stringify({ contract_version: "1.2", spec_id: id, spec_version: 1, title: id, domain: "general", created: "2026-10-22T00:00:00.000Z", runtime_min: "", verifier: { engine_version: "0.114.18", corpus_version: "1.2" }, as_of: { kind: "snapshot", value: "2026-10-19T00:00:00.000Z" }, attachments: [], sealed: { review: false }, vu: [{ id: "V1", role: "assert", title: id, severity: "S3", source_clause: "x", expected_from: { quote: "x", locator: "m:1" }, checker: { type: "exists", sql: "select 1 from t where id=1", expect: true } }] }));
    const snap = join(home, "snap.db"); const db = new DatabaseSync(snap);
    try { db.exec("CREATE TABLE t(id INTEGER); INSERT INTO t VALUES(1)"); } finally { db.close(); }
    writeFileSync(join(home, "tree.json"), JSON.stringify(tree));
    const submitted = cli(["verify", "submit", "--title", "V9 scale", "--text", join(home, "tree.json")]);
    const prepared = cli(["verify", "tree", "prepare", submitted.material_id]);
    writeFileSync(join(home, "run.json"), JSON.stringify({ treeId: prepared.tree_spec_id, snap }));
  }, 180_000);
  afterAll(() => { if (home) rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

  it("runs all 64 leaves and archives every node, twice with the same verdict digest", () => {
    const setup = JSON.parse(readFileSync(join(home, "run.json"), "utf8"));
    const runs = [cli(["verify", "tree", "run", setup.treeId, "--db", setup.snap]), cli(["verify", "tree", "run", setup.treeId, "--db", setup.snap])];
    for (const result of runs) {
      expect(result.verdict).toBe("PASS");
      expect(result.nodes).toHaveLength(75);
      expect(new Set(result.nodes.map((n: any) => n.node_id)).size).toBe(75);
      expect(result.nodes.filter((n: any) => n.kind === "leaf")).toHaveLength(64);
      expect(result.nodes.every((n: any) => n.verdict === "PASS" && /^run_/.test(n.report_id) && /^sha256:[0-9a-f]{64}$/.test(n.archive_sha256))).toBe(true);
      const pos = new Map(result.nodes.map((n: any, i: number) => [n.node_id, i]));
      for (const group of tree.nodes.filter((n) => n.kind === "group")) for (const child of group.children!) expect(pos.get(child)).toBeLessThan(pos.get(group.id)!);
      const sample = result.nodes.filter((_: any, i: number) => i % 15 === 0);
      for (const node of sample) {
        const stored = JSON.parse(readFileSync(join(home, "verify", "reports", node.report_id + ".json"), "utf8"));
        expect(readArchiveReport(node.archive_path)).toEqual(stored);
        expect(cli(["verify", "archive", "verify", node.archive_path]).ok).toBe(true);
      }
    }
    expect(runs[1].verdict_digest).toBe(runs[0].verdict_digest);
    const db = new DatabaseSync(join(home, "ygl-trees.db"));
    try { expect(Number((db.prepare("SELECT COUNT(*) c FROM events WHERE kind='verify.tree.run'").get() as any).c)).toBe(2); } finally { db.close(); }
  }, 180_000);
});
