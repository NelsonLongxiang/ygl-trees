#!/usr/bin/env node
/**
 * Ratchet 门禁 —— 只降不升的度量闸。
 *
 * 背景：测量一旦存在，就只能往好的方向走。任何一次「这次先慢一点/大一点」的放行，
 * 都会变成下一次比较的基准。所以这里把四条可机械测量的指标钉在 ratchet-baseline.json：
 *
 *   bundle_bytes    发布目录 dist/bundle/ 全部文件字节数（确定值，容差 2%）
 *   web_dist_bytes  dist/apps/web/dist 的字节数合计（确定值，容差 2%）
 *   cold_start_ms   `--version` 冷启动最小值（预热 2 次不计 + 7 次取最小；超容差延迟复测一次；容差 30%，按平台分基线 by_platform[platform]，无平台项时回退顶层 value）
 *   tree_run_ms     固定 4 层 × 64 叶树的 verify tree run 耗时最小值（Q4，#518 S15；隔离工作区建一次冻一次，预热 2 次 + 7 次取最小；超容差延迟复测一次；容差 30%，按平台分基线；不设裸 180s）
 *
 * 变好：提示收紧，基线不动；显式 `--write --reason "<裁定>: <归因>"` 落盘（G6 归因；冷启动仅更新当前宿主平台项，不覆盖其他平台；`--platform <异平台>` 仅用于只读比对，禁止与 `--write` 联用）。
 * 变坏：超容差即失败（rc=1），要么优化，要么显式 `--write --reason "<裁定>: <归因>"` 认账重设基线（G6 归因）。
 *
 * 不测墙钟总量（单测总时长）——并行负载下它测的是机器忙闲，不是产品快慢；
 * 与墙钟不相关的测量点一律先修测量方式再上闸（评测文章的反面教训）。
 *
 * 用法：node scripts/ratchet.mjs [--write --reason "<ruling>: <why>" [--metric <key>]] [--platform <os>] [--record <file.json>] [--json]
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, parse, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const SCHEMA = "ygl-g6-ratchet/1";
const ROOT = fileURLToPath(new URL("..", import.meta.url)); // #267: decode %XX path escapes (8.3 short name, spaces, non-ASCII)
const BASELINE = join(ROOT, "ratchet-baseline.json");
const BUNDLE = join(ROOT, "dist/bundle");
const BIN = join(BUNDLE, "bin.cjs");
const WEB = join(ROOT, "dist/apps/web/dist");

const VALID_METRIC_KEYS = ["bundle_bytes", "web_dist_bytes", "cold_start_ms", "tree_run_ms"];
const VALID_METRIC_SET = new Set(VALID_METRIC_KEYS);
const platformFormat = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
// 统筹裁定(MM-DD)：月、日都要是真实日历值（99-99 不算裁定号）。
const reasonFormat = /^(?:#[1-9][0-9]*|(?:d|direct)-[0-9a-f]{8,64}|统筹裁定\((?:0?[1-9]|1[0-2])-(?:0?[1-9]|[12][0-9]|3[01])\))[ \t]*:[ \t]*\S/i;

const args = process.argv.slice(2);
let writeCount = 0;
let jsonCount = 0;
const platformValues = [];
const reasonValues = [];
const metricValues = [];
const recordValues = [];
let platformEqBad = false;
let reasonEqBad = false;
let metricEqBad = false;
let recordEqBad = false;
const unknownArgs = [];

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--write") {
    writeCount += 1;
  } else if (arg === "--json") {
    jsonCount += 1;
  } else if (arg === "--platform") {
    platformValues.push(args[++i] ?? "");
  } else if (arg === "--reason") {
    reasonValues.push(args[++i] ?? "");
  } else if (arg === "--metric") {
    metricValues.push(args[++i] ?? "");
  } else if (arg === "--record") {
    recordValues.push(args[++i] ?? "");
  } else if (arg.startsWith("--platform=")) {
    platformEqBad = true;
  } else if (arg.startsWith("--reason=")) {
    reasonEqBad = true;
  } else if (arg.startsWith("--metric=")) {
    metricEqBad = true;
  } else if (arg.startsWith("--record=")) {
    recordEqBad = true;
  } else {
    unknownArgs.push(arg);
  }
}

const write = writeCount > 0;
const asJson = jsonCount > 0;

// #385: allow explicit --platform <os> override for deterministic cross-platform testing;
// reject missing/duplicate/invalid values or prototype keys before touching bundle or baseline.
if (
  platformEqBad ||
  platformValues.length > 1 ||
  (platformValues.length === 1 && (!platformFormat.test(platformValues[0]) || RESERVED_KEYS.has(platformValues[0])))
) {
  console.error("ratchet: --platform requires one valid platform name (e.g. win32, linux, darwin)");
  process.exit(2);
}
const platform = platformValues.length === 1 ? platformValues[0] : process.platform;
if (write && platformValues.length === 1 && platform !== process.platform) {
  console.error(
    `ratchet: --platform ${platform} cannot be combined with --write on host platform ${process.platform} (--platform is read-only for cross-platform comparison)`
  );
  process.exit(2);
}

// #493: single-metric relock requires --write and one valid metric key.
if (
  metricEqBad ||
  metricValues.length > 1 ||
  (metricValues.length === 1 && (!write || !VALID_METRIC_SET.has(metricValues[0])))
) {
  console.error(`ratchet: --metric requires --write and one metric key (${VALID_METRIC_KEYS.join(", ")})`);
  process.exit(2);
}
const metricKey = metricValues.length === 1 ? metricValues[0] : undefined;

// G6（roadmap/#96 条目 5）：先校验裁定号和增量归因，再测量或写入。
// 校验格式，不查询裁定是否存在；_attribution 保留原始理由。
const reason = reasonValues.length === 1 ? reasonValues[0] : "";
if (write && (reasonEqBad || reasonValues.length !== 1 || !reasonFormat.test(reason.trim()))) {
  console.error('ratchet: --write requires one --reason "<ruling id>: <attribution>" (G6; e.g. "#83: bundle +6.2 KB; drift ~14.6 KB")');
  process.exit(2);
}
if (!write && (reasonEqBad || reasonValues.length > 0)) {
  console.error("ratchet: --reason requires --write");
  process.exit(2);
}

if (
  recordEqBad ||
  recordValues.length > 1 ||
  (recordValues.length === 1 && (!recordValues[0].trim() || recordValues[0].startsWith("-")))
) {
  console.error("ratchet: --record requires one output file path");
  process.exit(2);
}
function canonicalPath(p) {
  const real = typeof realpathSync.native === "function" ? realpathSync.native : realpathSync;
  const abs = resolve(p);
  const tailParts = [];
  let cur = abs;
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) return abs;
    tailParts.unshift(basename(cur));
    cur = parent;
  }
  try {
    return join(real(cur), ...tailParts);
  } catch {
    return abs;
  }
}

function isSameFilePath(a, b) {
  const ca = canonicalPath(a);
  const cb = canonicalPath(b);
  if (ca === cb || (process.platform === "win32" && ca.toLowerCase() === cb.toLowerCase())) return true;
  try {
    const sa = statSync(a);
    const sb = statSync(b);
    if (sa.dev && sb.dev && sa.ino && sb.ino && sa.dev === sb.dev && sa.ino === sb.ino) return true;
  } catch {}
  return false;
}

const recordPath = recordValues.length === 1 ? resolve(recordValues[0]) : null;
if (recordPath && existsSync(recordPath) && statSync(recordPath).isDirectory()) {
  console.error(`ratchet: --record path is a directory: ${recordPath}`);
  process.exit(2);
}
if (recordPath && isSameFilePath(recordPath, BASELINE)) {
  console.error(`ratchet: --record path must not collide with ratchet-baseline.json: ${recordPath}`);
  process.exit(2);
}

if (writeCount > 1) {
  console.error("ratchet: duplicate flag: --write");
  process.exit(2);
}
if (jsonCount > 1) {
  console.error("ratchet: duplicate flag: --json");
  process.exit(2);
}
if (unknownArgs.length > 0) {
  console.error(`ratchet: unrecognized argument: ${unknownArgs[0]}`);
  process.exit(2);
}

function writeAtomicJson(filePath, data) {
  const abs = resolve(filePath);
  mkdirSync(dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.${Date.now()}.tmp`;
  const body = JSON.stringify(data, null, 2) + "\n";
  try {
    writeFileSync(tmp, body, "utf8");
    renameSync(tmp, abs);
  } catch (err) {
    try { unlinkSync(tmp); } catch {}
    throw err;
  }
  return { path: abs, sha256: createHash("sha256").update(body, "utf8").digest("hex") };
}

function dirBytes(dir) {
  let total = 0;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    total += st.isDirectory() ? dirBytes(p) : st.size;
  }
  return total;
}


/**
 * Q4 (#518 S15): tree-run duration of a fixed 4-layer x 64-leaf tree, measured like cold start.
 * The tree and its frozen spec are built once in an isolated workspace; every sample only runs
 * `verify tree run`, which is deterministic on a frozen spec. Warm twice, take the minimum of
 * seven. A real regression lifts the minimum; load spikes lift only some samples.
 */
const TREE_RUN_UNAVAILABLE = -1;
function treeRunMs() {
  // The axis needs a real CLI. Isolated fixtures (G6 byte-count tests) replace bin.cjs with a stub;
  // probing first lets them skip this axis instead of failing on a tree they cannot run.
  // Everything runs with a cwd outside any repository: the CLI never discovers an enclosing
  // repository, so the meta gate is not part of the measurement and a pending re-registration
  // of a registered tool cannot break the sample.
  const home = mkdtempSync(join(tmpdir(), "ygl-ratchet-tree-"));
  // cwd must be outside any repository: with cwd inside one the CLI walks up to its .git and
  // runs the meta gate (failing on the fixture home, and folding gate cost into the sample).
  // Same rule as the tests' neutralCwd(): the filesystem root, refused if it carries any marker.
  const cwd = parse(resolve(home)).root;
  for (const marker of [".git", "AGENTS.md", "verify/meta.json", "verify/specs"]) {
    if (existsSync(join(cwd, marker))) throw new Error("tree-run measurement cwd is not neutral: " + cwd);
  }
  // `verify tree run` writes its working copy under TMPDIR||TEMP||"."; give it a writable
  // directory inside the fixture home so the neutral cwd stays read-only and nothing lands in
  // the enclosing checkout (vitest points TMPDIR there).
  const scratch = join(home, "scratch");
  mkdirSync(scratch, { recursive: true });
  const env = { ...process.env, YGL_HOME: home, YGL_DB_URL: "", YGL_NO_UPDATE_CHECK: "1", TMPDIR: scratch, TEMP: scratch, TMP: scratch };
  const run = (args, opts = {}) =>
    spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", env, cwd, timeout: 120_000, ...opts });
  try {
    const probe = run(["--version"], { timeout: 30_000 });
    if (probe.status !== 0 || !/^\d+\.\d+\.\d+/.test(probe.stdout.trim())) return TREE_RUN_UNAVAILABLE;
    const cli = (args) => {
      const r = run([...args, "--json"]);
      if (r.status !== 0) throw new Error("tree-run fixture failed (" + args.slice(0, 3).join(" ") + "): " + (r.stderr || r.stdout || r.status));
      return JSON.parse(r.stdout);
    };
    cli(["db", "init"]);
    cli(["project", "new", "ratchet"]);
    const specId = "spec_ratchet";
    mkdirSync(join(home, "verify", "specs", specId), { recursive: true });
    mkdirSync(join(home, "verify", "materials", "mat_" + specId), { recursive: true });
    writeFileSync(join(home, "verify", "materials", "mat_" + specId, "material.txt"), "ratchet fixture");
    writeFileSync(join(home, "verify", "materials", "mat_" + specId, "material.json"), JSON.stringify({ material_id: "mat_" + specId, title: specId, created: "2026-10-22T00:00:00.000Z", text_sha256: "", text_path: "material.txt", files: [] }));
    writeFileSync(join(home, "verify", "specs", specId, "prepare.json"), JSON.stringify({ material_id: "mat_" + specId }));
    writeFileSync(join(home, "verify", "specs", specId, "spec.json"), JSON.stringify({
      contract_version: "1.2", spec_id: specId, spec_version: 1, title: specId, domain: "general",
      created: "2026-10-22T00:00:00.000Z", runtime_min: "",
      verifier: { engine_version: "0.114.18", corpus_version: "1.2" },
      as_of: { kind: "snapshot", value: "2026-10-19T00:00:00.000Z" }, attachments: [], sealed: { review: false },
      vu: [{ id: "V1", role: "assert", title: specId, severity: "S3", source_clause: "x",
        expected_from: { quote: "x", locator: "m:1" },
        checker: { type: "exists", sql: "select 1 from t where id=1", expect: true } }],
    }));
    const snap = join(home, "snap.db");
    const db = new DatabaseSync(snap);
    db.exec("CREATE TABLE t(id INTEGER); INSERT INTO t VALUES(1);");
    db.close();
    // 4 layers x 64 leaves: layer 3 holds 64 leaves, grouped by 8 into layer 2 (8 groups),
    // grouped by 4 into layer 1 (2 groups), under one root.
    const leaves = Array.from({ length: 64 }, (_, i) => ({ id: "l" + i, kind: "leaf", spec_id: specId }));
    const layer2 = Array.from({ length: 8 }, (_, i) => ({ id: "g2_" + i, kind: "group", aggregate: "all_pass", children: leaves.slice(i * 8, i * 8 + 8).map((n) => n.id) }));
    const layer1 = Array.from({ length: 2 }, (_, i) => ({ id: "g1_" + i, kind: "group", aggregate: "all_pass", children: layer2.slice(i * 4, i * 4 + 4).map((n) => n.id) }));
    const tree = { tree_spec_version: 1, root: "root", nodes: [{ id: "root", kind: "group", aggregate: "all_pass", children: layer1.map((n) => n.id) }, ...layer1, ...layer2, ...leaves] };
    writeFileSync(join(home, "tree.json"), JSON.stringify(tree));
    const submitted = cli(["verify", "submit", "--title", "ratchet tree", "--text", join(home, "tree.json")]);
    const treeId = cli(["verify", "tree", "prepare", submitted.material_id]).tree_spec_id;
    const sample = () => {
      const t0 = process.hrtime.bigint();
      const r = run(["verify", "tree", "run", treeId, "--db", snap, "--json"]);
      const dt = Number(process.hrtime.bigint() - t0) / 1e6;
      if (r.status !== 0) throw new Error("tree run probe failed: " + (r.stderr || r.status));
      return dt;
    };
    for (let i = 0; i < 2; i++) sample();
    const samples = [];
    for (let i = 0; i < 7; i++) samples.push(sample());
    return Math.round(Math.min(...samples));
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
function coldStartMs() {
  // 预热两次不计入：干净检出（新 worktree / 新机器）首次触碰 bundle 与 node_modules
  // 会被杀毒扫描与磁盘冷缓存放大成一次性成本，那不是产品变慢。否则同一 commit
  // 在主树 held、在干净检出 regressed，闸门测的是「路径新不新」而不是「启动快不快」。
  //
  // 取最小值而非中位数：启动耗时存在可达下界，负载尖峰只会抬高个别样本（实测同一
  // commit 在 464–634ms 间摆动，中位数会被三五个尖峰顶穿 30% 容差）。真正的产品
  // 回归会把最小值一起抬上去——最小值是「最理想条件下仍然要花多久」，噪声方向是
  // 单侧的，所以这里用它。预热两次是为了让 JIT 与页缓存之外的首次系统调用也落位。
  for (let i = 0; i < 2; i++) {
    const warm = spawnSync(process.execPath, [BIN, "--version"], { encoding: "utf8" });
    if (warm.status !== 0) throw new Error(`cold start warmup failed: ${warm.stderr || warm.status}`);
  }
  const samples = [];
  for (let i = 0; i < 7; i++) {
    const t0 = process.hrtime.bigint();
    const r = spawnSync(process.execPath, [BIN, "--version"], { encoding: "utf8" });
    const dt = Number(process.hrtime.bigint() - t0) / 1e6;
    if (r.status !== 0) throw new Error(`cold start probe failed: ${r.stderr || r.status}`);
    samples.push(dt);
  }
  return Math.round(Math.min(...samples));
}

const METRICS = [
  { key: "bundle_bytes", label: "bundle payload (dist/bundle)", measure: () => dirBytes(BUNDLE), toleranceRel: 0.02, method: "sum-file-sizes-recursive", perPlatform: false },
  { key: "web_dist_bytes", label: "web dist (dist/apps/web/dist)", measure: () => dirBytes(WEB), toleranceRel: 0.02, method: "sum-file-sizes-recursive", perPlatform: false },
  {
    key: "cold_start_ms",
    label: "cold start (--version, min of 7)",
    measure: coldStartMs,
    toleranceRel: 0.3,
    retryOnRegression: true,
    method: "warm2-min7-retry-once",
    perPlatform: true,
  },
  {
    key: "tree_run_ms",
    label: "tree run (4 layers x 64 leaves, min of 7)",
    measure: treeRunMs,
    toleranceRel: 0.3,
    retryOnRegression: true,
    method: "fixed-tree-warm2-min7-retry-once",
    perPlatform: true,
  },
];

function resolveBaseline(entry, m, plat) {
  if (m.perPlatform) {
    const byPlatform = entry?.by_platform;
    if (byPlatform && typeof byPlatform === "object" && Object.hasOwn(byPlatform, plat)) {
      const platVal = byPlatform[plat]?.value;
      if (typeof platVal === "number" && Number.isFinite(platVal)) {
        return { base: platVal, baseSource: plat };
      }
    }
    if (typeof entry?.value === "number" && Number.isFinite(entry.value)) {
      return { base: entry.value, baseSource: "default" };
    }
    return { base: undefined, baseSource: null };
  }
  const val = entry?.value;
  return { base: typeof val === "number" && Number.isFinite(val) ? val : undefined, baseSource: null };
}

function writeMetricEntry(prevEntry, m, value, plat, now) {
  if (!m.perPlatform) {
    return { ...prevEntry, value, tolerance_rel: m.toleranceRel, measured_at: now, method: m.method };
  }
  const prevByPlatform =
    prevEntry?.by_platform && typeof prevEntry.by_platform === "object" ? { ...prevEntry.by_platform } : {};
  prevByPlatform[plat] = { value, measured_at: now, method: m.method };
  const fallbackValue = typeof prevEntry?.value === "number" && Number.isFinite(prevEntry.value) ? prevEntry.value : value;
  return {
    ...prevEntry,
    value: fallbackValue,
    tolerance_rel: m.toleranceRel,
    measured_at: prevEntry?.measured_at ?? now,
    method: m.method,
    by_platform: prevByPlatform,
  };
}

const selectedMetric = metricKey ? METRICS.find((m) => m.key === metricKey) : undefined;

if (selectedMetric?.key !== "web_dist_bytes" && !existsSync(BIN)) {
  console.error("ratchet: 缺少 dist/bundle/bin.cjs —— 先 pnpm build");
  process.exit(1);
}

const previous = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, "utf8")) : null;
if (selectedMetric && !previous?.metrics) {
  console.error("ratchet: --metric requires an existing baseline; use --write to seed all metrics");
  process.exit(1);
}
const metrics = previous?.metrics ? { ...previous.metrics } : {};
const report = [];
let failed = false;

for (const m of selectedMetric ? [selectedMetric] : METRICS) {
  const { base, baseSource } = resolveBaseline(metrics[m.key], m, platform);
  const tolerance = base === undefined ? 0 : Math.max(0, Math.round(base * m.toleranceRel));
  const platMeta = m.perPlatform ? { platform, base_source: baseSource } : {};
  const rowMeta = { method: m.method, tolerance_rel: m.toleranceRel, ...platMeta };
  let value = m.measure();
  let retried = false;
  if (value === TREE_RUN_UNAVAILABLE) {
    // No real CLI here (isolated byte-count fixtures stub bin.cjs). With no baseline the axis seeds
    // with a null value and says why it was not timed; with a baseline an unmeasurable axis must
    // fail, otherwise a changed version string would quietly switch the gate off.
    if (base !== undefined) {
      failed = true;
      report.push({ metric: m.key, label: m.label, value: null, base, tolerance, status: "unavailable", reason: "cli-unavailable", ...rowMeta });
    } else {
      report.push({ metric: m.key, label: m.label, value: null, base: null, status: "seeded", reason: "cli-unavailable", ...rowMeta });
    }
    continue;
  }

  // 时间型指标允许一次复测：在测完 494 例单测、demo、契约审计之后，机器可能还处在
  // 回收负载里，7 个连续样本一起被拖慢。真实回归两次都慢，噪声只会命中一次。
  if (!write && base !== undefined && value > base + tolerance && m.retryOnRegression) {
    retried = true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
    value = Math.min(value, m.measure());
  }

  const now = new Date().toISOString();
  if (base === undefined) {
    metrics[m.key] = writeMetricEntry(metrics[m.key], m, value, platform, now);
    report.push({ metric: m.key, label: m.label, value, base: null, status: "seeded", ...rowMeta });
    continue;
  }

  if (write) {
    // 作者席显式认账 / 度量方法变更后的重烘：adopt 本次测量值并盖上 method 戳。
    // 重烘必须连 held 项一起写——否则同一份基线里新旧尺子的读数混住（r27 P3④：
    // 旧冷启动基线烘于 median-of-5，改成 min-of-7 后余量只剩十几毫秒）。
    // 按平台度量的指标只更新当前平台（by_platform[platform]），不覆盖其他平台基线。
    const status = value > base + tolerance ? "accepted" : value < base ? "tightened" : "rebaked";
    metrics[m.key] = writeMetricEntry(metrics[m.key], m, value, platform, now);
    report.push({ metric: m.key, label: m.label, value, base, tolerance, status, ...rowMeta, retried });
    continue;
  }

  if (value > base + tolerance) {
    failed = true;
    report.push({ metric: m.key, label: m.label, value, base, tolerance, status: "regressed", retried, ...rowMeta });
    continue;
  }

  if (value < base) {
    metrics[m.key] = writeMetricEntry(metrics[m.key], m, value, platform, now);
    report.push({ metric: m.key, label: m.label, value, base, tolerance, status: "tightened", retried, ...rowMeta });
    continue;
  }

  report.push({ metric: m.key, label: m.label, value, base, tolerance, status: "held", retried, ...rowMeta });
}

const next = selectedMetric ? { ...previous, _attribution: reason, metrics } : {
  version: 1,
  node: process.version,
  platform,
  measured_at: new Date().toISOString(),
  ...(write ? { _attribution: reason } : {}),
  ...(previous?._note ? { _note: previous._note } : {}), // G6 复核：--write 不丢已有 _note
  metrics,
};

// Persist the baseline only when asked. Tightening used to be written back
// implicitly, which made a *measurement* mutate a tracked file: `pnpm test`
// (and any publish hook that runs it) left the tree dirty mid-release, and
// `pnpm publish` then refused with ERR_PNPM_GIT_UNCLEAN. A gate that changes
// what it measures is not a gate — `--write` is the operator's signature.
if (write) {
  writeAtomicJson(BASELINE, next);
}

const baselineSha256 = existsSync(BASELINE)
  ? createHash("sha256").update(readFileSync(BASELINE)).digest("hex")
  : null;

let recordedPath = null;
if (recordPath) {
  const receipt = {
    schema: SCHEMA,
    gate: "G6",
    recorded_at: new Date().toISOString(),
    ok: !failed,
    mode: write ? "write" : "check",
    node: process.version,
    platform,
    baseline: BASELINE,
    baseline_sha256: baselineSha256,
    ...(write ? { attribution: reason } : {}),
    ...(selectedMetric ? { metric: selectedMetric.key } : {}),
    report,
  };
  recordedPath = writeAtomicJson(recordPath, receipt).path;
}

if (asJson) {
  console.log(JSON.stringify({ ok: !failed, baseline: BASELINE, ...(recordedPath ? { record_path: recordedPath } : {}), report }, null, 2));
} else {
  const tightened = report.filter((r) => r.status === "tightened").length;
  if (tightened > 0 && !write) {
    console.log(`\nratchet: ${tightened} metric(s) measured tighter than the baseline — run \`node scripts/ratchet.mjs --write --reason "<ruling>: <why>"\` to lock them in (baseline left untouched)`);
  }
  // A missing baseline (fresh checkout, new metric) used to be measured and then
  // silently dropped: nothing failed, nothing was written, and the next run
  // repeated the same no-op. Name the state and the command that fixes it.
  const seeded = report.filter((r) => r.status === "seeded").length;
  if (seeded > 0 && !write) {
    console.log(`ratchet: ${seeded} metric(s) had no baseline — run \`node scripts/ratchet.mjs --write --reason "<ruling>: <why>"\` to seed the ratchet`);
  }
  for (const r of report) {
    const mark = r.status === "regressed" || r.status === "unavailable" ? "✗" : r.status === "held" ? "·" : r.status === "accepted" ? "!" : r.status === "rebaked" ? "~" : "✓";
    const delta = r.value === null ? `unmeasurable (${r.reason ?? "unknown"})${r.base === null ? ", seeded" : ""}` : r.base === null ? "seed" : r.status === "tightened" ? `${r.base} → ${r.value}` : r.status === "regressed" ? `${r.base} → ${r.value} (tolerance +${r.tolerance})` : r.status === "accepted" ? `${r.base} → ${r.value} (accepted)` : String(r.value);
    const displayLabel = r.platform ? `${r.label} [${r.platform}]` : r.label;
    console.log(`  ${mark} ${displayLabel.padEnd(48)} ${delta}  [${r.status}]`);
  }
  if (selectedMetric) {
    console.log(`\nratchet: 已重锁 ${selectedMetric.key}`);
  } else {
    console.log(failed ? "\nratchet: 指标回归 —— 优化，或显式 --write --reason '<ruling>: <why>' 认账重设基线（G6 归因）" : "\nratchet: 全部指标未退化");
  }
  if (recordedPath) {
    console.log(`  recorded: ${recordedPath}`);
  }
}

process.exit(failed ? 1 : 0);
