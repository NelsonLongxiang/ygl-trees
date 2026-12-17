#!/usr/bin/env node
/**
 * G8 发布后复跑基线（roadmap/#96 条目 7）——npm 包 + v* 标签克隆双面复跑。
 *
 * 面上三件：①bootstrap（npm 装的 bin db init）②tag 克隆里 pnpm test ③verify meta .
 * 结果（JSON）贴进发布记录 / 对应 issue。
 *
 * #178：每一步的**完整** stdout/stderr 落盘（不再只留末尾 150 字符），失败时保留工作目录
 * 与全部日志并把路径打进记录——G8 在 Windows 发版机失败过两次且失败行被截断，无法定根因。
 *
 * 用法：node scripts/post-release-check.mjs <version> [--record <path>]   # 例 0.116.0
 */
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { assertPackageVersion, hashFileSha256, isValidReleaseVersion, needsCmdShim, confirmedReleaseRegistry, npmVersionPublished, openLog, sanitizeG8Env, writeReceiptAtomic } from "./lib/run-log.mjs";

const argv = process.argv.slice(2);
let version = "";
let recordPath = null;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--record") {
    const val = argv[i + 1];
    if (recordPath !== null || !val || val.startsWith("-")) {
      console.error("usage: node scripts/post-release-check.mjs <version> [--record <path>]");
      process.exit(2);
    }
    recordPath = resolve(val);
    i++;
  } else if (a.startsWith("-")) {
    console.error(`post-release-check: unknown flag ${a}`);
    process.exit(2);
  } else if (!version) {
    version = a;
  } else {
    console.error("usage: node scripts/post-release-check.mjs <version> [--record <path>]");
    process.exit(2);
  }
}
if (!version) {
  console.error("usage: node scripts/post-release-check.mjs <version> [--record <path>]");
  process.exit(2);
}
if (!isValidReleaseVersion(version)) {
  console.error(`post-release-check: invalid release version '${version}' (expected bare SemVer like 0.131.0, without leading 'v')`);
  process.exit(2);
}
const REPO = resolve(fileURLToPath(new URL("..", import.meta.url))); // #267: fileURLToPath decodes spaces and 8.3 names
// Both npm commands share a fresh, private package root. This isolates project .npmrc and workspace lookup.
const WORK = mkdtempSync(join(os.tmpdir(), "ygl-post-release-"));
const npmDir = join(WORK, "npm-install");
mkdirSync(npmDir);
writeFileSync(join(npmDir, "package.json"), JSON.stringify({ name: "post-release-probe", version: "0.0.0", private: true }, null, 2));
const droppedEnv = new Set();
const npmEnv = stepEnv({ keepNpmRegistry: true });
const npmProbe = { run: spawnSync, env: npmEnv, cwd: npmDir };
const origin = confirmedReleaseRegistry(process.env.YGL_G8_RELEASE_REGISTRY, npmProbe);
const published = origin ? npmVersionPublished(version, npmProbe) : null;
if (published === false) {
  const source = Object.keys(npmEnv).some(k => k.toLowerCase() === "npm_config_registry")
    ? "npm_config_registry" : "npm user/global/default configuration";
  const detail = `ygl-trees@${version} is not available in the npm registry (E404; ${source}, origin ${origin})`;
  rmSync(WORK, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  const record = {
    gate: "G8", version, tag_commit: null, npm_bin_sha256: null, tag_bin_sha256: null,
    steps: [{ step: "npm-version-preflight", status: "fail", detail, logs: [] }],
    rc: 1, at: new Date().toISOString(), work_dir: null, logs_dir: null, diagnostics: null,
    env_dropped: [...droppedEnv].sort(),
  };
  saveReceipt(record);
  console.log(JSON.stringify(record, null, 2));
  console.error(`G8: ${detail}. Run G8 after the version is available.`);
  process.exit(1);
}
if (!origin) console.error("G8: preflight skipped because the internal release registry is unconfirmed (YGL_G8_RELEASE_REGISTRY)");
else if (published === null) console.error("G8: preflight skipped because npm did not confirm the version");

const LOGS = join(WORK, "logs");
mkdirSync(LOGS, { recursive: true });
// #98: use the Windows shim only for commands that need it.
const isWin = process.platform === "win32";

/**
 * 跑一条命令，**把 stdout+stderr 原样写进日志文件**（stdio 直连 fd，不经内存缓冲），
 * 因此不受 spawnSync maxBuffer 限制，也不会丢行。返回 rc 与日志路径/字节数。
 */
function run(cmd, args, { cwd, env, logName, timeout = 45 * 60_000 } = {}) {
  const logFile = join(LOGS, logName);
  const fd = openLog(logFile); // #178: not "a" — MSYS bash cannot write to a Windows O_APPEND handle
  try {
    // #178: on Windows only batch shims (npm/pnpm/corepack/*.cmd) need `cmd /c`;
    // native .exe binaries (node, git) spawn directly to avoid cmd /c double-quote stripping.
    const r = needsCmdShim(cmd, isWin ? "win32" : process.platform)
      ? spawnSync("cmd", ["/c", cmd, ...args], { cwd, env, stdio: ["ignore", fd, fd], timeout })
      : spawnSync(cmd, args, { cwd, env, stdio: ["ignore", fd, fd], timeout });
    const bytes = (() => { try { return statSync(logFile).size; } catch { return 0; } })();
    return { status: r.status, signal: r.signal, error: r.error, logFile, bytes };
  } finally {
    closeSync(fd);
  }
}

/**
 * 每一步子进程用的**净化环境**（#178）：统一摘掉调用方工具链与工作区覆写键
 * （npm_* / pnpm_* / PNPM_* / YGL_* / INIT_CWD / B8_TEST_PG_ADMIN_URL / B8_SQLITE_BASELINE_BIN），
 * 防止宿主的 YGL_DB_URL 漏进 db init / verify meta 导致 rc=2，并按需绑定隔离 YGL_HOME。
 */
function stepEnv(opts = {}) {
  const { env, dropped } = sanitizeG8Env(process.env, opts);
  for (const k of dropped) droppedEnv.add(k);
  return env;
}

/** Write the receipt atomically and report the write failure in the same JSON shape as a normal G8 failure. */
function saveReceipt(record) {
  if (!recordPath) return;
  try {
    writeReceiptAtomic(recordPath, JSON.stringify(record, null, 2) + "\n");
  } catch (err) {
    record.rc = 1;
    record.record_error = String(err?.message || err);
    console.error(`\nG8: failed to write receipt ${recordPath}: ${record.record_error}`);
  }
}

/** 失败时把日志尾部带回记录里（仅作摘要，完整日志在 logFile）。 */
function tail(logFile, n = 400) {
  try {
    const s = readFileSync(logFile, "utf8");
    return s.length > n ? "…" + s.slice(-n) : s;
  } catch { return ""; }
}

/**
 * 失败现场的轻量快照（#178）：失败是间歇的，必须把「当时的树长什么样」留下来——
 * 尤其是 dist/bundle 清单（skills-audit 的 rc=2 只在 bin.cjs 缺失时出现）与临时目录状态。
 * 纯 fs 读取，不跑子进程，失败也不影响主记录。
 */
function diagnostics() {
  const diag = { at: new Date().toISOString(), platform: process.platform, arch: process.arch, node: process.version, work: WORK, work_exists: existsSync(WORK) };
  const tagDir = join(WORK, "tag");
  diag.tag_exists = existsSync(tagDir);
  try { diag.tag_head = readFileSync(join(tagDir, ".git", "HEAD"), "utf8").trim(); } catch (e) { diag.tag_head = `unreadable (${e.code})`; }
  const bundleDir = join(tagDir, "dist", "bundle");
  const binPath = join(bundleDir, "bin.cjs");
  diag.dist_bundle_bin_exists = existsSync(binPath);
  diag.dist_bundle_bin_bytes = (() => { try { return statSync(binPath).size; } catch { return null; } })();
  diag.dist_bundle_bin_sha256 = hashFileSha256(binPath);
  try {
    diag.dist_bundle = readdirSync(bundleDir).map((f) => { try { return `${f}:${statSync(join(bundleDir, f)).size}`; } catch { return f; } });
  } catch (e) { diag.dist_bundle = `MISSING (${e.code})`; }
  diag.node_modules_bin = existsSync(join(tagDir, "node_modules", ".bin"));
  try {
    diag.logs = readdirSync(LOGS).map((f) => `${f}:${statSync(join(LOGS, f)).size}`);
  } catch (e) { diag.logs = `unreadable (${e.code})`; }
  return diag;
}

const steps = [];
const step = (name, fn) => {
  const t0 = Date.now();
  const logs = [];
  const rec = (logFile) => { if (logFile) logs.push(logFile); };
  try {
    const detail = fn(rec);
    steps.push({ step: name, status: "pass", ms: Date.now() - t0, detail: detail || "", logs });
  } catch (e) {
    const detail = String(e?.message || e);
    steps.push({ step: name, status: "fail", ms: Date.now() - t0, detail, logs, tail: logs.length ? tail(logs[logs.length - 1]) : "" });
  }
};

/** 命令失败就抛，消息里点名 rc + 日志路径（不再截断 stdout）。 */
function must(label, r, extra = "") {
  if (r.status !== 0) {
    const why = r.error ? `${r.error.message}` : `rc=${r.status}${r.signal ? ` signal=${r.signal}` : ""}`;
    throw new Error(`${label} ${why}${extra ? " " + extra : ""} — log: ${r.logFile}`);
  }
  return r;
}

let npmBinSha256 = null;
let tagCommit = null;
let tagBinSha256 = null;

console.error(`[G8] version=${version} work=${WORK}`);

try {
  step("npm-bootstrap", (rec) => {
    const inst = run("npm", ["install", `ygl-trees@${version}`, "--no-fund", "--no-audit"], { cwd: npmDir, env: npmEnv, logName: "npm-install.log" });
    rec(inst.logFile); // #178: 先记账再判 rc——失败的命令也要留下日志路径
    must("npm install", inst);
    const npmPkgDir = join(npmDir, "node_modules", "ygl-trees");
    assertPackageVersion(npmPkgDir, version);
    const npmBin = join(npmPkgDir, "dist", "bundle", "bin.cjs");
    npmBinSha256 = hashFileSha256(npmBin);
    if (!npmBinSha256) throw new Error(`npm installed bundle missing: ${npmBin}`);
    const home = join(WORK, "home");
    const b = run(process.execPath, [npmBin, "db", "init"], { env: stepEnv({ yglHome: home }), logName: "db-init.log" });
    rec(b.logFile);
    must("db init", b);
    return `npm install ygl-trees@${version} + db init rc0 (bin sha256: ${npmBinSha256.slice(0, 12)})`;
  });

  step("tag-clone-test", (rec) => {
    const tagDir = join(WORK, "tag");
    const c = run("git", ["clone", "-q", "-b", `v${version}`, "https://github.com/NelsonLongxiang/ygl-trees.git", tagDir], { env: stepEnv(), logName: "git-clone.log" });
    rec(c.logFile);
    must("tag clone", c);
    assertPackageVersion(tagDir, version);
    const rev = spawnSync("git", ["rev-parse", "HEAD"], { cwd: tagDir, env: stepEnv(), encoding: "utf8", timeout: 15_000 });
    const sha = rev.status === 0 ? String(rev.stdout || "").trim() : "";
    if (!/^[0-9a-f]{40}$/i.test(sha)) throw new Error(`tag clone HEAD rev-parse failed (rc=${rev.status})`);
    tagCommit = sha.toLowerCase();
    const i = run("pnpm", ["install", "--frozen-lockfile"], { cwd: tagDir, env: stepEnv(), logName: "tag-install.log" });
    rec(i.logFile);
    must("tag install", i);
    const t = run("pnpm", ["test"], { cwd: tagDir, env: stepEnv(), logName: "tag-test.log" });
    rec(t.logFile); // 失败时这条才是要看的日志
    must("tag pnpm test", t);
    const tagBin = join(tagDir, "dist", "bundle", "bin.cjs");
    tagBinSha256 = hashFileSha256(tagBin);
    if (!tagBinSha256) throw new Error(`tag clone bundle missing after pnpm test: ${tagBin}`);
    return `tag v${version} (${tagCommit.slice(0, 8)}) pnpm test rc0 (log: tag-test.log, ${t.bytes} bytes)`;
  });

  step("verify-meta", (rec) => {
    // #98 复核更正：真跑 CLI 面 `verify meta <tag-root>`（此前跑的是 meta-tooling --audit——面不对）
    // #178: 隔离并初始化独立 YGL_HOME 且不继承 YGL_DB_URL——既防止宿主 PG 配置导致 rc=2，
    // 也防止干净 runner 无 ~/.ygl-trees/ygl-trees.db 时 `verify meta` 报 no database 失败。
    const tagRoot = join(WORK, "tag");
    const tagBin = join(tagRoot, "dist", "bundle", "bin.cjs");
    if (!existsSync(tagBin)) throw new Error("tag bundle missing (tag-clone-test did not produce dist/bundle/bin.cjs)");
    const verifyEnv = stepEnv({ yglHome: join(WORK, "verify-home") });
    const vi = run(process.execPath, [tagBin, "db", "init"], { cwd: tagRoot, env: verifyEnv, logName: "verify-meta-init.log" });
    rec(vi.logFile);
    must("verify meta db init", vi);
    const m = run(process.execPath, [tagBin, "verify", "meta", tagRoot], { cwd: tagRoot, env: verifyEnv, logName: "verify-meta.log" });
    rec(m.logFile);
    must("verify meta", m);
    return "CLI verify meta <tag-root> rc0";
  });
} finally {
  let failed = steps.filter((s) => s.status === "fail").length;
  // #178: 失败时把现场一并留下（dist/bundle 清单、tag 头、日志清单），下次复现可直接归因。
  let diagFile = null;
  if (failed) {
    try {
      diagFile = join(WORK, "diagnostics.json");
      writeFileSync(diagFile, JSON.stringify(diagnostics(), null, 2));
    } catch { diagFile = null; }
  }
  const record = {
    gate: "G8",
    version,
    tag_commit: tagCommit,
    npm_bin_sha256: npmBinSha256,
    tag_bin_sha256: tagBinSha256,
    steps,
    rc: failed ? 1 : 0,
    at: new Date().toISOString(),
    // #178: 成功时工作目录会被删掉，日志路径仅作当次定位；失败时整目录保留供取证。
    work_dir: failed ? WORK : null,
    logs_dir: failed ? LOGS : null,
    diagnostics: diagFile,
    // #178: 各子步运行前被摘掉的调用方工具链与工作区覆写键（可核对环境是否干净）
    env_dropped: [...droppedEnv].sort(),
  };
  saveReceipt(record);
  if (record.record_error) {
    record.work_dir = WORK;
    record.logs_dir = LOGS;
    failed += 1;
  }
  console.log(JSON.stringify(record, null, 2));
  if (failed) {
    console.error(`\nG8: ${failed} step(s) failed — full stdout/stderr kept at ${LOGS}`);
    if (diagFile) console.error(`G8: failure snapshot at ${diagFile}`);
    process.exit(1);
  }
  rmSync(WORK, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  process.exit(0);
}
