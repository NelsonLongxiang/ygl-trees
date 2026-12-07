#!/usr/bin/env node
/**
 * #75 根除法：README unit 计数自动写（单一事实源 = vitest 测量值）。
 * 发布流程调用：pnpm readme:count（跑 vitest → 提取 total → 更新 README → 提交）。
 * 消灭「加了测试忘改 README」——计数不再由人维护。
 *
 * 计数门红了以后，人只能跑这个脚本来补。所以它自己必须能看到进度、并且在跑不动时
 * 说清楚卡在哪，而不是让调用方对着一个不动的终端干等。
 *
 * 三条约束（与 scripts/readme-verify.sh 的计数块保持一致，那边是被测试钉住的实现）：
 *   1. 用本地 node_modules/vitest 而不是 npx：npx 会走 shim/可能触网，解释器与版本都不再钉死；
 *   2. 子进程输出写日志文件而不是收进管道：管道缓冲写满后子进程会阻塞，
 *      而父进程正在 execSync 里等它退出——互相等，表现为「进程还在、日志不动」。
 *      团队记忆 c89b9931d0 记录了 #286 上这种结局：ETIMEDOUT / SIGTERM / rootCause UNKNOWN。
 *   3. 失败要说清楚：rc 非零、取不到汇总行、README 无锚点，各自点名并保留日志路径。
 */
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// 测试注入点：正式路径恒为本地 node_modules/vitest；只有测试会改这个变量，
// 好让「解析汇总行 / 写回 README / 失败点名」这些真正的逻辑被跑到，而不必真跑全量套件。
const VITEST_ENTRY = process.env.README_COUNT_VITEST_ENTRY ?? join("node_modules", "vitest", "vitest.mjs");

// 这个数字是在哪一份代码上数出来的？今晚有三席在计数上栽过，栽法不同：
//   一席没 build 就数、把主干既有红当成自己的；一席拿旧检出（2e53f79）的读数当归档已落地；
//   一席用分叉基算自己的净增。三条都不是算错，是**没说清基底**。
// 所以把基底写进输出：谁复现都能知道这个数对应哪个 commit、工作树脏不脏。
function describeBase() {
  const runGit = (args) => {
    const r = spawnSync("git", args, { encoding: "utf8", timeout: 10_000 });
    return r.status === 0 ? r.stdout.trim() : undefined;
  };
  const head = runGit(["rev-parse", "HEAD"]);
  const branch = runGit(["rev-parse", "--abbrev-ref", "HEAD"]);
  const dirty = runGit(["status", "--porcelain"]);
  const dirtyCount = dirty === undefined || dirty === "" ? 0 : dirty.split("\n").length;
  return {
    head: head ?? "unknown",
    branch: branch ?? "unknown",
    dirtyFiles: dirtyCount,
  };
}


function fail(message, logPath) {
  console.error(`readme-count: ${message}`);
  if (logPath !== undefined) console.error(`      完整输出：${logPath}`);
  process.exit(1);
}

if (!existsSync(VITEST_ENTRY)) {
  fail(`${VITEST_ENTRY} not found — run pnpm install first`);
}

mkdirSync("tmp", { recursive: true });
const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "Z");
const logPath = join("tmp", `readme-count-writer-${stamp}-${process.pid}.log`);

// 输出落到文件，让「卡住」这件事可观测：只要文件还在增长，就说明还在跑。
const logFd = openSync(logPath, "w");
console.log(`readme-count: measuring via ${VITEST_ENTRY} --maxWorkers=1`);
console.log(`readme-count: progress log: ${logPath}`);
const base = describeBase();
console.log(`readme-count: base ${base.branch}@${base.head.slice(0, 8)}${base.dirtyFiles > 0 ? ` (work tree has ${base.dirtyFiles} uncommitted file(s) — the count describes this working tree, not the commit)` : ""}`);
const started = Date.now();
const r = spawnSync(process.execPath, [VITEST_ENTRY, "run", "--maxWorkers=1"], {
    stdio: ["ignore", logFd, logFd],
  cwd: process.cwd(),
  timeout: 30 * 60_000,
});
closeSync(logFd);

const elapsed = Math.round((Date.now() - started) / 1000);
const text = readFileSync(logPath, "utf8").replace(/\x1b\[[0-9;]*m/g, "");

if (r.error !== undefined || r.signal !== null) {
  const why = r.signal !== null ? `signal ${r.signal}` : String(r.error?.message ?? "spawn failed");
  fail(`vitest did not finish (${why}, ${elapsed}s) — the count was not measured, README left untouched`, logPath);
}

// 汇总行形如 "Tests  983 passed | 1 skipped (984)"，total 取括号内（含 skipped）。
const summary = text.split("\n").filter((line) => /^\s*Tests\s/.test(line)).pop();
if (summary === undefined) {
  fail(`cannot find the vitest summary line (rc=${r.status}, ${elapsed}s) — README left untouched`, logPath);
}
const m = summary.match(/\((\d+)\)\s*$/);
if (m === null) {
  fail(`cannot extract the test total from "${summary.trim()}" — README left untouched`, logPath);
}
const total = m[1];

const readme = readFileSync("README.md", "utf8");
const before = readme.match(/vitest (\d+) 例/)?.[1];
if (before === undefined) {
  fail("README.md has no \"vitest N 例\" anchor to update — README left untouched", logPath);
}
const updated = readme.replace(/vitest \d+ 例/, `vitest ${total} 例`);

if (updated === readme) {
  // 数字没变也要留痕：调用方要能区分「跑完了没变」和「没跑起来」。
  console.log(`readme-count: ${before} → ${total} (unchanged, ${elapsed}s) on ${base.branch}@${base.head.slice(0, 8)}`);
  rmSync(logPath, { force: true });
  process.exit(0);
}

writeFileSync("README.md", updated);
rmSync(logPath, { force: true });
console.log(`readme-count: ${before} → ${total} (${elapsed}s) on ${base.branch}@${base.head.slice(0, 8)}${base.dirtyFiles > 0 ? " (dirty work tree)" : ""}`);
