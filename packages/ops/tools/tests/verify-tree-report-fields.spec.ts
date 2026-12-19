/** #518 S10: report target and Q9-A advisory, driven through the published CLI. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { neutralCwd } from "../../../../tests/support/verification-fixtures";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { jcsCanonical } from "../src/jcs";
import { buildArchive, appendRegistry, verifyArchiveFile } from "../src/archive";
import { payloadHash } from "../../../verify/core/src/engine";

const REPO = resolve(__dirname, "../../../..");
const BIN = resolve(REPO, "dist/bundle/bin.cjs");
const HAS_BIN = spawnSync(process.execPath, [BIN, "--version"], { encoding: "utf8" }).status === 0;
let HOME = "";

function run(args: string[]) {
  const r = spawnSync(process.execPath, [BIN, ...args, "--json"], {
    cwd: neutralCwd(),
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, YGL_HOME: HOME, YGL_SESSION: "tree-report-fields" },
  });
  let j: any = null;
  try { j = JSON.parse((r.stdout || "").trim()); } catch { j = null; }
  return { rc: r.status ?? -1, j, out: (r.stdout || "").trim(), err: (r.stderr || "").trim() };
}

type Target = { kind: string; id: string; sha256?: string };

let n = 0;
/** Submits and prepares one single-leaf tree, optionally with a frozen `target`. */
function prepareTree(target?: Target, extra: Record<string, unknown> = {}) {
  const file = join(HOME, `tree-${++n}.json`);
  writeFileSync(file, JSON.stringify({
    tree_spec_version: 1, root: "root",
    nodes: [
      { id: "root", kind: "group", aggregate: "all_pass", children: ["a"] },
      { id: "a", kind: "leaf", spec_id: "spec_pass" },
    ],
    ...(target ? { target } : {}),
    ...extra,
  }));
  const sub = run(["verify", "submit", "--title", `树 ${n}`, "--text", file]);
  expect(sub.rc, sub.out + sub.err).toBe(0);
  const prep = run(["verify", "tree", "prepare", sub.j.material_id]);
  expect(prep.rc, JSON.stringify(prep.j) + prep.out + prep.err).toBe(0);
  return prep.j.tree_spec_id as string;
}

describe.skipIf(!HAS_BIN)("#518 S10 tree report fields (v1.2 §5): target and advisory.round_gap", () => {
  let snap = "";
  let snapSha = "";
  let originalReport: any;

  beforeAll(() => {
    HOME = mkdtempSync(join(tmpdir(), "ygl-tree-report-fields-"));
    expect(run(["db", "init"]).rc).toBe(0);
    expect(run(["project", "new", "p"]).rc).toBe(0);
    const sid = "spec_pass";
    mkdirSync(join(HOME, "verify", "specs", sid), { recursive: true });
    mkdirSync(join(HOME, "verify", "materials", "mat_" + sid), { recursive: true });
    writeFileSync(join(HOME, "verify", "materials", "mat_" + sid, "material.txt"), "fixture " + sid);
    writeFileSync(join(HOME, "verify", "materials", "mat_" + sid, "material.json"), JSON.stringify({ material_id: "mat_" + sid, title: sid, created: "2026-10-22T00:00:00.000Z", text_sha256: "", text_path: "material.txt", files: [] }));
    writeFileSync(join(HOME, "verify", "specs", sid, "prepare.json"), JSON.stringify({ material_id: "mat_" + sid }));
    writeFileSync(join(HOME, "verify", "specs", sid, "spec.json"), JSON.stringify({
      contract_version: "1.2", spec_id: sid, spec_version: 1, title: sid, domain: "general",
      created: "2026-10-22T00:00:00.000Z", runtime_min: "",
      verifier: { engine_version: "0.114.18", corpus_version: "1.2" },
      as_of: { kind: "snapshot", value: "2026-10-19T00:00:00.000Z" }, attachments: [], sealed: { review: false },
      vu: [{ id: "V1", role: "assert", title: sid, severity: "S3", source_clause: "x", expected_from: { quote: "x", locator: "m:1" }, checker: { type: "exists", sql: "select 1 from t where id=1", expect: true } }],
    }));
    snap = join(HOME, "snap.db");
    const db = new DatabaseSync(snap);
    db.exec("CREATE TABLE t(id INTEGER); INSERT INTO t VALUES(1);");
    db.close();
    const leaf = run(["verify", "tree", "run", prepareTree(), "--db", snap]);
    expect(leaf.rc, leaf.out + leaf.err).toBe(0);
    const leafNode = leaf.j.nodes.find((x: any) => x.node_id === "a");
    snapSha = leafNode.data_source.sha256;
    originalReport = JSON.parse(readFileSync(join(HOME, "verify", "reports", leafNode.report_id + ".json"), "utf8"));
    expect(snapSha).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  afterAll(() => {
    rmSync(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  // ── 1. 守护：契约已定死、实现已满足的语义 ─────────────────────────────
  // 每条只钉一个可被单独打破的语义。经变异核验，以下两条断言在 CLI 黑盒下**无法**做成有判别力，
  // 故不写：①「target 进 verdict_digest」——不同 tree 的 tree_spec_sha256 本身就不同；
  // ②「stale 进 verdict_digest」—— STALE 树与 PASS 树的 nodes[].verdict 本身就不同。
  // 字段是否进投影只能由读 digest 投影源码的单测来钉（实现片若需要，应写在包内单测里）。
  describe("guards: target semantics the contract already fixes", () => {
    const declared = (target: Target) => run(["verify", "tree", "run", prepareTree(target), "--db", snap]);
    const leafOf = (r: any) => r.j.nodes.find((x: any) => x.node_id === "a");

    it("a leaf whose data_source misses the declared target is STALE and blocks PASS (v1.2 §2.2, Q8)", () => {
      const r = declared({ kind: "sqlite-snapshot", id: "someone-elses-snapshot" });
      expect(r.rc, r.out + r.err).toBe(0);
      expect(r.j.verdict).toBe("STALE");
      expect(r.j.nodes.find((x: any) => x.node_id === "root").verdict).toBe("STALE");
      expect(leafOf(r).stale).toBe(true);
      expect(leafOf(r).stale_reason).toContain("target mismatch");
    });

    it("a matching declared target (kind + id + sha256) does not make the leaf STALE", () => {
      const r = declared({ kind: "sqlite-snapshot", id: "snap.db", sha256: snapSha });
      expect(r.rc, r.out + r.err).toBe(0);
      expect(r.j.verdict).toBe("PASS");
      expect(leafOf(r).stale).toBe(false);
    });
  });

  // Independently reconstruct the frozen v1.2 verdict projection from report fields.
  function expectDigest(report: any, root = "root") {
    expect(report.verdict_digest).toBe(createHash("sha256").update(jcsCanonical({
      tree_spec_sha256: report.tree_spec_sha256,
      root,
      target: report.target,
      nodes: report.nodes.slice().sort((a: any, b: any) => a.node_id.localeCompare(b.node_id)).map((node: any) => ({
        id: node.node_id, verdict: node.verdict, aggregate: node.aggregate ?? null,
        pinned: node.pinned === true, stale: node.stale === true, report_verdict: node.report_verdict ?? null,
      })),
      pinned: report.pinned,
    })).digest("hex"));
  }

  function treeRun(id: string, ...flags: string[]) {
    const result = run(["verify", "tree", "run", id, ...flags]);
    expect(result.rc, result.out + result.err).toBe(0);
    return result.j;
  }

  it("REPORT-TARGET carries the frozen target and persists it verbatim", () => {
    const target = { kind: "sqlite-snapshot", id: "snap.db", sha256: snapSha };
    const report = treeRun(prepareTree(target), "--db", snap);
    expect(report.target).toEqual(target);
    const stored = run(["verify", "tree", "report", report.tree_run_id]);
    expect(stored.rc).toBe(0);
    expect(stored.j.target).toEqual(target);
    expect(stored.j.advisory).toEqual(report.advisory);
    expectDigest(report);
  });

  it("REPORT-TARGET is explicitly null when not declared", () => {
    const report = treeRun(prepareTree(), "--db", snap);
    expect(report.target).toBeNull();
    expectDigest(report);
  });

  it("REPORT-TARGET agrees with the actual run override and digest projection", () => {
    const id = prepareTree({ kind: "sqlite-snapshot", id: "unmatched" });
    const report = treeRun(id, "--db", snap, "--target", "sqlite-snapshot:snap.db#" + snapSha);
    expect(report.verdict).toBe("PASS");
    expect(report.target).toEqual({ kind: "sqlite-snapshot", id: "snap.db", sha256: snapSha });
    expectDigest(report);
  });

  // Re-seal synthetic historic report fixtures with the real archive builder.
  // The archive creation timestamp deliberately differs from report.finished.
  function pin(label: string, finished?: string) {
    const verifyRoot = join(HOME, "verify");
    const rep = { ...originalReport, run_id: "run_" + createHash("sha256").update(label).digest("hex").slice(0, 12), finished };
    rep.payload_sha256 = payloadHash(rep);
    writeFileSync(join(verifyRoot, "reports", rep.run_id + ".json"), JSON.stringify(rep));
    const built = buildArchive({ verifyRoot, runId: rep.run_id, created: "2021-01-01T00:00:00Z", skipMaterials: true });
    expect(verifyArchiveFile(built.path).ok).toBe(true);
    appendRegistry(verifyRoot, rep.run_id, { id: rep.spec_id, version: rep.verifier.spec_version }, {
      archive_id: built.manifest.archive_id, archive_sha256: built.manifest.archive_sha256,
      zip_sha256: built.zip_sha256, filename: built.filename, path: built.path,
      created: built.manifest.created, with: built.manifest.with,
    });
    return built;
  }
  function pinnedTree(pins: Record<string, string>) {
    const ids = Object.keys(pins);
    return prepareTree(undefined, {
      nodes: [{ id: "root", kind: "group", aggregate: "all_pass", children: ids },
        ...ids.map(id => ({ id, kind: "leaf", spec_id: "spec_pass" }))],
      pinned: pins,
    });
  }

  it("REPORT-ADVISORY is not_applicable for live leaves", () => {
    const report = treeRun(prepareTree(), "--db", snap);
    expect(report.advisory.round_gap).toEqual({ basis: "pinned_report_finished", unit: "ms", status: "not_applicable", max: null, measured: [], unknown: [] });
  });

  it("REPORT-ADVISORY measures verified pinned completion, takes the maximum and stays outside verdict/digest", () => {
    const early = "2020-01-01T00:00:00Z", late = "2020-01-02T00:00:00Z";
    const a = pin("early", early), b = pin("late", late);
    const id = pinnedTree({ z: b.manifest.archive_sha256, a: a.manifest.archive_sha256 });
    const first = treeRun(id);
    const start = Date.parse(first.audit.round_started_at);
    expect(first.advisory.round_gap).toEqual({
      basis: "pinned_report_finished", unit: "ms", status: "measured", max: start - Date.parse(early),
      measured: [{ node_id: "a", gap_ms: start - Date.parse(early) }, { node_id: "z", gap_ms: start - Date.parse(late) }], unknown: [],
    });
    expect(first.verdict).toBe("PASS");
    expectDigest(first);
    const second = treeRun(id);
    expect(second.advisory.round_gap.max).toBeGreaterThan(first.advisory.round_gap.max);
    expect(second.verdict_digest).toBe(first.verdict_digest);
    expect(second.verdict).toBe(first.verdict);
    expect(second.nodes.map((x: any) => x.verdict)).toEqual(first.nodes.map((x: any) => x.verdict));
    const stored = run(["verify", "tree", "report", first.tree_run_id]);
    expect(stored.rc).toBe(0);
    expect(stored.j.advisory).toEqual(first.advisory);
  });

  it("missing, invalid and future completion timestamps stay unknown, with partial values preserved", () => {
    const known = pin("known", "2020-01-01T00:00:00Z");
    const missing = pin("missing");
    const invalid = pin("invalid", "2020-02-30T00:00:00Z");
    const future = pin("future", "9999-01-01T00:00:00Z");
    const pins = { missing: missing.manifest.archive_sha256, invalid: invalid.manifest.archive_sha256, future: future.manifest.archive_sha256 };
    const partial = treeRun(pinnedTree({ ...pins, known: known.manifest.archive_sha256 }));
    expect(partial.advisory.round_gap).toMatchObject({ status: "partial", max: Date.parse(partial.audit.round_started_at) - Date.parse("2020-01-01T00:00:00Z"), unknown: ["future", "invalid", "missing"] });
    expect(partial.verdict).toBe("PASS");
    const allUnknown = treeRun(pinnedTree(pins));
    expect(allUnknown.advisory.round_gap).toMatchObject({ status: "unknown", max: null, measured: [], unknown: ["future", "invalid", "missing"] });
    expect(allUnknown.verdict).toBe("PASS");
  });

  it("tampered pinned archives remain neutralized and supply no measured timestamp", () => {
    const built = pin("tampered", "2020-01-01T00:00:00Z");
    const id = pinnedTree({ a: built.manifest.archive_sha256 });
    writeFileSync(built.path, Buffer.concat([readFileSync(built.path), Buffer.from("tampered")]));
    const report = treeRun(id);
    expect(report.verdict).toBe("NEUTRALIZED");
    expect(report.advisory.round_gap).toMatchObject({ status: "unknown", max: null, measured: [], unknown: ["a"] });
  });

  it("skipped pinned leaves do not contribute to round_gap", () => {
    const first = pin("first", "2020-01-02T00:00:00Z");
    const skipped = pin("skipped", "2020-01-01T00:00:00Z");
    const id = prepareTree({ kind: "sqlite-snapshot", id: "mismatch" }, {
      tree_contract_version: "1.3",
      nodes: [{ id: "root", kind: "group", aggregate: "seq", children: ["a", "b"] },
        { id: "a", kind: "leaf", spec_id: "spec_pass" }, { id: "b", kind: "leaf", spec_id: "spec_pass" }],
      pinned: { a: first.manifest.archive_sha256, b: skipped.manifest.archive_sha256 },
    });
    const report = treeRun(id);
    expect(report.nodes.find((x: any) => x.node_id === "b").skipped).toBe(true);
    expect(report.advisory.round_gap).toMatchObject({ status: "measured", measured: [{ node_id: "a", gap_ms: Date.parse(report.audit.round_started_at) - Date.parse("2020-01-02T00:00:00Z") }], unknown: [] });
  });

  it("legacy tree reports stay readable and byte-identical", () => {
    const report = treeRun(prepareTree(), "--db", snap);
    const { advisory, report_path, ...legacy } = report;
    const file = join(HOME, "verify", "tree-reports", "tr_legacy.json");
    writeFileSync(file, JSON.stringify({ ...legacy, tree_run_id: "tr_legacy" }));
    const bytes = readFileSync(file);
    const read = run(["verify", "tree", "report", "tr_legacy"]);
    expect(read.rc).toBe(0);
    expect(read.j.advisory).toBeUndefined();
    expect(readFileSync(file)).toEqual(bytes);
  });
});
