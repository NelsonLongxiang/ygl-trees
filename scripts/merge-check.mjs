#!/usr/bin/env node
/**
 * G9 合并祖先守卫·事后复核（roadmap/#96 条目 8）——验证 <sha> 在远端基线分支上。
 * 用法：node scripts/merge-check.mjs <sha> [base] [--json] [--record <path>]   # 默认查权威 GitHub master
 * 内部：node scripts/merge-check.mjs --github-master                           # 为 pre-push 固定一次基线
 * 退出码：0 通过；1 非祖先或权威 GitHub master 不可用/本地缺失；2 用法错误或无效 commit 引用（不写回执）。
 * 防「回执是真的、代码却不在主干上」（dad595b 丢失为第二例）。
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const SCHEMA = "ygl-g9-merge-check/1";
const SHA40_RE = /^[0-9a-f]{40}$/;
const GITHUB_URL = "https://github.com/NelsonLongxiang/ygl-trees.git";
const USAGE =
  "usage: node scripts/merge-check.mjs <sha> [base] [--json] [--record <path>]\n" +
  "       node scripts/merge-check.mjs --github-master";

function failUsage(msg) {
  if (msg) console.error(`merge-check: ${msg}`);
  console.error(USAGE);
  process.exit(2);
}

function parseArgs(argv) {
  let githubMasterMode = false;
  let json = false;
  let record = "";
  const positionals = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--github-master") {
      if (githubMasterMode) failUsage("duplicate option: --github-master");
      githubMasterMode = true;
    } else if (a === "--json") {
      if (json) failUsage("duplicate option: --json");
      json = true;
    } else if (a === "--record") {
      if (record) failUsage("duplicate option: --record");
      const val = argv[i + 1];
      if (val === undefined || val.trim() === "" || val.startsWith("-")) {
        failUsage("--record requires a file path");
      }
      record = val;
      i++;
    } else if (a.startsWith("-")) {
      failUsage(`unknown option: ${a}`);
    } else {
      if (a.trim() === "") failUsage("empty positional argument");
      positionals.push(a);
    }
  }

  if (githubMasterMode) {
    if (json || record || positionals.length > 0) {
      failUsage("--github-master cannot be combined with other arguments or flags");
    }
    return { githubMasterMode: true, json: false, record: "", sha: "", base: "" };
  }

  if (positionals.length === 0) failUsage();
  if (positionals.length > 2) failUsage(`unexpected positional argument: ${positionals[2]}`);

  return {
    githubMasterMode: false,
    json,
    record,
    sha: positionals[0],
    base: positionals[1] || "",
  };
}

function resolveCommit(ref, label) {
  const r = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const oid = (r.stdout || "").trim();
  if (r.error || r.status !== 0 || !SHA40_RE.test(oid)) {
    console.error(`merge-check: invalid ${label} commit ref: ${ref}`);
    process.exit(2);
  }
  return oid;
}

function resolveGithubMaster() {
  try {
    const line = execFileSync(
      "git",
      ["ls-remote", "--exit-code", GITHUB_URL, "refs/heads/master"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000 },
    ).trim();
    const tip = /^([0-9a-f]{40})\trefs\/heads\/master$/.exec(line)?.[1];
    if (!tip || /^0+$/.test(tip)) return null;
    execFileSync("git", ["cat-file", "-e", `${tip}^{commit}`], { stdio: "ignore" });
    return tip;
  } catch {
    return null;
  }
}

function writeReceiptAtomic(recordPath, receipt) {
  const outPath = resolve(recordPath);
  mkdirSync(dirname(outPath), { recursive: true });
  const tmpPath = `${outPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmpPath, JSON.stringify(receipt, null, 2) + "\n", "utf8");
    renameSync(tmpPath, outPath);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

const opts = parseArgs(process.argv.slice(2));

if (opts.githubMasterMode) {
  const tip = resolveGithubMaster();
  if (!tip) {
    console.error("merge-check: GitHub master unavailable or its commit missing locally (G9); fetch GitHub master and retry.");
    process.exit(1);
  }
  console.log(tip);
  process.exit(0);
}

const commit = resolveCommit(opts.sha, "target");
const baseSource = opts.base ? "explicit" : "github-master";
let baseCommit = null;
let displayBase = opts.base;

if (opts.base) {
  baseCommit = resolveCommit(opts.base, "base");
} else {
  baseCommit = resolveGithubMaster();
  displayBase = baseCommit || "github-master";
}

const at = new Date().toISOString();

if (!baseCommit) {
  const receipt = {
    schema: SCHEMA,
    gate: "G9",
    ok: false,
    ancestor: false,
    reason: "github-master-unavailable",
    sha_input: opts.sha,
    commit,
    base_input: "github-master",
    base_source: baseSource,
    base_commit: null,
    at,
  };
  if (opts.record) writeReceiptAtomic(opts.record, receipt);
  if (opts.json) {
    console.log(JSON.stringify(receipt));
  } else {
    console.error("merge-check: GitHub master unavailable or its commit missing locally (G9); fetch GitHub master and retry.");
  }
  process.exit(1);
}

const check = spawnSync("git", ["merge-base", "--is-ancestor", commit, baseCommit], { stdio: "ignore" });
if (check.error || (check.status !== 0 && check.status !== 1)) {
  console.error(`merge-check: git merge-base failed unexpectedly (status=${check.status ?? "error"})`);
  process.exit(1);
}

const ok = check.status === 0;
const receipt = {
  schema: SCHEMA,
  gate: "G9",
  ok,
  ancestor: ok,
  reason: ok ? "ok" : "not-ancestor",
  sha_input: opts.sha,
  commit,
  base_input: opts.base || "github-master",
  base_source: baseSource,
  base_commit: baseCommit,
  at,
};

if (opts.record) writeReceiptAtomic(opts.record, receipt);

if (opts.json) {
  console.log(JSON.stringify(receipt));
} else if (ok) {
  console.log(`merge-check: ${opts.sha.slice(0, 8)} is an ancestor of ${displayBase} (G9 ok)`);
} else {
  console.error(`merge-check: ${opts.sha.slice(0, 8)} is NOT on ${displayBase} — the receipt may be real but the code is not on the trunk (G9)`);
}

process.exit(ok ? 0 : 1);
