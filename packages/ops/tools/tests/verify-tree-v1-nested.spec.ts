/** #518 S12 / V1: three-level tree, postorder FAIL propagation and a real report/archive for every node. */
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
const tree = {
  tree_spec_version: 1, root: "root",
  nodes: [
    { id: "root", kind: "group", aggregate: "all_pass", children: ["left", "right"] },
    { id: "left", kind: "group", aggregate: "all_pass", children: ["a", "b"] },
    { id: "right", kind: "group", aggregate: "all_pass", children: ["c"] },
    { id: "a", kind: "leaf", spec_id: "spec_present" },
    { id: "b", kind: "leaf", spec_id: "spec_required" },
    { id: "c", kind: "leaf", spec_id: "spec_present" },
  ],
};

describe.skipIf(!HAS_BIN)("V1 three-level tree reports and archived verdict propagation", () => {
  let home: string;
  let treeId: string;
  let failSnapshot: string;
  let passSnapshot: string;
  let errorSnapshot: string;

  function cli(args: string[]) {
    const r = spawnSync(process.execPath, [BIN, ...args, "--json"], {
      cwd: neutralCwd(), encoding: "utf8", timeout: 60_000,
      env: { ...process.env, YGL_HOME: home, YGL_SESSION: "tree-v1-nested", YGL_DB_URL: "", YGL_NO_UPDATE_CHECK: "1" },
    });
    expect(r.status, (r.error?.message ?? "") + r.stdout + r.stderr).toBe(0);
    return JSON.parse(r.stdout);
  }

  function leafSpec(id: string, required: number) {
    const materialId = "mat_" + id;
    const material = join(home, "verify", "materials", materialId);
    const spec = join(home, "verify", "specs", id);
    mkdirSync(material, { recursive: true });
    mkdirSync(spec, { recursive: true });
    writeFileSync(join(material, "material.txt"), "fixture " + id);
    writeFileSync(join(material, "material.json"), JSON.stringify({ material_id: materialId,
      title: id, created: "2026-10-22T00:00:00.000Z", text_sha256: "", text_path: "material.txt", files: [] }));
    writeFileSync(join(spec, "prepare.json"), JSON.stringify({ material_id: materialId }));
    writeFileSync(join(spec, "spec.json"), JSON.stringify({
      contract_version: "1.2", spec_id: id, spec_version: 1, title: id, domain: "general",
      created: "2026-10-22T00:00:00.000Z", runtime_min: "",
      verifier: { engine_version: "0.114.18", corpus_version: "1.2" },
      as_of: { kind: "snapshot", value: "2026-10-19T00:00:00.000Z" }, attachments: [], sealed: { review: false },
      vu: [{ id: "V1", role: "assert", title: id, severity: "S3", source_clause: "x",
        expected_from: { quote: "x", locator: "m:1" },
        checker: { type: "exists", sql: "select 1 from t where id=" + required, expect: true } }],
    }));
  }

  function snapshot(name: string, withRequired: boolean) {
    const path = join(home, name);
    const db = new DatabaseSync(path);
    try {
      db.exec("CREATE TABLE t(id INTEGER); INSERT INTO t VALUES(1);");
      if (withRequired) db.exec("INSERT INTO t VALUES(2);");
    } finally { db.close(); }
    return path;
  }

  beforeAll(() => {
    mkdirSync(join(REPO, "tmp"), { recursive: true });
    home = mkdtempSync(join(REPO, "tmp", "tree-v1-nested-"));
    cli(["db", "init"]);
    cli(["project", "new", "v1"]);
    leafSpec("spec_present", 1);
    leafSpec("spec_required", 2);
    failSnapshot = snapshot("one-missing.db", false);
    passSnapshot = snapshot("all-present.db", true);
    // An existing SQLite file passes preflight, but each query against t errors.
    errorSnapshot = join(home, "missing-table.db");
    const db = new DatabaseSync(errorSnapshot);
    try { db.exec("CREATE TABLE unrelated(id INTEGER)"); } finally { db.close(); }
    const input = join(home, "tree.json");
    writeFileSync(input, JSON.stringify(tree));
    const submitted = cli(["verify", "submit", "--title", "Three-level V1", "--text", input]);
    treeId = cli(["verify", "tree", "prepare", submitted.material_id]).tree_spec_id;
  }, 60_000);

  afterAll(() => {
    if (home) rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  function assertRound(snapshotPath: string, expected: Record<string, string>, bindings: string[] = []) {
    const result = cli(["verify", "tree", "run", treeId, "--db", snapshotPath, ...bindings]);
    const reportVerdict = (id: string) => expected[id] === "INFRA_BLOCKED" ? "ERROR" : expected[id];
    expect(result.verdict).toBe(expected.root);
    expect(result.nodes).toHaveLength(tree.nodes.length);
    expect(Object.fromEntries(result.nodes.map((n: any) => [n.node_id, n.verdict]))).toEqual(expected);
    expect(new Set(result.nodes.map((n: any) => n.report_id)).size).toBe(tree.nodes.length);
    const positions = new Map<string, number>(result.nodes.map((n: any, i: number) => [n.node_id, i]));
    for (const group of tree.nodes.filter(n => n.kind === "group")) {
      for (const child of group.children!) expect(positions.get(child)!).toBeLessThan(positions.get(group.id)!);
    }
    for (const node of result.nodes) {
      const definition = tree.nodes.find(n => n.id === node.node_id)!;
      expect(node.report_id).toMatch(/^run_/);
      expect(node.archive_sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
      const stored = JSON.parse(readFileSync(join(home, "verify", "reports", node.report_id + ".json"), "utf8"));
      expect(stored.run_id).toBe(node.report_id);
      expect(stored.overall).toBe(reportVerdict(node.node_id));
      expect(stored.payload_sha256).toMatch(/^(?:sha256:)?[0-9a-f]{64}$/);
      const verified = cli(["verify", "archive", "verify", node.archive_path]);
      expect(verified.ok).toBe(true);
      const archived = readArchiveReport(node.archive_path);
      expect(archived).toEqual(stored);
      if (definition.kind === "group") {
        expect(stored.tree).toMatchObject({ tree_spec_id: treeId, node_id: node.node_id, verdict: expected[node.node_id], aggregate: "all_pass" });
        expect(Object.fromEntries(stored.vu.map((v: any) => [v.id, v.verdict]))).toEqual(Object.fromEntries(definition.children!.map(id => [id, reportVerdict(id)])));
      } else {
        expect(stored.spec_id).toBe(definition.spec_id);
        expect(stored.vu[0].verdict).toBe(reportVerdict(node.node_id));
        expect(node.report_verdict).toBe(reportVerdict(node.node_id));
      }
    }
    const echoed = cli(["verify", "tree", "report", result.tree_run_id]);
    expect(echoed.verdict).toBe(result.verdict);
    expect(echoed.nodes).toEqual(result.nodes);
    expect(echoed.verdict_digest).toBe(result.verdict_digest);
    return result;
  }

  it("one failing leaf propagates through its group to the root, with all six reports and archives", () => {
    assertRound(failSnapshot, { a: "PASS", b: "FAIL", left: "FAIL", c: "PASS", right: "PASS", root: "FAIL" });
  }, 60_000);

  it("V3: one ERROR leaf blocks its group and root while the healthy branch passes", () => {
    assertRound(passSnapshot, { a: "PASS", b: "INFRA_BLOCKED", left: "INFRA_BLOCKED", c: "PASS", right: "PASS", root: "INFRA_BLOCKED" },
      ["--db", "b=" + errorSnapshot]);
  }, 60_000);

  it("V3: all ERROR leaves block every group and retain the ordinary ERROR reports", () => {
    assertRound(errorSnapshot, { a: "INFRA_BLOCKED", b: "INFRA_BLOCKED", left: "INFRA_BLOCKED", c: "INFRA_BLOCKED", right: "INFRA_BLOCKED", root: "INFRA_BLOCKED" });
  }, 60_000);

  it("the same frozen tree passes when the missing row is present", () => {
    assertRound(passSnapshot, { a: "PASS", b: "PASS", left: "PASS", c: "PASS", right: "PASS", root: "PASS" });
  }, 60_000);
});
