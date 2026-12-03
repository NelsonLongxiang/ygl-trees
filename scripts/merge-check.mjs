#!/usr/bin/env node
/**
 * G9 合并祖先守卫·事后复核（roadmap/#96 条目 8）——验证 <sha> 在远端基线分支上。
 * 用法：node scripts/merge-check.mjs <sha> [base]   # 默认查权威 GitHub master
 * 内部：node scripts/merge-check.mjs --github-master   # 为 pre-push 固定一次基线
 * 防「回执是真的、代码却不在主干上」（dad595b 丢失为第二例）。
 */
import { execFileSync } from "node:child_process";

const github = "https://github.com/NelsonLongxiang/ygl-trees.git";
function githubMaster() {
  try {
    const line = execFileSync("git", ["ls-remote", "--exit-code", github, "refs/heads/master"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000 }).trim();
    const tip = /^([0-9a-f]{40})\trefs\/heads\/master$/.exec(line)?.[1];
    if (!tip || /^0+$/.test(tip)) throw new Error("invalid master tip");
    execFileSync("git", ["cat-file", "-e", tip + "^{commit}"], { stdio: "ignore" });
    return tip;
  } catch {
    console.error("merge-check: GitHub master unavailable or its commit missing locally (G9); fetch GitHub master and retry.");
    process.exit(1);
  }
}

const sha = process.argv[2];
if (!sha) { console.error("usage: node scripts/merge-check.mjs <sha> [base]"); process.exit(2); }
if (sha === "--github-master") { console.log(githubMaster()); process.exit(0); }
const base = process.argv[3] || githubMaster();
try {
  execFileSync("git", ["merge-base", "--is-ancestor", sha, base], { stdio: "ignore" });
  console.log(`merge-check: ${sha.slice(0, 8)} is an ancestor of ${base} (G9 ok)`);
  process.exit(0);
} catch {
  console.error(`merge-check: ${sha.slice(0, 8)} is NOT on ${base} — the receipt may be real but the code is not on the trunk (G9)`);
  process.exit(1);
}
