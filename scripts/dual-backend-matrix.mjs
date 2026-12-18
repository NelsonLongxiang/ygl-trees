#!/usr/bin/env node
/**
 * B6 双后端门禁矩阵 — 发版要求 SQLite 与 PG 各自的门禁步骤全部通过。
 *
 * 设计（PG 方案 §5 B6 / 护栏①）：
 * - **SQLite 腿**：unit → contract-audit → demo → self-check-init → sqlite-stats → self-check。
 *   readme:verify 在独立的 scripts/test-full.sh 测试链中复用 unit 的 JSON 报告。
 * - **PG 腿**：pg-stats → contract-audit → snapshot → self-check → drift-registry。
 *   pg-stats 直连真实 PG，contract-audit 使用 SQLite，
 *   self-check 在 PG 环境下运行独立语料自检，语料使用临时 SQLite。
 *   **PG 侧 unit 覆盖 = B8 真库 spec 全跑且零跳过**（#176 W6① 裁定口径）：由 G7 前置的
 *   `--b8-pg-only` 执行 pgSpecs() 自动发现的全部 B8 真 PG spec，并单独出报告。
 *   scripts/pg-gate.sh 在严格矩阵前清除 B8_TEST_PG_ADMIN_URL，避免重复执行 B8。
 *   全量 unit 不在矩阵里对着 PG 整体重跑：见 #176 上 2026-12-15 的实测，给全量 unit 注入业务
 *   YGL_DB_URL 会让 79 个与该目标无关的 spec 文件失败（它们各自期望一个已初始化的工作区）。
 * - **fail-closed**：`--strict`（发版路径）要求两腿都绿；PG 未配置时 PG 腿
 *   明确标 `skipped(no-pg)` 并让 `--strict` **退出非零**——「没跑过」不等于「绿」。
 * - 非 strict（本地探险）允许只有 SQLite 腿，但输出里必须写明 PG 腿状态。
 *
 * 用法：
 *   node scripts/dual-backend-matrix.mjs                 # 探险：SQLite 腿 + PG 腿状态
 *   node scripts/dual-backend-matrix.mjs --strict        # 发版：两腿都必须绿
 *   node scripts/dual-backend-matrix.mjs --json          # 机器可读
 *   YGL_PG_URL=postgresql://… node scripts/… --strict    # 带 PG 腿
 *
 * 注：PG 腿的真库由**本地 docker 门**提供（scripts/pg-gate.sh 起 pinned
 * postgres:16.4-alpine；总工裁 direct-2c7c431a：本仓无 CI 面，私仓 Actions 按分钟计费，
 * 用本地 docker 门）。本脚本只编排与判定，不内建容器管理。
 */
import { spawnSync } from "node:child_process";
import { resolve, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
import { readdirSync, readFileSync, mkdirSync, writeFileSync, openSync, closeSync } from "node:fs";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";

const DRIFT_HEADER = "| # | 发现时间 | 面 | SQLite 行为 | PG 行为 | 处置口径 | 状态 |";

/** Validate the canonical Markdown table. Discovery of new drift remains a separate check. */
export function checkDriftRegistry(text) {
  const lines = text.split(/\r?\n/);
  const headings = lines.flatMap((line, index) => line.trim() === "## 已登记项" ? [index] : []);
  if (headings.length !== 1) throw new Error("须有且仅有一个‘已登记项’章节");
  const start = headings[0];
  const end = lines.findIndex((line, i) => i > start && /^#{1,2}\s/.test(line));
  const table = lines.slice(start + 1, end < 0 ? lines.length : end)
    .map((line, i) => ({ text: line.trim(), number: start + i + 2 }))
    .filter(row => row.text);
  if (table[0]?.text !== DRIFT_HEADER || !/^\|(?:\s*:?-{3,}:?\s*\|){7}$/.test(table[1]?.text ?? "")) {
    throw new Error("‘已登记项’的七列表头或分隔行无效");
  }
  const seen = new Set();
  for (const row of table.slice(2)) {
    const cells = row.text.split(/(?<!\\)\|/).map(cell => cell.trim());
    if (cells.length !== 9 || cells[0] || cells[8] || cells.slice(1, 8).some(cell => !cell)) {
      throw new Error(`第 ${row.number} 行必须有七个非空登记字段`);
    }
    const id = cells[1];
    if (!/^[1-9]\d*$/.test(id) || seen.has(id)) throw new Error(`第 ${row.number} 行的编号无效或重复：${id}`);
    seen.add(id);
    if (!/^(?:已修|已登记|最终口径)（#[1-9]\d*(?:[②③]| [^）]+)?）$/.test(cells[7])) {
      throw new Error(`第 ${row.number} 行（#${id}）缺少已登记的处置状态与出处：${cells[7]}`);
    }
  }
  return seen.size;
}

function driftRegistryMain() {
  try {
    const count = checkDriftRegistry(readFileSync(join(ROOT, "docs/pg-compat-drift.md"), "utf8"));
    console.log(`drift-registry: ${count} 条登记，均有处置口径和出处`);
  } catch (error) {
    console.error(`drift-registry: ${error.message}`);
    process.exitCode = 1;
  }
}

export function pgSpecs(root = ROOT) {
  return ["packages/ops/tools/tests", "packages/research/pipeline/tests"].flatMap(dir =>
    readdirSync(join(root, dir)).filter(f => /^b8-pg-.+\.spec\.ts$/.test(f) && f !== "b8-pg-gate.spec.ts").map(f => dir + "/" + f)
  ).sort();
}
export function countPgReport(report, specs) {
  if (!report.success || !Array.isArray(report.testResults)) throw new Error("B8 suite did not finish successfully");
  const files = new Map(report.testResults.map(f => [f.name.replaceAll("\\", "/"), f]));
  let passed = 0, offline = 0;
  for (const spec of specs) {
    const found = [...files].filter(([name]) => name.endsWith("/" + spec) || name === spec);
    if (found.length !== 1 || !found[0][1].assertionResults?.length) throw new Error("B8 report missing suite: " + spec);
    for (const a of found[0][1].assertionResults) {
      if (a.status !== "passed") throw new Error("B8 gate rejects failed, skipped or pending cases: " + spec);
      if ((a.ancestorTitles || []).includes("B8 PG primitives")) offline++; else passed++;
    }
  }
  if (!passed) throw new Error("B8 gate collected no real PG cases");
  return { passed, skipped: 0, offline, files: specs.length };
}
export function b8TestTarget(raw) {
  // Test admin calls create/drop databases: numeric loopback only, with no target overrides.
  let target;
  try { target = new URL(raw); } catch { /* reject without echoing the connection string */ }
  if (!target || !["postgres:", "postgresql:"].includes(target.protocol) ||
      !["127.0.0.1", "[::1]"].includes(target.hostname) || target.search || target.hash ||
      target.pathname !== "/postgres" || !target.port) {
    throw new Error("B8_TEST_PG_ADMIN_URL must select an isolated loopback test target (127.0.0.1 or ::1, explicit port, /postgres, no query)");
  }
  return target.toString();
}
export function b8ChildEnv(baseEnv, overrides = {}) {
  const env = { ...baseEnv };
  for (const key of ["YGL_SESSION", "DSH_SESSION_ID", "YGL_PROJECT", "YGL_TREE"]) delete env[key];
  return { ...env, YGL_DB_URL: "", YGL_PG_URL: "", ...overrides };
}
/**
 * Budget for one B8 Vitest child (real PG, and the SQLite golden leg).
 *
 * Measured 2026-12-19 on master 7600f1da, Windows x64, Node 24.12.0, postgres:16.4-alpine, --maxWorkers=1:
 * the 34 real-PG suites passed one at a time in 1003 s in total (slowest b8-pg-techtree 135.5 s,
 * b8-pg-research 62.7 s, b8-pg-skill 62.1 s, b8-pg-kb-loop 61.3 s). The former 15 min budget was
 * set when the gate had ~203 cases and no longer covers the suite, so a healthy run was killed at the
 * deadline without a Vitest report (#96). 30 min is the measured wall time plus ~80 % headroom for a
 * slower release machine. A hang is still bounded: the child is killed at the deadline and the
 * failure names the reason instead of silently losing the report.
 */
export const B8_CHILD_TIMEOUT_MS = 30 * 60_000;

/** Why a B8 child failed: exit status, signal, spawn error and elapsed time, never a bare "failed". */
export function describeChildFailure(stage, run, startedMs) {
  const reason = run.error ? String(run.error.code || run.error.message) : run.signal ? "signal " + run.signal : "exit " + run.status;
  return stage + " failed (" + reason + ", " + ((Date.now() - startedMs) / 1000).toFixed(1) + " s); inspect ";
}
// Keep the saved summary and machine output identical for the release receipt.
export function emitB8Summary(dir, summary, message) {
  writeFileSync(join(dir, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
  const human = message + " report=" + relative(ROOT, dir);
  if (process.argv.includes("--json")) {
    console.error(human);
    console.log(JSON.stringify(summary));
  } else {
    console.log(human);
  }
}

async function b8Main() {
  const url = b8TestTarget(process.env.B8_TEST_PG_ADMIN_URL);

  const { Client } = createRequire(import.meta.url)("pg");
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 4000 });
  try { await client.connect(); await client.query("SELECT 1"); }
  catch { throw new Error("B8 PG admin target unavailable (no skipped fallback)"); }
  finally { await client.end().catch(() => {}); }
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const dir = mkdtempSync(join(ROOT, "tmp/b8-pg-gate-"));
  const specs = pgSpecs();
  if (!specs.length) throw new Error("B8 PG specs not found");
  const log = openSync(join(dir, "vitest.log"), "w");
  const startedMs = Date.now();
  let run;
  try {
    run = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", ...specs, "--maxWorkers=1", "--reporter=json", "--outputFile=" + join(dir, "vitest.json")], {
      cwd: ROOT, env: b8ChildEnv(process.env, { B8_TEST_PG_ADMIN_URL: url }),
      stdio: ["ignore", log, log], timeout: B8_CHILD_TIMEOUT_MS,
    });
  } finally { closeSync(log); }
  if (run.error || run.status !== 0) throw new Error("B8 real PG tests " + describeChildFailure("run", run, startedMs) + relative(ROOT, dir));
  const result = countPgReport(JSON.parse(readFileSync(join(dir, "vitest.json"), "utf8")), specs);
  const summary = { b8_pg: result, report: relative(ROOT, join(dir, "vitest.json")) };
  emitB8Summary(dir, summary, "b8_pg: " + result.passed + " passed, 0 skipped; offline=" + result.offline + "; suites=" + result.files);
}

export const SQLITE_BASELINE = Object.freeze({
  version: "0.117.1",
  url: "https://registry.npmjs.org/ygl-trees/-/ygl-trees-0.117.1.tgz",
  tar_sha256: "998ca839fbce3809f4975ae0ebb7db6f173d89b21a011c1b82012f3e71f7bcc3",
  bundle_sha256: "5f6ebe94025835496a71a4ac00858763a3d73a69b29cf69c20ccb612cbeeb1d7",
});
export function goldenHash(bytes, expected) {
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== expected) throw new Error("SQLite golden baseline sha256 mismatch");
  return actual;
}
export function goldenSpecs(root = ROOT) {
  const spec = "packages/ops/tools/tests/b8-sqlite-golden.spec.ts";
  if (!existsSync(join(root, spec))) throw new Error("SQLite golden spec is missing: " + spec);
  return [spec];
}
export function goldenArgv(reportPath) {
  return ["node_modules/vitest/vitest.mjs", "run", ...goldenSpecs(), "--maxWorkers=1", "--reporter=json", "--outputFile=" + reportPath];
}
export function goldenReport(report) {
  const [expected] = goldenSpecs();
  const rows = report.testResults;
  if (!report.success || !Array.isArray(rows) || rows.length !== 1 ||
      !rows[0].name.replaceAll("\\", "/").endsWith(expected) ||
      rows[0].assertionResults?.length !== 1 || rows[0].assertionResults[0].status !== "passed") {
    throw new Error("SQLite golden gate requires exactly one passed case and zero skipped");
  }
  return { passed: 1, skipped: 0 };
}
async function sqliteGoldenMain() {
  const gitRead = (...args) => {
    const r = spawnSync("git", args, { cwd: ROOT, encoding: "utf8" });
    if (r.error || r.status !== 0) throw new Error("cannot record SQLite golden source identity");
    return r.stdout.trim();
  };
  const source = { head: gitRead("rev-parse", "HEAD"), tree: gitRead("rev-parse", "HEAD^{tree}"), dirty: !!gitRead("status", "--porcelain") };
  const candidateSha = createHash("sha256").update(readFileSync(join(ROOT, "dist/bundle/bin.cjs"))).digest("hex");
  const arg = process.argv.indexOf("--baseline-tgz");
  let bytes;
  if (arg >= 0) {
    if (!process.argv[arg + 1] || process.argv[arg + 1].startsWith("--")) throw new Error("--baseline-tgz needs a verified local tarball path");
    bytes = readFileSync(resolve(process.argv[arg + 1]));
  } else {
    const response = await fetch(SQLITE_BASELINE.url, { signal: AbortSignal.timeout(60000) });
    if (!response.ok) throw new Error("cannot obtain pinned npm SQLite golden baseline: HTTP " + response.status);
    bytes = Buffer.from(await response.arrayBuffer());
  }
  goldenHash(bytes, SQLITE_BASELINE.tar_sha256);
  // #222: the folder is made only once the baseline verifies — a missing or corrupt tarball used to leave an empty
  // tmp/b8-sqlite-gate-* behind on every unit run; a later failure still keeps the folder for inspection
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const dir = mkdtempSync(join(ROOT, "tmp/b8-sqlite-gate-"));
  const tarball = join(dir, "baseline.tgz");
  writeFileSync(tarball, bytes);
  const unpack = spawnSync("tar", ["-xzf", "baseline.tgz", "package/dist/bundle", "package/package.json"], { cwd: dir, encoding: "utf8", timeout: 60000 });
  writeFileSync(join(dir, "extract.log"), String(unpack.error?.message || "") + "\n" + (unpack.stdout || "") + (unpack.stderr || ""));
  if (unpack.error || unpack.status !== 0) throw new Error("cannot extract verified npm baseline; inspect " + relative(ROOT, dir));
  const pkg = JSON.parse(readFileSync(join(dir, "package/package.json"), "utf8"));
  if (pkg.version !== SQLITE_BASELINE.version) throw new Error("SQLite golden baseline version mismatch");
  const bin = join(dir, "package/dist/bundle/bin.cjs");
  goldenHash(readFileSync(bin), SQLITE_BASELINE.bundle_sha256);
  const log = openSync(join(dir, "vitest.log"), "w");
  const startedMs = Date.now();
  let run;
  try {
    run = spawnSync(process.execPath, goldenArgv(join(dir, "vitest.json")), {
      cwd: ROOT, env: b8ChildEnv(process.env, { B8_SQLITE_BASELINE_BIN: bin }),
      stdio: ["ignore", log, log], timeout: B8_CHILD_TIMEOUT_MS,
    });
  } finally { closeSync(log); }
  if (run.error || run.status !== 0) throw new Error("SQLite golden regression " + describeChildFailure("run", run, startedMs) + relative(ROOT, dir));
  const result = goldenReport(JSON.parse(readFileSync(join(dir, "vitest.json"), "utf8")));
  goldenHash(readFileSync(join(ROOT, "dist/bundle/bin.cjs")), candidateSha);
  const summary = { b8_sqlite_golden: result, baseline: SQLITE_BASELINE, source, candidate_bundle_sha256: candidateSha, report: relative(ROOT, join(dir, "vitest.json")) };
  emitB8Summary(dir, summary, "b8_sqlite_golden: 1 passed, 0 skipped (baseline ygl-trees@" + SQLITE_BASELINE.version + " sha256 " + SQLITE_BASELINE.bundle_sha256 + ")");
}

function matrixMain() {
const args = process.argv.slice(2);
const strict = args.includes("--strict");
const json = args.includes("--json");
const pgUrl = process.env.YGL_PG_URL || process.env.YGL_DB_URL || "";

// Every step's full stdout/stderr lands in LOG_DIR (kept after the run). On 11-03 a strict run reported
// "✗ unit (1464.4s)" with nothing else, so the failing case could not be named.
const LOG_DIR = join(ROOT, "tmp", "dual-backend-matrix-" + new Date().toISOString().replace(/[:.]/g, "-"));
mkdirSync(LOG_DIR, { recursive: true });
function sh(cmd, argv, opts = {}) {
  const t0 = Date.now();
  const r = spawnSync(cmd, argv, {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    timeout: opts.timeoutMs ?? 30 * 60_000,
    env: { ...process.env, YGL_PG_URL: "", YGL_DB_URL: "", ...(opts.env || {}) },
  });
  const out = (r.stdout || "") + (r.stderr || "");
  const log = join(LOG_DIR, `${opts.leg || "step"}-${opts.name || cmd}.log`);
  writeFileSync(log, `$ ${cmd} ${argv.join(" ")}\nstatus=${r.status} signal=${r.signal ?? ""} error=${r.error ? r.error.code || r.error.message : ""}\n\n${out}`);
  return { status: r.status ?? -1, out, ms: Date.now() - t0, log, signal: r.signal ?? null, error: r.error ? String(r.error.code || r.error.message) : null };
}

const legs = [];
const home = mkdtempSync(join(tmpdir(), "ygl-b6-"));

// ── SQLite 腿 ──────────────────────────────────────────────────────────
{
  const sqliteHome = join(home, "sqlite-home");
  const steps = [
    ["unit", ["node", "node_modules/vitest/vitest.mjs", "run", "--maxWorkers=1"], { timeoutMs: 45 * 60_000 }],
    ["contract", ["bash", "scripts/contract-audit.sh"], { timeoutMs: 15 * 60_000 }],
    ["demo", ["bash", "examples/demo.sh"], { timeoutMs: 20 * 60_000, env: { YGL_HOME: sqliteHome } }],
    ["self-check-init", ["node", "dist/bundle/bin.cjs", "db", "init", "--json"], { env: { YGL_HOME: sqliteHome } }],
    ["sqlite-stats", ["node", "dist/bundle/bin.cjs", "db", "stats", "--json"], { timeoutMs: 30_000, env: { YGL_HOME: sqliteHome } }],
    ["self-check", ["node", "dist/bundle/bin.cjs", "verify", "self-check", "--json"], { timeoutMs: 20 * 60_000, env: { YGL_HOME: sqliteHome } }],
  ];
  const results = [];
  for (const [name, cmd, opts] of steps) {
    const r = sh(cmd[0], cmd.slice(1), { ...opts, leg: "sqlite", name });
    const expected = opts.expectedRc ?? 0;
    const untouched = !opts.noFilesUnder || !existsSync(opts.noFilesUnder);
    results.push({ step: name, status: r.status === expected && untouched ? "pass" : "fail", ms: r.ms, rc: r.status, signal: r.signal, error: r.error, log: r.log, tail: r.out.slice(-4000) });
  }
  legs.push({ backend: "sqlite", status: results.every((r) => r.status === "pass") ? "pass" : "fail", steps: results });
}

// ── PG 腿 ─────────────────────────────────────────────────────────────
if (!pgUrl) {
  legs.push({
    backend: "pg",
    status: "skipped",
    reason: "no YGL_PG_URL / YGL_DB_URL — PG leg cannot run (strict mode fails closed)",
    steps: [],
  });
} else {
  const pgHome = join(home, "pg-home");
  const pgSnapshot = join(home, "pg-corpus.sqlite");
  const steps = [
    // Probe the supplied PG workspace without initializing or binding it.
    // #93-①（评审席 6431183774 重述标准 a）：PG 腿必须含一步**真正需要 PG** 的面——
    // db stats 在 PG env 下直连 PG（不可达 → rc1 → 腿红 → --strict rc≠0）。
    // 死 PG 下全绿的「名存实亡」从这里断根。
    ["pg-stats", ["node", "dist/bundle/bin.cjs", "db", "stats", "--json"], { timeoutMs: 30_000, env: { YGL_HOME: pgHome, YGL_DB_URL: pgUrl } }],
    // #93-①: contract-audit exercises the SQLite face — scrub YGL_DB_URL for this step
    // (B7 allowlist would refuse every CLI call inside with rc=2 otherwise).
    ["contract", ["bash", "scripts/contract-audit.sh"], { timeoutMs: 15 * 60_000, env: { YGL_DB_URL: "" } }],
    ["snapshot", ["node", "dist/bundle/bin.cjs", "db", "snapshot", "--out", pgSnapshot, "--json"], { env: { YGL_HOME: pgHome, YGL_DB_URL: pgUrl } }],
    ["self-check", ["node", "dist/bundle/bin.cjs", "verify", "self-check", "--json"], { timeoutMs: 20 * 60_000, env: { YGL_HOME: join(home, "pg-corpus-home"), YGL_VERIFY_CORPUS_SNAPSHOT: pgSnapshot } }],
    // 行为漂移登记册（护栏②）：空清单或全登记才算过
    ["drift-registry", ["node", "scripts/dual-backend-matrix.mjs", "--check-drift-registry"], {}],
  ];
  const results = [];
  for (const [name, cmd, opts] of steps) {
    const r = sh(cmd[0], cmd.slice(1), { ...opts, leg: "pg", name });
    const untouched = name !== "pg-stats" || !existsSync(pgHome);
    results.push({ step: name, status: r.status === 0 && untouched ? "pass" : "fail", ms: r.ms, rc: r.status, signal: r.signal, error: r.error, log: r.log, tail: r.out.slice(-4000) });
  }
  legs.push({ backend: "pg", status: results.every((r) => r.status === "pass") ? "pass" : "fail", steps: results });
}

rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

const sqliteOk = legs.find((l) => l.backend === "sqlite").status === "pass";
const pgLeg = legs.find((l) => l.backend === "pg");
const pgOk = pgLeg.status === "pass";
// strict：两腿都必须是 pass（skipped 不算绿）
const overallOk = strict ? sqliteOk && pgOk : sqliteOk;

if (json) {
  console.log(JSON.stringify({ strict, overall: overallOk ? "pass" : "fail", legs }, null, 2));
} else {
  console.log(`dual-backend matrix${strict ? " (strict)" : ""}:`);
  for (const leg of legs) {
    console.log(`  [${leg.backend}] ${leg.status}${leg.reason ? " — " + leg.reason : ""}`);
    for (const s of leg.steps) {
      console.log(`    ${s.status === "pass" ? "✓" : "✗"} ${s.step} (${(s.ms / 1000).toFixed(1)}s)`);
      if (s.status !== "pass") {
        console.log(`      rc=${s.rc} signal=${s.signal ?? ""}${s.error ? " error=" + s.error : ""} · full log: ${relative(ROOT, s.log)}`);
        for (const line of s.tail.split("\n").slice(-30)) console.log("      | " + line);
      }
    }
  }
  if (!strict && pgLeg.status === "skipped") {
    console.log("  note: PG leg skipped — run with YGL_PG_URL and --strict for the release gate");
  }
  console.log(`  step logs: ${relative(ROOT, LOG_DIR)}`);
  console.log(overallOk ? "dual-backend matrix: PASS" : "dual-backend matrix: FAIL");
}
process.exit(overallOk ? 0 : 1);

}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--b8-sqlite-only")) {
    sqliteGoldenMain().catch(e => { console.error("b8_sqlite_golden: FAIL — " + e.message); process.exitCode = 1; });
  } else if (process.argv.includes("--b8-pg-only")) {
    b8Main().catch(e => { console.error("b8_pg: FAIL — " + e.message); process.exitCode = 1; });
  } else if (process.argv.includes("--check-drift-registry")) {
    driftRegistryMain();
  } else matrixMain();
}
