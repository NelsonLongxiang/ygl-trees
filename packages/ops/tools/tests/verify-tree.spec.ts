/**
 * A1 契约 v1.0 · `verify tree prepare`（prepare 期冻结/校验）。
 * 覆盖 V5 环、V12 深度、V16 未知算子、V17 同轮 pinned 自引用（prepare 面）、Q6 空组，
 * 以及悬空/重复 id/不可达/缺 spec/pinned 形状。run/report 面随后续施工补。
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { neutralCwd } from "../../../../tests/support/verification-fixtures";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { aggregateTreeVerdict } from "../src/verify-cmds";

const REPO = resolve(__dirname, "../../../..");
const BIN = resolve(REPO, "dist/bundle/bin.cjs");
const HAS_BIN = spawnSync(process.execPath, [BIN, "--version"], { encoding: "utf8" }).status === 0;
let HOME = "";
let WORK = "";

function run(args: string[]) {
  const r = spawnSync(process.execPath, [BIN, ...args, "--json"], {
    cwd: neutralCwd(), // absolute fixture inputs/home remain project-local
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, YGL_HOME: HOME, YGL_SESSION: "tree-prepare" },
  });
  let j: any = null;
  try { j = JSON.parse((r.stdout || "").trim()); } catch { j = null; }
  return { rc: r.status ?? -1, j, out: (r.stdout || "").trim(), err: (r.stderr || "").trim() + (r.error ? " SPAWNERR:" + r.error.message : "") };
}

let n = 0;
function submitTree(obj: unknown, extraArgs: string[] = []) {
  const file = join(WORK, `tree-${++n}.json`);
  writeFileSync(file, JSON.stringify(obj));
  const sub = run(["verify", "submit", "--title", `树 ${n}`, "--text", file]);
  expect(sub.rc).toBe(0);
  return run(["verify", "tree", "prepare", sub.j.material_id, ...extraArgs]);
}

const leaf = (id: string, spec = "spec_a") => ({ id, kind: "leaf", spec_id: spec });
const group = (id: string, children: string[], aggregate = "all_pass") => ({ id, kind: "group", aggregate, children });

describe.skipIf(!HAS_BIN)("verify tree prepare (A1)", () => {
  beforeAll(() => {
    HOME = mkdtempSync(join(tmpdir(), "ygl-tree-prepare-"));
    WORK = mkdtempSync(join(tmpdir(), "ygl-tree-files-"));
    // minimal frozen specs so leaf references resolve
    for (const sid of ["spec_a", "spec_b"]) {
      mkdirSync(join(HOME, "verify", "specs", sid), { recursive: true });
      writeFileSync(join(HOME, "verify", "specs", sid, "spec.json"), JSON.stringify({ spec_id: sid, verifier: { spec_version: 1 } }));
    }
    expect(run(["db", "init"]).rc).toBe(0);
    expect(run(["project", "new", "p"]).rc).toBe(0);
  });
  afterAll(() => {
    rmSync(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    rmSync(WORK, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("valid tree freezes: id/sha/nodes + file written", () => {
    const r = submitTree({ tree_spec_version: 1, root: "root", nodes: [group("root", ["a", "b"]), leaf("a"), leaf("b")] });
    expect(r.rc).toBe(0);
    expect(String(r.j.tree_spec_id)).toMatch(/^ts_[0-9a-f]{12}$/);
    expect(String(r.j.tree_spec_sha256)).toMatch(/^[0-9a-f]{64}$/);
    expect(r.j.nodes).toBe(3);
    expect(existsSync(r.j.path)).toBe(true);
  });

  it("V5 cycle → rc=2", () => {
    const r = submitTree({ tree_spec_version: 1, root: "a", nodes: [group("a", ["b"]), group("b", ["a"])] });
    expect(r.rc).toBe(2);
    expect(String(r.j.error)).toMatch(/cycle detected/);
  });

  it("V16 unknown aggregate → rc=2", () => {
    const r = submitTree({ tree_spec_version: 1, root: "root", nodes: [group("root", ["a"], "median"), leaf("a")] });
    expect(r.rc).toBe(2);
    expect(String(r.j.error)).toMatch(/unknown aggregate 'median'/);
  });

  it("Q6 empty group → rc=2", () => {
    const r = submitTree({ tree_spec_version: 1, root: "root", nodes: [group("root", [])] });
    expect(r.rc).toBe(2);
    expect(String(r.j.error)).toMatch(/empty group rejected/);
  });

  it("V12 depth > 16 → rc=2", () => {
    const nodes: any[] = [];
    for (let i = 0; i < 17; i++) nodes.push(group(`g${i}`, i === 16 ? ["leaf"] : [`g${i + 1}`]));
    nodes.push(leaf("leaf"));
    const r = submitTree({ tree_spec_version: 1, root: "g0", nodes });
    expect(r.rc).toBe(2);
    expect(String(r.j.error)).toMatch(/depth exceeds 16/);
  });

  it("dangling child / duplicate id / unreachable node → rc=2", () => {
    expect(submitTree({ tree_spec_version: 1, root: "root", nodes: [group("root", ["nope"])] }).rc).toBe(2);
    expect(submitTree({ tree_spec_version: 1, root: "root", nodes: [group("root", ["a"]), leaf("a"), leaf("a")] }).rc).toBe(2);
    const unreach = submitTree({
      tree_spec_version: 1,
      root: "root",
      nodes: [group("root", ["a"]), leaf("a"), leaf("orphan")],
    });
    expect(unreach.rc).toBe(2);
    expect(String(unreach.j.error)).toMatch(/unreachable node/);
  });

  it("missing leaf spec → rc=2", () => {
    const r = submitTree({ tree_spec_version: 1, root: "root", nodes: [group("root", ["a"]), leaf("a", "spec_missing")] });
    expect(r.rc).toBe(2);
    expect(String(r.j.error)).toMatch(/spec not found: spec_missing/);
  });

  it("V17 pinned target unknown / bad sha / archive absent → rc=2", () => {
    const base = { tree_spec_version: 1, root: "root", nodes: [group("root", ["a"]), leaf("a")] };
    expect(submitTree({ ...base, pinned: { nope: "a".repeat(64) } }).rc).toBe(2);
    expect(submitTree({ ...base, pinned: { a: "zz" } }).rc).toBe(2);
    const good = "b".repeat(64);
    const r = submitTree(base, ["--pinned", `a=${good}`]);
    expect(r.rc).toBe(2);
    expect(String(r.j.error)).toMatch(/archive not found for sha256/);
  });

  it("V20 same canonical tree is idempotent (same tree_spec_id)", () => {
    const tree = { tree_spec_version: 1, root: "root", nodes: [group("root", ["a"]), leaf("a")] };
    const first = submitTree(tree);
    expect(first.rc).toBe(0);
    const second = submitTree(tree);
    expect(second.rc).toBe(0);
    expect(second.j.tree_spec_id).toBe(first.j.tree_spec_id);
    expect(second.j.tree_spec_sha256).toBe(first.j.tree_spec_sha256);
  });

  it("V16 malformed aggregates rejected: quorum2 / quorum(2 / quorum() / all_pass()", () => {
    for (const agg of ["quorum2", "quorum(2", "quorum()", "all_pass()", "count_fail(1)"]) {
      const r = submitTree({
        tree_spec_version: 1,
        root: "root",
        nodes: [group("root", ["a", "b"], agg), leaf("a"), leaf("b")],
      });
      expect(r.rc, agg).toBe(2);
      expect(String(r.j.error), agg).toMatch(/unknown aggregate/);
    }
  });
});


describe("A1 tree run (runtime first cut)", () => {
  beforeAll(() => {
    HOME = mkdtempSync(join(tmpdir(), "ygl-tree-run-"));
    WORK = mkdtempSync(join(tmpdir(), "ygl-tree-run-files-"));
  });
  afterAll(() => {
    rmSync(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    rmSync(WORK, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  // 契约 v1.2 Q10-B 五值矩阵（V15 5×5 表驱动；全序 NEUTRALIZED > STALE > FAIL > INFRA_BLOCKED > PASS）
  const matrix: Array<[string, string[], string]> = [
    // all_pass
    ["all_pass", ["PASS", "PASS"], "PASS"],
    ["all_pass", ["PASS", "FAIL"], "FAIL"],
    ["all_pass", ["PASS", "ERROR"], "INFRA_BLOCKED"], // Q10-B：any ERROR → 至多 INFRA_BLOCKED
    ["all_pass", ["ERROR", "ERROR"], "INFRA_BLOCKED"],
    // count_fail
    ["count_fail", ["PASS", "FAIL"], "FAIL"],
    ["count_fail", ["PASS", "ERROR"], "INFRA_BLOCKED"],
    // quorum：分母只计 PASS+FAIL；cap 只封顶 PASS（fdc 补正：不降级 FAIL）
    ["quorum(2)", ["PASS", "FAIL", "PASS"], "PASS"],
    ["quorum(2)", ["PASS", "FAIL", "FAIL"], "FAIL"],
    ["quorum(2)", ["PASS", "PASS", "ERROR"], "INFRA_BLOCKED"],   // 基础 PASS 被 cap
    ["quorum(2)", ["PASS", "FAIL", "ERROR"], "FAIL"],            // 基础 FAIL 不被 cap
    ["quorum(2)", ["FAIL", "FAIL", "ERROR"], "FAIL"],            // 基础 FAIL
    ["quorum(2)", ["PASS", "PASS", "FAIL", "ERROR"], "INFRA_BLOCKED"], // quorum 满足+ERROR cap
    // 遮蔽序（NEUTRALIZED > STALE > FAIL > INFRA_BLOCKED > PASS）
    ["all_pass", ["NEUTRALIZED", "FAIL"], "NEUTRALIZED"],
    ["all_pass", ["NEUTRALIZED", "STALE"], "NEUTRALIZED"],
    ["all_pass", ["STALE", "FAIL"], "STALE"],
    ["all_pass", ["STALE", "PASS"], "STALE"],
    ["all_pass", ["FAIL", "INFRA_BLOCKED"], "FAIL"],             // FAIL 不被 cap 降级
    ["all_pass", ["FAIL", "ERROR"], "FAIL"],                     // FAIL+ERROR=FAIL
  ];
  for (const [op, vs, want] of matrix) {
    it(`aggregate ${op} ${vs.join("+")} => ${want}`, () => {
      expect(aggregateTreeVerdict(op, vs)).toBe(want);
    });
  }

  it("V15: contract table matches aggregateTreeVerdict", () => {
    const doc = readFileSync(join(REPO, "docs/reviews/verify-tree-run-contract-v1.2.md"), "utf8");
    const rows = doc.split(/\r?\n/).filter(line => /^\| (all_pass|count_fail|quorum\(\d+\)) \|/.test(line));
    expect(rows).toHaveLength(9);
    for (const row of rows) {
      const [, op, children, result] = row.split("|").map(cell => cell.trim());
      expect(aggregateTreeVerdict(op, children.split("/")), row).toBe(result.split(/[（\s]/)[0]);
    }
  });

  it("runs a two-leaf tree: verdict, per-leaf runs, deterministic digest, events", () => {
    expect(run(["db", "init"]).rc).toBe(0);
    expect(run(["project", "new", "p"]).rc).toBe(0);
    // leaf specs: a passes, b fails (exists id=2 absent)
    for (const [sid, sql] of [
      ["spec_a", "select 1 from t where id=1"],
      ["spec_b", "select 1 from t where id=2"],
    ] as const) {
      mkdirSync(join(HOME, "verify", "specs", sid), { recursive: true });
      mkdirSync(join(HOME, "verify", "materials", "mat_" + sid), { recursive: true });
      writeFileSync(join(HOME, "verify", "materials", "mat_" + sid, "material.txt"), "fixture " + sid);
      writeFileSync(
        join(HOME, "verify", "materials", "mat_" + sid, "material.json"),
        JSON.stringify({ material_id: "mat_" + sid, title: sid, created: "2026-10-22T00:00:00.000Z", text_sha256: "", text_path: "material.txt", files: [] })
      );
      writeFileSync(
        join(HOME, "verify", "materials", "mat_" + sid, "material.txt"), "fixture " + sid
      );
      writeFileSync(
        join(HOME, "verify", "specs", sid, "prepare.json"),
        JSON.stringify({ material_id: "mat_" + sid })
      );
      writeFileSync(
        join(HOME, "verify", "specs", sid, "spec.json"),
        JSON.stringify({
          contract_version: "1.2", spec_id: sid, spec_version: 1, title: sid, domain: "general",
          created: "2026-10-22T00:00:00.000Z", runtime_min: "",
          verifier: { engine_version: "0.114.18", corpus_version: "1.2" },
          as_of: { kind: "snapshot", value: "2026-10-19T00:00:00.000Z" },
          attachments: [], sealed: { review: false },
          vu: [{ id: "V1", role: "assert", title: sid, severity: "S3", source_clause: "x",
            expected_from: { quote: "x", locator: "m:1" },
            checker: { type: "exists", sql, expect: true } }],
        })
      );
    }
    const snap = join(HOME, "snap.db");
    const db = new DatabaseSync(snap);
    db.exec("CREATE TABLE t(id INTEGER); INSERT INTO t VALUES(1);");
    db.close();
    const tree = {
      tree_spec_version: 1, root: "root",
      nodes: [group("root", ["a", "b"]), leaf("a", "spec_a"), leaf("b", "spec_b")],
    };
    const prep = submitTree(tree);
    expect(prep.rc).toBe(0);
    const tid = prep.j.tree_spec_id as string;
    const r1 = run(["verify", "tree", "run", tid, "--db", snap]);
    expect(r1.rc, r1.out + r1.err).toBe(0);
    expect(r1.j.verdict).toBe("FAIL");
    expect(r1.j.round_id).toMatch(/^r\w+$/);
    expect(r1.j.nodes.find((n: any) => n.node_id === "root").verdict).toBe("FAIL");
    expect(r1.j.nodes.filter((n: any) => n.kind === "leaf").every((n: any) => n.report_id)).toBe(true);
    expect(existsSync(r1.j.report_path)).toBe(true);
    const actualVersion = run(["--version"]).out.trim();
    for (const n of r1.j.nodes.filter((n: any) => n.kind === "leaf")) {
      const report = JSON.parse(readFileSync(join(HOME, "verify", "reports", n.report_id + ".json"), "utf8"));
      expect(report.verifier.engine_version).toBe(actualVersion);
    }
    const rootNode = r1.j.nodes.find((n: any) => n.node_id === "root");
    expect(rootNode.archive_sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
    const av = run(["verify", "archive", "verify", rootNode.archive_path]);
    expect(av.rc, av.out).toBe(0);

    const r2 = run(["verify", "tree", "run", tid, "--db", snap]);
    expect(r2.rc).toBe(0);
    expect(r2.j.verdict_digest).toBe(r1.j.verdict_digest); // audit/time excluded (V7)
    // events appended (V10)
    const ev = new DatabaseSync(join(HOME, "ygl-trees.db"));
    const n = (ev.prepare("SELECT COUNT(*) c FROM events WHERE kind='verify.tree.run'").get() as any).c;
    ev.close();
    expect(Number(n)).toBe(2);

    // V6: a byte appended AFTER archiving changes the zip hash (the in-zip
    // manifest alone cannot see a trailer) -> pinned subtree NEUTRALIZED.
    const leafA = r1.j.nodes.find((x: any) => x.node_id === "a");
    const pinnedTree = submitTree({
      tree_spec_version: 1, root: "root",
      nodes: [group("root", ["a"]), leaf("a", "spec_a")],
      pinned: { a: leafA.archive_sha256 },
    });
    expect(pinnedTree.rc, JSON.stringify(pinnedTree.j) + pinnedTree.out + pinnedTree.err).toBe(0);
    appendFileSync(leafA.archive_path, Buffer.from("X"));
    const rv = run(["verify", "tree", "run", pinnedTree.j.tree_spec_id, "--db", snap]);
    expect(rv.rc, rv.out + rv.err).toBe(0);
    expect(rv.j.verdict).toBe("NEUTRALIZED");
    expect(rv.j.nodes.find((x: any) => x.node_id === "root").verdict).toBe("NEUTRALIZED");
  });

  // 缺陷①（总工席 direct-085b7275）：多值 --db 互相覆盖的判据钉——分叶绑库后
  // 各叶按自己的快照判定；修复前 parser 后值覆盖前值，双叶共用一库必然错判。
  it("multi --db per-leaf binding: each leaf judged on its own snapshot", () => {
    expect(run(["project", "new", "pdb"]).rc).toBe(0);
    const snapA = join(HOME, "multi-a.db");
    const snapB = join(HOME, "multi-b.db");
    for (const [f, ids] of [[snapA, [1]], [snapB, [2]]] as const) {
      const db = new DatabaseSync(f);
      db.exec("CREATE TABLE t(id INTEGER);");
      for (const id of ids) db.exec("INSERT INTO t VALUES(" + id + ");");
      db.close();
    }
    // spec_pa: 存在 id=1 → 仅 A 上 PASS；spec_pb: 存在 id=2 → 仅 B 上 PASS
    for (const [sid, sql] of [["spec_pa", "select 1 from t where id=1"], ["spec_pb", "select 1 from t where id=2"]] as const) {
      mkdirSync(join(HOME, "verify", "specs", sid), { recursive: true });
      mkdirSync(join(HOME, "verify", "materials", "mat_" + sid), { recursive: true });
      writeFileSync(join(HOME, "verify", "materials", "mat_" + sid, "material.txt"), "fixture " + sid);
      writeFileSync(join(HOME, "verify", "materials", "mat_" + sid, "material.json"), JSON.stringify({ material_id: "mat_" + sid, title: sid, created: "2026-10-27T00:00:00.000Z", text_sha256: "", text_path: "material.txt", files: [] }));
      writeFileSync(join(HOME, "verify", "specs", sid, "prepare.json"), JSON.stringify({ material_id: "mat_" + sid }));
      writeFileSync(join(HOME, "verify", "specs", sid, "spec.json"), JSON.stringify({
        contract_version: "1.2", spec_id: sid, spec_version: 1, title: sid, domain: "general",
        created: "2026-10-27T00:00:00.000Z", runtime_min: "",
        verifier: { engine_version: "0.114.18", corpus_version: "1.2" },
        as_of: { kind: "snapshot", value: "2026-10-26T00:00:00.000Z" },
        attachments: [], sealed: { review: false },
        vu: [{ id: "V1", role: "assert", title: sid, severity: "S3", source_clause: "x",
          expected_from: { quote: "x", locator: "m:1" },
          checker: { type: "exists", sql, expect: true } }],
      }));
    }
    const prep = submitTree({
      tree_spec_version: 1, root: "root",
      nodes: [group("root", ["pa", "pb"]), leaf("pa", "spec_pa"), leaf("pb", "spec_pb")],
    });
    expect(prep.rc, JSON.stringify(prep.j) + prep.err).toBe(0);
    const r = run(["verify", "tree", "run", prep.j.tree_spec_id, "--db", "pa=" + snapA, "--db", "pb=" + snapB]);
    expect(r.rc, r.out + r.err).toBe(0);
    const byId = Object.fromEntries(r.j.nodes.map((x: any) => [x.node_id, x.verdict]));
    expect(byId.pa).toBe("PASS"); // 只在 A 上成立
    expect(byId.pb).toBe("PASS"); // 只在 B 上成立——覆盖 bug 下双叶共用 B，pa 必 FAIL
  });

  // 缺陷③④（direct-085b7275）：入口词表容差——kind:"agg" 与 op:"all_pass" 归一化为 canonical，冻结面不变。
  it("vocab drift tolerance: kind agg + op alias accepted, frozen canonical", () => {
    const prep = submitTree({
      tree_spec_version: 1, root: "root",
      nodes: [
        { id: "root", kind: "agg", op: "all_pass", children: ["a", "b"] },
        leaf("a", "spec_a"), leaf("b", "spec_b"),
      ],
    });
    expect(prep.rc, JSON.stringify(prep.j) + prep.err).toBe(0);
    // 冻结 spec 只存 canonical 词表
    const frozen = JSON.parse(readFileSync(join(HOME, "verify", "trees", prep.j.tree_spec_id + ".json"), "utf8"));
    const rootNode = frozen.nodes.find((x: any) => x.id === "root");
    expect(rootNode.kind).toBe("group");
    expect(rootNode.aggregate).toBe("all_pass");
    expect(JSON.stringify(frozen)).not.toContain('"agg"');
    // 监督席 direct-6a421e26 建议 a：aggregate 与 op 双给 → 冲突报错，不静默择一。
    const conflict = submitTree({
      tree_spec_version: 1, root: "root",
      nodes: [
        { id: "root", kind: "agg", aggregate: "all_pass", op: "count_fail", children: ["a"] },
        leaf("a", "spec_a"),
      ],
    });
    expect(conflict.rc).toBe(2);
    expect(conflict.raw + conflict.out).toMatch(/both aggregate and op given/);
  });
});

// #518 第 0 步「树运行预检」：缺 spec / 缺绑定是冻结/用法面（契约 v1.2 §4 rc2），
// 必须在任何叶执行前查完；此前缺绑定的叶要到轮到它才抛错（rc1），前面的叶
// 已执行、写报告并归档——半截写入。
//
// 自带夹具的独立组：HOME 在 beforeAll 里赋值，所有路径都在用例体内求值——
// describe 回调体先于 beforeAll 运行，在那里 join(HOME, …) 会解析到 "" 并把
// 文件写进仓库根目录。单独 `-t` 过滤运行本组也自洽，变异验证才有意义。
describe.skipIf(!HAS_BIN)("verify tree run precheck (#518 S2)", () => {
  /** A leaf spec that runs: exists id=1 → PASS, exists id=2 → FAIL. */
  const writeRunnableSpec = (sid: string, sql: string, created: string, asOf: string) => {
    mkdirSync(join(HOME, "verify", "materials", "mat_" + sid), { recursive: true });
    writeFileSync(join(HOME, "verify", "materials", "mat_" + sid, "material.txt"), "fixture " + sid);
    writeFileSync(
      join(HOME, "verify", "materials", "mat_" + sid, "material.json"),
      JSON.stringify({ material_id: "mat_" + sid, title: sid, created, text_sha256: "", text_path: "material.txt", files: [] })
    );
    mkdirSync(join(HOME, "verify", "specs", sid), { recursive: true });
    writeFileSync(join(HOME, "verify", "specs", sid, "prepare.json"), JSON.stringify({ material_id: "mat_" + sid }));
    writeFileSync(
      join(HOME, "verify", "specs", sid, "spec.json"),
      JSON.stringify({
        contract_version: "1.2", spec_id: sid, spec_version: 1, title: sid, domain: "general",
        created, runtime_min: "", verifier: { engine_version: "0.114.18", corpus_version: "1.2" },
        as_of: { kind: "snapshot", value: asOf }, attachments: [], sealed: { review: false },
        vu: [{ id: "V1", role: "assert", title: sid, severity: "S3", source_clause: "x",
          expected_from: { quote: "x", locator: "m:1" },
          checker: { type: "exists", sql, expect: true } }],
      })
    );
  };
  /** A leaf spec that only needs to exist (so prepare accepts the reference). */
  const writeStubSpec = (sid: string) => {
    mkdirSync(join(HOME, "verify", "specs", sid), { recursive: true });
    writeFileSync(join(HOME, "verify", "specs", sid, "spec.json"), JSON.stringify({ spec_id: sid, verifier: { spec_version: 1 } }));
  };

  beforeAll(() => {
    HOME = mkdtempSync(join(tmpdir(), "ygl-tree-precheck-"));
    WORK = mkdtempSync(join(tmpdir(), "ygl-tree-precheck-files-"));
    expect(run(["db", "init"]).rc).toBe(0);
    expect(run(["project", "new", "p"]).rc).toBe(0);
    writeRunnableSpec("spec_a", "select 1 from t where id=1", "2026-10-22T00:00:00.000Z", "2026-10-19T00:00:00.000Z");
    writeRunnableSpec("spec_b", "select 1 from t where id=2", "2026-10-22T00:00:00.000Z", "2026-10-19T00:00:00.000Z");
    writeStubSpec("spec_gone");
    const db = new DatabaseSync(join(HOME, "precheck.db"));
    db.exec("CREATE TABLE t(id INTEGER); INSERT INTO t VALUES(1);");
    db.close();
  });
  afterAll(() => {
    rmSync(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    rmSync(WORK, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  /** Everything a tree run may leave behind, counted. */
  const footprint = () => {
    const count = (dir: string) => (existsSync(dir) ? readdirSync(dir).length : 0);
    const ev = new DatabaseSync(join(HOME, "ygl-trees.db"));
    let treeEvents: number;
    try {
      treeEvents = Number((ev.prepare("SELECT COUNT(*) c FROM events WHERE kind='verify.tree.run'").get() as any).c);
    } finally { ev.close(); }
    return {
      reports: count(join(HOME, "verify", "reports")),
      archives: count(join(HOME, "verify", "archives")),
      specs: count(join(HOME, "verify", "specs")),
      snapshots: count(join(HOME, "verify", "snapshots")),
      treeReports: count(join(HOME, "verify", "tree-reports")),
      treeEvents,
    };
  };
  const snap = () => join(HOME, "precheck.db");
  const twoLeaf = { tree_spec_version: 1, root: "root", nodes: [group("root", ["a", "b"]), leaf("a", "spec_a"), leaf("b", "spec_b")] };

  it("positive: a fully bound tree still runs and writes its report", () => {
    const prep = submitTree(twoLeaf);
    expect(prep.rc, JSON.stringify(prep.j) + prep.err).toBe(0);
    const r = run(["verify", "tree", "run", prep.j.tree_spec_id, "--db", snap()]);
    expect(r.rc, r.out + r.err).toBe(0);
    // spec_b (id=2 absent) fails on this snapshot: both leaves really ran.
    expect(r.j.verdict).toBe("FAIL");
    expect(r.j.nodes.filter((n: any) => n.kind === "leaf").map((n: any) => n.node_id).sort()).toEqual(["a", "b"]);
    expect(r.j.nodes.filter((n: any) => n.kind === "leaf").every((n: any) => n.report_id)).toBe(true);
    expect(existsSync(r.j.report_path)).toBe(true);
  });

  it("negative: no binding at all → rc2 before any leaf ran, nothing written", () => {
    const prep = submitTree(twoLeaf);
    const afterPrepare = footprint(); // prepare writes its own material/tree files; the run must add nothing
    expect(prep.rc, JSON.stringify(prep.j) + prep.err).toBe(0);
    const r = run(["verify", "tree", "run", prep.j.tree_spec_id]);
    expect(r.rc, r.out + r.err).toBe(2);
    expect(String(r.j.error)).toMatch(/precheck failed, nothing was run or written/);
    expect(String(r.j.error)).toMatch(/no --db binding for leaf a, b/);
    expect(footprint()).toEqual(afterPrepare);
  });

  it("negative: one leaf unbound → rc2, the bound sibling did not run (no half-written run)", () => {
    const prep = submitTree(twoLeaf);
    expect(prep.rc, JSON.stringify(prep.j) + prep.err).toBe(0);
    const before = footprint();
    const r = run(["verify", "tree", "run", prep.j.tree_spec_id, "--db", "a=" + snap()]);
    expect(r.rc, r.out + r.err).toBe(2);
    expect(String(r.j.error)).toMatch(/no --db binding for leaf b/);
    expect(String(r.j.error)).not.toMatch(/no --db binding for leaf a\b/);
    expect(footprint()).toEqual(before);
    // Rollback is structural: nothing to undo because nothing started. Binding the
    // remaining leaf afterwards runs both, proving nothing was consumed or reserved.
    const ok = run(["verify", "tree", "run", prep.j.tree_spec_id, "--db", snap()]);
    expect(ok.rc, ok.out + ok.err).toBe(0);
    expect(ok.j.nodes.filter((n: any) => n.kind === "leaf").map((n: any) => n.node_id).sort()).toEqual(["a", "b"]);
  });

  it("negative: leaf spec removed after prepare → rc2, nothing written", () => {
    const prep = submitTree({ ...twoLeaf, nodes: [group("root", ["a", "gone"]), leaf("a", "spec_a"), leaf("gone", "spec_gone")] });
    expect(prep.rc, JSON.stringify(prep.j) + prep.err).toBe(0); // spec_gone exists at prepare time
    rmSync(join(HOME, "verify", "specs", "spec_gone"), { recursive: true, force: true });
    const before = footprint(); // taken after the removal, so it measures what the run writes
    const r = run(["verify", "tree", "run", prep.j.tree_spec_id, "--db", snap()]);
    expect(r.rc, r.out + r.err).toBe(2);
    expect(String(r.j.error)).toMatch(/spec not found for leaf gone \(spec_gone\)/);
    expect(String(r.j.error)).not.toMatch(/no --db binding/);
    expect(footprint()).toEqual(before);
  });

  it.each(["missing", "directory"] as const)("negative: second leaf bound to a %s path → rc2, nothing written", (kind) => {
    const prep = submitTree(twoLeaf);
    expect(prep.rc, JSON.stringify(prep.j) + prep.err).toBe(0);
    const invalid = kind === "missing" ? join(WORK, "no-such.sqlite") : WORK;
    expect(existsSync(invalid)).toBe(kind === "directory");
    const before = footprint();
    const r = run(["verify", "tree", "run", prep.j.tree_spec_id, "--db", "a=" + snap(), "--db", "b=" + invalid]);
    expect(r.rc, r.out + r.err).toBe(2);
    expect(String(r.j.error)).toContain("db binding must point to an existing file for leaf b");
    expect(String(r.j.error)).toContain(invalid);
    expect(footprint()).toEqual(before);
  });

  it("negative: reports both missing spec files", () => {
    const ids = ["spec_missing_a", "spec_missing_b"];
    for (const sid of ids) writeStubSpec(sid);
    const prep = submitTree({ ...twoLeaf, nodes: [group("root", ["a", "b"]), leaf("a", ids[0]), leaf("b", ids[1])] });
    expect(prep.rc, JSON.stringify(prep.j) + prep.err).toBe(0);
    for (const sid of ids) rmSync(join(HOME, "verify", "specs", sid, "spec.json"));
    const before = footprint();
    const r = run(["verify", "tree", "run", prep.j.tree_spec_id, "--db", snap()]);
    expect(r.rc, r.out + r.err).toBe(2);
    expect(String(r.j.error)).toContain("a (spec_missing_a)");
    expect(String(r.j.error)).toContain("b (spec_missing_b)");
    expect(footprint()).toEqual(before);
  });

  it("negative: one message names every missing leaf", () => {
    const sid = "spec_gone2";
    writeStubSpec(sid);
    const prep = submitTree({
      ...twoLeaf,
      nodes: [group("root", ["a", "b", "gone"]), leaf("a", "spec_a"), leaf("b", "spec_b"), leaf("gone", sid)],
    });
    expect(prep.rc, JSON.stringify(prep.j) + prep.err).toBe(0);
    rmSync(join(HOME, "verify", "specs", sid), { recursive: true, force: true });
    const r = run(["verify", "tree", "run", prep.j.tree_spec_id, "--db", "a=" + snap()]);
    expect(r.rc, r.out + r.err).toBe(2);
    expect(String(r.j.error)).toMatch(new RegExp("spec not found for leaf gone \\(" + sid + "\\)"));
    expect(String(r.j.error)).toMatch(/no --db binding for leaf b/);
    expect(String(r.j.error)).not.toMatch(/no --db binding for leaf a\b/);
  });

  it("a leaf's frozen db binding satisfies the precheck, and a pinned leaf needs none", () => {
    // db bound in the tree spec (contract v1.1 V21): no --db flag is needed for b.
    const prep = submitTree({
      ...twoLeaf,
      nodes: [group("root", ["a", "b"]), leaf("a", "spec_a"), { ...leaf("b", "spec_b"), db: snap() }],
    });
    expect(prep.rc, JSON.stringify(prep.j) + prep.err).toBe(0);
    const first = run(["verify", "tree", "run", prep.j.tree_spec_id, "--db", "a=" + snap()]);
    expect(first.rc, first.out + first.err).toBe(0);
    // pinned: leaf a reads its archive from the run above, so only b needs a db
    // and a needs neither a spec file nor a binding.
    const leafA = first.j.nodes.find((x: any) => x.node_id === "a");
    // Q12-B: a pinned archive must predate the next round's start. Stamps have
    // millisecond resolution; audit.generated_at is written after every archive
    // of this round, so waiting past it makes the ordering deterministic instead
    // of relying on process start-up being slow enough.
    const generatedMs = Date.parse(first.j.audit.generated_at);
    if (Number.isFinite(generatedMs)) {
      const wait = generatedMs + 2 - Date.now();
      if (wait > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
    }
    const pinnedTree = { ...twoLeaf, pinned: { a: leafA.archive_sha256 } };
    const pinnedPrep = submitTree(pinnedTree);
    expect(pinnedPrep.rc, JSON.stringify(pinnedPrep.j) + pinnedPrep.err).toBe(0);
    // No spec file for a: it is pinned, so the precheck must not demand it.
    rmSync(join(HOME, "verify", "specs", "spec_a"), { recursive: true, force: true });
    const pinnedRun = run(["verify", "tree", "run", pinnedPrep.j.tree_spec_id, "--db", "b=" + snap()]);
    expect(pinnedRun.rc, pinnedRun.out + pinnedRun.err).toBe(0);
    expect(pinnedRun.j.nodes.find((x: any) => x.node_id === "a").pinned).toBe(true);
    expect(pinnedRun.j.nodes.find((x: any) => x.node_id === "b").verdict).toBe("FAIL");
    // Restore the runnable spec so the home is whole for any later inspection.
    writeRunnableSpec("spec_a", "select 1 from t where id=1", "2026-10-22T00:00:00.000Z", "2026-10-19T00:00:00.000Z");
  });
});
