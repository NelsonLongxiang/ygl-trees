/**
 * #518 S13 / V21: a fleet tree binds different snapshots to different leaves.
 *
 * Contract (verify-tree-run-contract.md L78/L165): a bare `--db <snapshot>` is the default for every
 * leaf; a repeated `--db node=<path>` overrides it for that leaf; a leaf with no binding at all → rc2.
 * The implementation and the skill documentation already ship this; these tests pin it with a real CLI.
 *
 * "Does not cross databases" is proved with data, not by reading report fields: every leaf runs the SAME
 * spec (does table t contain id=1?), and only snapshot A contains that row. If two leaves ever shared a
 * snapshot they would return the same verdict and the test fails.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { neutralCwd } from "../../../../tests/support/verification-fixtures";

const REPO = resolve(__dirname, "../../../..");
const BIN = join(REPO, "dist/bundle/bin.cjs");
const HAS_BIN = spawnSync(process.execPath, [BIN, "--version"], { encoding: "utf8" }).status === 0;

const group = (id: string, children: string[]) => ({ id, kind: "group", aggregate: "all_pass", children });
const leaf = (id: string, extra: Record<string, unknown> = {}) => ({ id, kind: "leaf", spec_id: "spec_row_one", ...extra });

describe.skipIf(!HAS_BIN)("V21 fleet multi-snapshot per-node binding", () => {
  let home: string;
  let snapshotHasRow: string;
  let snapshotNoRow: string;

  function cli(args: string[]) {
    const r = spawnSync(process.execPath, [BIN, ...args, "--json"], {
      cwd: neutralCwd(),
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, YGL_HOME: home, YGL_SESSION: "tree-v21-fleet", YGL_DB_URL: "", YGL_NO_UPDATE_CHECK: "1" },
    });
    expect(r.error).toBeUndefined();
    let j: any = null;
    try { j = JSON.parse((r.stdout || "").trim()); } catch { j = null; }
    return { rc: r.status ?? -1, j, out: (r.stdout || "").trim(), err: ((r.stderr || "").trim() + (r.error ? " SPAWNERR:" + r.error.message : "")) };
  }

  function must(args: string[]) {
    const r = cli(args);
    expect(r.rc, r.out + r.err).toBe(0);
    return r.j;
  }

  /** A SQLite snapshot containing table t with the given ids. */
  function snapshot(name: string, ids: number[]) {
    const path = join(home, name);
    const db = new DatabaseSync(path);
    try {
      db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY);");
      for (const id of ids) db.exec("INSERT INTO t(id) VALUES(" + id + ")");
    } finally { db.close(); }
    return path;
  }

  function freezeSpec() {
    const id = "spec_row_one";
    const material = join(home, "verify", "materials", "mat_" + id);
    const spec = join(home, "verify", "specs", id);
    mkdirSync(material, { recursive: true });
    mkdirSync(spec, { recursive: true });
    writeFileSync(join(material, "material.txt"), "fixture " + id);
    writeFileSync(join(material, "material.json"), JSON.stringify({
      material_id: "mat_" + id, title: id, created: "2026-10-22T00:00:00.000Z",
      text_sha256: "", text_path: "material.txt", files: [],
    }));
    writeFileSync(join(spec, "prepare.json"), JSON.stringify({ material_id: "mat_" + id }));
    writeFileSync(join(spec, "spec.json"), JSON.stringify({
      contract_version: "1.2", spec_id: id, spec_version: 1, title: id, domain: "general",
      created: "2026-10-22T00:00:00.000Z", runtime_min: "",
      verifier: { engine_version: "0.114.18", corpus_version: "1.2" },
      as_of: { kind: "snapshot", value: "2026-10-19T00:00:00.000Z" }, attachments: [], sealed: { review: false },
      vu: [{
        id: "V1", role: "assert", title: "table t holds id=1", severity: "S3", source_clause: "x",
        expected_from: { quote: "x", locator: "m:1" },
        checker: { type: "exists", sql: "select 1 from t where id=1", expect: true },
      }],
    }));
  }

  function prepare(nodes: unknown[]) {
    const file = join(home, "tree-" + readdirSync(home).length + ".json");
    writeFileSync(file, JSON.stringify({ tree_spec_version: 1, root: "root", nodes }));
    const submitted = must(["verify", "submit", "--title", "V21 fleet", "--text", file]);
    return must(["verify", "tree", "prepare", submitted.material_id]).tree_spec_id;
  }

  const verdictsOf = (result: any) => Object.fromEntries(result.nodes.map((n: any) => [n.node_id, n.verdict]));
  const sourcesOf = (result: any) => Object.fromEntries(
    result.nodes.filter((n: any) => n.kind === "leaf").map((n: any) => [n.node_id, readFileSync(join(home, "verify", "reports", n.report_id + ".json"), "utf8")]),
  );

  function fingerprint() {
    const base = join(home, "verify");
    const out: string[] = [];
    if (!existsSync(base)) return out;
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else out.push(p.slice(base.length + 1) + "|" + readFileSync(p).byteLength);
      }
    };
    walk(base);
    return out;
  }

  beforeAll(() => {
    mkdirSync(join(REPO, "tmp"), { recursive: true });
    home = mkdtempSync(join(REPO, "tmp", "tree-v21-fleet-"));
    must(["db", "init"]);
    must(["project", "new", "fleet"]);
    freezeSpec();
    snapshotHasRow = snapshot("has-row.sqlite", [1]);
    snapshotNoRow = snapshot("no-row.sqlite", [2]);
  }, 60_000);

  afterAll(() => {
    if (home) rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("each leaf reads its own snapshot: the same spec passes on one and fails on the other, with no cross-talk", () => {
    const id = prepare([
      group("root", ["a", "b"]),
      leaf("a"),
      leaf("b"),
    ]);
    const result = must(["verify", "tree", "run", id,
      "--db", "a=" + snapshotHasRow,
      "--db", "b=" + snapshotNoRow,
    ]);

    // Both leaves ran the same spec. Different verdicts are only possible if they read different files.
    expect(verdictsOf(result)).toEqual({ a: "PASS", b: "FAIL", root: "FAIL" });

    // Each leaf report records the snapshot it actually read.
    const reports: Record<string, any> = {};
    for (const n of result.nodes.filter((x: any) => x.kind === "leaf")) reports[n.node_id] = JSON.parse(sourcesOf(result)[n.node_id]);
    expect(reports.a.data_source.source).toBe("has-row.sqlite");
    expect(reports.b.data_source.source).toBe("no-row.sqlite");
    expect(reports.a.data_source.sha256).not.toBe(reports.b.data_source.sha256);

    // The group report folds its direct children and nothing else.
    const groupNode = result.nodes.find((n: any) => n.node_id === "root");
    const groupReport = JSON.parse(readFileSync(join(home, "verify", "reports", groupNode.report_id + ".json"), "utf8"));
    expect(groupReport.overall).toBe("FAIL");
    expect(Object.fromEntries(groupReport.vu.map((v: any) => [v.id, v.verdict]))).toEqual({ a: "PASS", b: "FAIL" });
  }, 60_000);

  it("a node binding overrides the default --db, and unbound leaves fall back to the default", () => {
    const id = prepare([
      group("root", ["a", "b", "c"]),
      leaf("a"),
      leaf("b"),
      leaf("c"),
    ]);
    // Default is the snapshot WITH the row. Only b is overridden to the snapshot WITHOUT it.
    const result = must(["verify", "tree", "run", id,
      "--db", snapshotHasRow,
      "--db", "b=" + snapshotNoRow,
    ]);
    expect(verdictsOf(result)).toEqual({ a: "PASS", b: "FAIL", c: "PASS", root: "FAIL" });

    const sources = sourcesOf(result);
    expect(JSON.parse(sources.a).data_source.source).toBe("has-row.sqlite");
    expect(JSON.parse(sources.b).data_source.source).toBe("no-row.sqlite");
    expect(JSON.parse(sources.c).data_source.source).toBe("has-row.sqlite");
  }, 60_000);

  it("order of the flags does not matter: the default may come after a node binding", () => {
    const id = prepare([group("root", ["a", "b"]), leaf("a"), leaf("b")]);
    const result = must(["verify", "tree", "run", id,
      "--db", "a=" + snapshotNoRow,
      "--db", snapshotHasRow,
    ]);
    expect(verdictsOf(result)).toEqual({ a: "FAIL", b: "PASS", root: "FAIL" });
  }, 60_000);

  it("a db binding frozen into the tree spec is used, and a CLI node binding still overrides it", () => {
    const specBound = prepare([
      group("root", ["a", "b"]),
      leaf("a", { db: snapshotNoRow }),
      leaf("b"),
    ]);
    // No default given: a uses its frozen binding, b falls back to the default passed here.
    const fromSpec = must(["verify", "tree", "run", specBound, "--db", snapshotHasRow]);
    expect(verdictsOf(fromSpec)).toEqual({ a: "FAIL", b: "PASS", root: "FAIL" });
    expect(JSON.parse(sourcesOf(fromSpec).a).data_source.source).toBe("no-row.sqlite");

    // The command line wins over the frozen binding.
    const overridden = must(["verify", "tree", "run", specBound,
      "--db", snapshotHasRow,
      "--db", "a=" + snapshotHasRow,
    ]);
    expect(verdictsOf(overridden)).toEqual({ a: "PASS", b: "PASS", root: "PASS" });
    expect(JSON.parse(sourcesOf(overridden).a).data_source.source).toBe("has-row.sqlite");
  }, 60_000);

  it("a leaf with no default, no node binding and no frozen binding refuses with rc2 before writing anything", () => {
    const id = prepare([group("root", ["a", "b"]), leaf("a"), leaf("b")]);
    const before = fingerprint();
    const r = cli(["verify", "tree", "run", id, "--db", "a=" + snapshotHasRow]);
    expect(r.rc).toBe(2);
    expect(r.j.error).toMatch(/precheck failed, nothing was run or written/);
    expect(r.j.error).toMatch(/no --db binding for leaf b/);
    expect(fingerprint()).toEqual(before);
  }, 60_000);

  it("a repeated bare --db applies the last value as the default for every leaf", () => {
    const id = prepare([group("root", ["a", "b"]), leaf("a"), leaf("b")]);
    // Observed behaviour, pinned as-is: treeRun assigns each bare --db to the default in order, so the last
    // one wins (the same convention lastDbFlag applies in the single-spec subcommands).
    const result = must(["verify", "tree", "run", id, "--db", snapshotHasRow, "--db", snapshotNoRow]);
    const sources = sourcesOf(result);
    expect(JSON.parse(sources.a).data_source.source).toBe("no-row.sqlite");
    expect(JSON.parse(sources.b).data_source.source).toBe("no-row.sqlite");
  }, 60_000);
});
