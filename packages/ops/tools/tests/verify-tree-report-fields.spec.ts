/**
 * #518 S10 · Tree Contract v1.2 §2.3 / §5 报告字段的测试骨架（S3 验收余项）。
 *
 * 对应 #550 账面的两行 planned：`REPORT-TARGET`（tree 报告顶层带 target）与
 * `REPORT-ADVISORY`（tree 报告带 advisory.round_gap，不进 digest）。
 *
 * 本文件分两层：
 *
 * 1. **守护（现在就跑、必须绿）**：契约已经定死、实现已经满足的部分——
 *    声明 target 而叶子 data_source 失配时判 STALE、沿父链阻 PASS；匹配的完整 target 不误判 STALE。
 *    「字段是否进 verdict_digest」在 CLI 黑盒下无法单独判定（见下方守护块的说明），本文件不冒充覆盖。
 *    后续实现片补报告字段时，这些既有语义不得被改坏。
 *
 * 2. **骨架（`it.todo`，明示待办）**：master `f6fa77c4` 实测报告顶层既无 `target`
 *    也无 `advisory`（见 #518 S10 认领回帖）。两处待办的性质不同，不要混为一谈：
 *
 *    - `target`：空值口径契约已写明（未声明即 `null`，与 digest 投影一致），
 *      **不需要裁定**；实现片落地时把对应 `it.todo` 改成真断言即可。
 *    - `advisory.round_gap`：契约只写「定名、不进 digest/verdict」，**没有写 gap 的判据**；
 *      而 `round_id` 是一次性时间戳（`"r" + Date.now()`），报告里没有可比较的前序 round。
 *      **判据待属主裁定**（建议入 #94）。裁定前不得编造阈值或度量。
 *
 * `it.todo` 不计为通过，也不染红默认门禁（仓库纪律：提交前 pnpm test 全绿）。
 * 实现片不得用删掉 todo 的方式「转绿」；应逐条换成会跑的断言。
 *
 * 驱动发布产物 `dist/bundle/bin.cjs`（无产物时整文件 skip，与 verify-tree.spec.ts 同口径）。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { neutralCwd } from "../../../../tests/support/verification-fixtures";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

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
function prepareTree(target?: Target) {
  const file = join(HOME, `tree-${++n}.json`);
  writeFileSync(file, JSON.stringify({
    tree_spec_version: 1, root: "root",
    nodes: [
      { id: "root", kind: "group", aggregate: "all_pass", children: ["a"] },
      { id: "a", kind: "leaf", spec_id: "spec_pass" },
    ],
    ...(target ? { target } : {}),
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
    snapSha = leaf.j.nodes.find((x: any) => x.node_id === "a").data_source.sha256;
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

  // ── 2. 骨架：待实现 / 待裁定 ─────────────────────────────────────────
  describe("skeleton: REPORT-TARGET (no ruling needed)", () => {
    it.todo("the report carries `target` at the top level when the tree declares one (equal to the frozen target)");
    it.todo("the report carries `target: null` when the tree declares none (the digest projection's value)");
    it.todo("the report's `target` equals the target inside the verdict_digest projection, byte for byte");
  });

  describe("skeleton: REPORT-ADVISORY (criterion pending an owner ruling)", () => {
    it.todo("the report carries `advisory.round_gap` (contract v1.2 §5) — criterion pending; see #518 S10 claim");
    it.todo("`advisory.round_gap` never changes `verdict_digest` or `verdict` (v1.2 §2.3: advisory is outside the digest)");
  });
});