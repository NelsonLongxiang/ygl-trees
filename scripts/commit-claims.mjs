#!/usr/bin/env node
/**
 * G4 提交说明对账门（roadmap/#96 条目 3）——提交说明声称的改动逐条对照 --stat。
 *
 * 抓的形态：5e4978d——message 说改了 skills/…，--stat 里没有任何 skills/ 文件。
 * 规则：message 里的**路径样 token**（含 / 的词、反引号内的路径、<path> 形）逐个
 * 对照该提交的变更文件列表（前缀匹配）；声称了却不在 = 红（rc1）。
 * 豁免面（#96 复核 comment 6440944943）：
 *   ① message 里的 `reads:<path>` 行显式声明「只读不称」——该 path 豁免；
 *   ② 命令行 --allow <path>[,<path>] 显式豁免（发版区间跑批用，须在发布记录注明理由，可重复传入）；
 *   ③ --allow-at <full-sha>:<path> 只豁免指定提交中的该路径，可重复传入；
 *   ④ 不含 / 的普通词不检查（避免英文句子误报）；
 *   ⑤ 仅引用、并非声称本提交改动的路径（#531）——满足下列任一且仅当句措辞明确时，记入 exempted：
 *      - ancestor-pr：说明里带入的 PR (#NNN) 的合入提交已是本提交第一父的祖先，且其第一父差异含该路径；
 *      - reference-only：同一句里明确写了无改动（diff 0 行 / byte-identical / untouched / no … changes）、
 *        只把文件名当工具或依据提及（regenerate … via / already blocks / pinned by）、或只补记校验值（refresh … sha256 … for）；
 *      - suffix：说明只写了路径尾部简称，且本提交第一父差异里恰好只有一个文件以该简称结尾（零个或多个候选都不猜）。
 *      其余一律按改动声明判；少改一个文件仍红。
 *
 * 用法：node scripts/commit-claims.mjs <commit-or-range> [--root <repo>] [--allow p1,p2]... [--allow-at <sha>:<path>]... [--allow-empty] [--json] [--record <file>]
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const USAGE = "usage: node scripts/commit-claims.mjs <commit-or-range> [--root <repo>] [--allow p1,p2]... [--allow-at <sha>:<path>]... [--allow-empty] [--json] [--record <file>]";

function normRule(raw) {
  return String(raw || "")
    .trim()
    .replace(/^[.\/]+|\/+$/g, "");
}

function parseCli(argv) {
  let root = null;
  let record = null;
  let asJson = false;
  let allowEmpty = false;
  const allow = [];
  const allowAt = new Set();
  const positionals = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") {
      asJson = true;
      continue;
    }
    if (a === "--allow-empty") {
      allowEmpty = true;
      continue;
    }
    if (a === "--root") {
      const v = argv[++i];
      if (root !== null) return { error: "commit-claims: duplicate --root" };
      if (!v || v.startsWith("--")) return { error: "commit-claims: --root requires a repository path" };
      root = v;
      continue;
    }
    if (a === "--record") {
      const v = argv[++i];
      if (record !== null) return { error: "commit-claims: duplicate --record" };
      if (!v || v.startsWith("--")) return { error: "commit-claims: --record requires an output file path" };
      record = v;
      continue;
    }
    if (a === "--allow") {
      const v = argv[++i];
      if (!v || v.startsWith("--")) return { error: "commit-claims: --allow requires at least one path" };
      const parts = v.split(",").map(normRule).filter(Boolean);
      if (!parts.length) return { error: "commit-claims: --allow requires at least one non-empty path" };
      allow.push(...parts);
      continue;
    }
    if (a === "--allow-at") {
      const v = argv[++i] ?? "";
      const match = /^([0-9a-f]{40}|[0-9a-f]{64}):(.+)$/i.exec(v);
      const path = match?.[2];
      if (!path || path !== path.trim() || !path.includes("/") || /[\x00-\x1f\x7f:\\]/.test(path)
        || path.split("/").some((part) => part === "" || part === "." || part === "..")) {
        return { error: "commit-claims: --allow-at requires <full commit SHA>:<exact repo-relative path>" };
      }
      allowAt.add(match[1].toLowerCase() + ":" + path);
      continue;
    }
    if (a.startsWith("--")) {
      return { error: `commit-claims: unknown option '${a}'` };
    }
    positionals.push(a);
  }

  if (positionals.length !== 1) {
    return { error: positionals.length === 0 ? USAGE : `commit-claims: expected 1 <commit-or-range>, got ${positionals.length}` };
  }
  return {
    target: positionals[0],
    root: root ?? ".",
    record,
    asJson,
    allowEmpty,
    allow: [...new Set(allow)],
    allowAt,
  };
}

/**
 * 路径是否由合并说明带入的某个祖先 PR 已实现（仅合并提交调用）。
 * 要求：该 PR 的合入提交是本提交第一父的祖先，且其第一父差异含此路径（或其目录前缀）。
 */
function carriedByAncestorPr(norm, msg, ancestorPrChanged) {
  if (!ancestorPrChanged.size) return null;
  const citedHere = [...msg.matchAll(/\(#(\d+)\)(?=\s*(?:\n|$|\*\s|[^\n]*\*\s+\w))/g)].map((m) => m[1]);
  for (const pr of new Set(citedHere)) {
    const changed = ancestorPrChanged.get(pr);
    if (!changed) continue;
    const hit = [...changed].find((f) => f === norm || f.startsWith(norm + "/") || norm.startsWith(f + "/"));
    if (hit) return "#" + pr + " " + hit;
  }
  return null;
}

/** 取 token 所在的那一行及其上一行、下一行（句子可能跨行折行），用于判断是不是改动声明。 */
function contextLines(msg, tok) {
  const at = msg.indexOf(tok);
  if (at < 0) return "";
  const lineStart = msg.lastIndexOf("\n", at - 1) + 1;
  const nl = msg.indexOf("\n", at);
  const lineEnd = nl >= 0 ? nl : msg.length;
  const prevStart = lineStart > 0 ? msg.lastIndexOf("\n", lineStart - 2) + 1 : 0;
  const nextEnd = nl >= 0 ? msg.indexOf("\n", nl + 1) : -1;
  return msg.slice(prevStart, nextEnd >= 0 ? nextEnd : undefined);
}

/**
 * 这句是不是在「声称本提交改了该路径」？只在措辞明确属于下列情形时返回 false：
 *   ① 明确的无改动声明（diff 0 行 / byte-identical / untouched / unchanged / no … changes）；
 *   ② 只把文件名当工具或依据提及（regenerate via / already blocks / pinned by）；
 *   ③ 只在补记某文件的校验值（refresh … sha256 for …）。
 * 其余一律按改动声明处理（宁可红）。
 */
function claimAssertsChange(tok, msg, changed, firstParent, root) {
  const line = contextLines(msg, tok);
  const flat = line.replace(/\s+/g, " ");
  // 带行号/锚点的引用（path:99 / path#L1-L5 / path:12:5）是对该文件具体内容的精确主张，
  // 与「整文件没改」的声明不是一回事：即便同一句写了 untouched，也照常判（既有红形态，不许弱化）。
  if (/(?::\d+(?:[:-]\d+)?|#L\d+(?:-L?\d+)?)$/.test(tok.trim().replace(/[.,;:)"'\]]+$/, ""))) return true;
  if (/diff 0 行|\b0 lines?\b|byte-identical|\buntouched\b|\bunchanged\b|\bno (?:unrelated )?[\w/.\- ]*?(?:DDL |schema )?changes?\b|没有改动|无改动/i.test(flat)) return false;
  if (/\b(?:regenerat\w*|re-?run)\w*\b[^.]*\bvia\b|\balready blocks?\b|\bpinned by\b|\bthe (?:count )?gate \(/i.test(flat)) return false;
  if (/\brefresh\b.*\bsha-?256\b.*\bfor\b/i.test(flat)) return false;
  return true;
}

function matchExemption(norm, rules) {
  for (const rule of rules) {
    if (norm === rule || norm.startsWith(rule + "/")) return rule;
  }
  return null;
}

const parsed = parseCli(process.argv.slice(2));
if (parsed.error) {
  console.error(parsed.error);
  if (parsed.error !== USAGE) console.error(USAGE);
  process.exit(2);
}

const { target, root, record, asJson, allowEmpty, allow, allowAt } = parsed;
const git = (a) => execFileSync("git", a, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

function emit(payload, rc) {
  if (allowAt.size) payload.allow_at = [...allowAt];
  if (record) {
    const outPath = resolve(record);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
  }
  if (asJson) {
    console.log(JSON.stringify(payload, null, 2));
  } else if (payload.error) {
    console.error(`commit-claims: ${payload.error} (G4)`);
  } else {
    for (const ex of payload.exempted) {
      console.log(`  · exempted (${ex.via}): ${ex.short} '${ex.path}' (matched '${ex.matched}')`);
    }
    for (const m of payload.misses) {
      console.error(`  ✗ claim miss: ${m.short} message names '${m.path}' but the diff touches none of it (G4)`);
    }
    if (!payload.ok) {
      console.error(`commit-claims: ${payload.misses.length} claimed-but-absent path(s) across ${payload.commits} commit(s) (G4)`);
    } else {
      const exNote = payload.exempted.length ? `, ${payload.exempted.length} exempted` : "";
      console.log(`commit-claims: ${payload.commits} commit(s) clean${exNote} (G4)`);
    }
  }
  process.exit(rc);
}

let revs;
try {
  // range → commit list; single rev → itself
  revs = target.includes("..")
    ? git(["log", "--format=%H", target]).split("\n").filter(Boolean)
    : [git(["rev-parse", "--verify", `${target}^{commit}`]).trim()];
} catch (err) {
  const msg = String(err?.stderr || err?.message || err).trim().split("\n")[0] || `invalid git ref: ${target}`;
  emit({ gate: "G4", ok: false, target, commits: 0, allow, allow_empty: allowEmpty, misses: [], exempted: [], error: msg, at: new Date().toISOString() }, 2);
}

if (allowAt.size) {
  const inRange = new Set(revs);
  const outside = [...allowAt].find((rule) => !inRange.has(rule.split(":", 1)[0]));
  if (outside) {
    emit({ gate: "G4", ok: false, target, commits: revs.length, allow, misses: [], exempted: [],
      error: `--allow-at commit is outside the audit range: ${outside}`, at: new Date().toISOString() }, 2);
  }
}

if (revs.length === 0) {
  if (!allowEmpty) {
    emit(
      {
        gate: "G4",
        ok: false,
        target,
        commits: 0,
        allow,
        allow_empty: false,
        misses: [],
        exempted: [],
        error: "empty range: 0 commits matched (check ref order or pass --allow-empty if intentional)",
        at: new Date().toISOString(),
      },
      2
    );
  }
  emit({ gate: "G4", ok: true, target, commits: 0, allow, allow_empty: true, misses: [], exempted: [], at: new Date().toISOString() }, 0);
}

const topLevel = new Set(
  git(["ls-tree", "--name-only", revs[0]])
    .split("\n")
    .filter(Boolean)
    .map((n) => n.replace(/\/$/, ""))
);

const misses = [];
const exempted = [];
for (const rev of revs) {
  const msg = git(["log", "-1", "--format=%B", rev]);
  // message 内显式「只读」声明（reads:<path>）——该 path 本提交不算声称
  const readsDeclared = [];
  for (const m of msg.matchAll(/^reads:\s*(\S+)/gim)) {
    const cleaned = m[1].replace(/^[.\/]+|[.,;:)\"'\]]+$/g, "").replace(/\/+$/, "");
    if (cleaned) readsDeclared.push(cleaned);
  }
  const parents = git(["show", "-s", "--format=%P", rev]).trim().split(/\s+/).filter(Boolean);
  const firstParent = parents[0] || null;
  // 一段提交说明可能并入多个 PR 的说明（合并提交，或像 #416 这样在说明里带上被合分支各
  // 提交的 squash）。只有当说明引用的 PR 号 (#NNN) 对应的合入提交已是本提交第一父的祖先、
  // 且该提交第一父差异含此路径时，才把这条路径判为「已在祖先实现」并记入 exempted
  // （via: ancestor-pr）。本提交自己标题里的 PR 号不参与（它就是本提交）；祖先里找不到
  // 对应提交的 PR 号、以及祖先差异未覆盖的路径，一律照常判。
  const ancestorPrChanged = new Map(); // pr number → Set(changed paths of that PR's commit)
  {
    const ownTitle = git(["log", "-1", "--format=%s", rev]);
    const ownPr = /\(#(\d+)\)\s*$/.exec(ownTitle)?.[1] ?? null;
    // 被带入的 PR 标题形如「* feat(x): … (#412)」或「Merge pull request #412 from …」；
    // 标题里可能带字面 \n，所以按「以 (#NNN) 结尾的片段」切，而不是按整行。
    const cited = new Set(
      [...msg.matchAll(/\(#(\d+)\)(?=\s*(?:\n|$|\*\s|[^\n]*\*\s+\w))/g)]
        .map((m) => m[1])
        .filter((pr) => pr !== ownPr),
    );
    if (cited.size) {
      const history = spawnSync("git", ["log", "--format=%H%x09%s", "--first-parent", "-n", "600", firstParent], { cwd: root, encoding: "utf8" });
      if (history.status === 0) {
        for (const line of history.stdout.split("\n")) {
          const m = /^(\w+)\t[\s\S]*\(#(\d+)\)\s*$/.exec(line);
          if (!m || !cited.has(m[2]) || ancestorPrChanged.has(m[2])) continue;
          const files = git(["diff", "--name-only", "--no-renames", "-z", m[1] + "^", m[1]]).split("\0").filter(Boolean);
          ancestorPrChanged.set(m[2], new Set(files));
        }
      }
    }
  }
  // Compare explicitly against the first parent only (excluding second-parent-only diffs on merges),
  // with --no-renames so both old and new paths of a rename are available for claim matching.
  const stat = firstParent
    ? git(["diff", "--name-only", "--no-renames", "-z", firstParent, rev])
    : git(["diff-tree", "--no-commit-id", "--name-only", "-r", "--no-renames", "--root", "-z", rev]);
  const changed = stat.split("\0").filter(Boolean);
  const changedSet = new Set(changed);
  const existsCache = new Map();
  const pathExistsInCommit = (p) => {
    if (changedSet.has(p)) return true;
    if (existsCache.has(p)) return existsCache.get(p);
    const inRev = spawnSync("git", ["cat-file", "-e", `${rev}:${p}`], { cwd: root, stdio: "ignore" }).status === 0;
    const exists = inRev || (firstParent !== null && spawnSync("git", ["cat-file", "-e", `${firstParent}:${p}`], { cwd: root, stdio: "ignore" }).status === 0);
    existsCache.set(p, exists);
    return exists;
  };
  // 路径样 token：反引号内含 / 的串、裸含 / 且不带空格的词、<path> 形
  const tokens = new Set();
  for (const m of msg.matchAll(/`([^`\n]+)`/g)) {
    const s = m[1].trim();
    if (s.includes("/")) tokens.add(s);
  }
  for (const m of msg.matchAll(/(^|[\s（(【\[；，、：）])\n?([A-Za-z0-9_.\-]+\/[A-Za-z0-9_.\-/]+)/g)) tokens.add(m[2]);
  for (const m of msg.matchAll(/<([A-Za-z0-9_.\-]+(?:\/[A-Za-z0-9_.\-]+)+)>/g)) tokens.add(m[1]);
  const lineSuffixRe = /(?::\d+(?:[:-]\d+)?|#L\d+(?:-L?\d+)?)$/;
  const seenNorms = new Set();
  for (const tok of tokens) {
    // 归一：先剥首尾标点与尾随斜杠；若原始路径本身存在于本提交/第一父提交树中，则优先保留真实路径，
    // 否则再剥反引号内尾随行号/锚点（:42 / :42-50 / :42:5 / #L26-L47）。
    const raw = tok
      .replace(/^[.\/]+|[.,;:)\"'\]]+$/g, "")
      .replace(/\/+$/, "");
    const norm = lineSuffixRe.test(raw) && !pathExistsInCommit(raw)
      ? raw.replace(lineSuffixRe, "").replace(/\/+$/, "")
      : raw;
    if (!norm || norm.length < 3) continue;
    if (seenNorms.has(norm)) continue;
    seenNorms.add(norm);
    // 明显非路径放行过检：纯版本号（0.116.0）、数字/数字（0.92/85、60/60 计分）、
    // 旗标（--batch/--file）、单字符目录段（a/b 试写）
    if (/^v?\d+(\.\d+)+$/.test(norm)) continue;
    if (/^[\d.]+(\/[\d.%]+)+$|^[\d.]+%?$/.test(norm)) continue; // 全数字段（0.92/85、60/60、14/14）
    // 只认「仓内路径样」token：首段必须是仓库顶层实体（目录或文件）——
    // "db/stats/--json"、"init-pg/self-check" 这类引述他文件内容的散文不报。
    const first = norm.split("/")[0];
    if (!topLevel.has(first)) continue;
    if (norm.startsWith("--")) continue;
    const hit = changed.some((f) => f === norm || f.startsWith(norm + "/") || f.startsWith(norm) || norm.startsWith(f + "/"));
    if (hit) continue;
    // 相对路径简称：说明只写了路径尾部（如 tests/x.rs，实际是 rust/yglverify/tests/x.rs）。
    // 仅当本提交第一父差异里恰好有一个文件以 "/"+简称 结尾时才消解；零个或多个候选都不猜。
    if (norm.split("/").length >= 2) {
      const tail = changed.filter((f) => f.endsWith("/" + norm));
      if (tail.length === 1) {
        exempted.push({ commit: rev, short: rev.slice(0, 8), path: norm, via: "suffix", matched: tail[0] });
        continue;
      }
    }
    if (allowAt.has(rev + ":" + norm)) {
      exempted.push({ commit: rev, short: rev.slice(0, 8), path: norm, via: "allow-at", matched: norm });
      continue;
    }
    const allowHit = matchExemption(norm, allow);
    if (allowHit) {
      exempted.push({ commit: rev, short: rev.slice(0, 8), path: norm, via: "allow", matched: allowHit });
      continue;
    }
    const readsHit = matchExemption(norm, readsDeclared);
    if (readsHit) {
      exempted.push({ commit: rev, short: rev.slice(0, 8), path: norm, via: "reads", matched: readsHit });
      continue;
    }
    const carried = carriedByAncestorPr(norm, msg, ancestorPrChanged);
    if (carried) {
      exempted.push({ commit: rev, short: rev.slice(0, 8), path: norm, via: "ancestor-pr", matched: carried });
      continue;
    }
    if (!claimAssertsChange(tok, msg, changed, firstParent, root)) {
      exempted.push({ commit: rev, short: rev.slice(0, 8), path: norm, via: "reference-only", matched: norm });
      continue;
    }
    misses.push({ commit: rev, short: rev.slice(0, 8), path: norm });
  }
}

const payload = {
  gate: "G4",
  ok: misses.length === 0,
  target,
  commits: revs.length,
  allow,
  misses,
  exempted,
  at: new Date().toISOString(),
};
emit(payload, misses.length === 0 ? 0 : 1);
