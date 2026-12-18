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
 *      - ancestor-pr：说明里原样带入的 PR (#NNN) 段，其标题与祖先真实标题一致，祖先提交的第一父差异含该路径；
 *      - reference-only：豁免措辞**直接指向该路径**——明确说它无改动（diff 0 行 / 0 lines / byte-identical /
 *        no … changes）、只把它当工具或依据提及（regenerated via X / pinned by X / X already blocks）、
 *        或只为它补记校验值（refresh … sha256 for X）。对别的对象说这些话，不连带豁免同句的其他未改路径；
 *        同一 token 多次出现时每次都判，有一次是改动声明就算声明；
 *      - suffix：说明只写了路径尾部简称，且本提交第一父差异里恰好只有一个文件以该简称结尾（零个或多个候选都不猜）。
 *      带行号/锚点的引用（path:99 / path#L1-L5，不论是否加反引号）是对文件具体内容的精确主张：同一路径只要有一次
 *      带行号出现，就在措辞通道之前判为改动声明。只有两类硬证据能先行豁免它——显式豁免（reads / --allow /
 *      --allow-at）和 ancestor-pr（祖先提交确实改过该文件）。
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
 * 路径是否由说明里「原样带入」的某个 PR 已实现。合入提交可能是多父的 merge，也可能是像 #416 那样
 * 单父的 squash——所以不以父提交数做门槛，而以两项可核的证据做门槛：
 *   ① 说明里有一行 "* <标题> (#NNN)" 原样带入了该 PR 的提交标题，且与祖先提交的真实标题一致；
 *   ② 该 PR 的合入提交是本提交第一父的祖先，且其第一父差异含此路径（或其目录前缀）。
 * 伪造一行 (#NNN) 标题对不上真实标题，不豁免。
 */
function carriedByAncestorPr(norm, msg, ancestorPrChanged) {
  if (!ancestorPrChanged.size) return null;
  // 只有「带入段」才可借祖先豁免：说明里须有一行以 "* <标题> (#NNN)" 形式原样带入了该 PR 的提交标题，
  // 且该标题与祖先提交的真实标题一致。伪造一行 "(#NNN)" 标题对不上真实标题，不豁免。
  const carried = new Map();
  for (const line of msg.split("\n")) {
    // 只认「* <标题> (#NNN)」这种原样带入的提交标题行。该行可能被压成单行并带字面 \n（如 #415），
    // 所以标题取「* 」之后、第一个 " (#NNN)" 之前的部分，不重复剥号。
    const m = /^\*\s*(.+?)\s+\(#(\d+)\)/.exec(line);
    if (!m) continue;
    const title = m[1].trim();
    if (title && !carried.has(m[2])) carried.set(m[2], title);
  }
  for (const [pr, title] of carried) {
    const info = ancestorPrChanged.get(pr);
    if (!info) continue;
    const real = String(info.subject || "").replace(/\s*\(#\d+\)\s*$/, "").trim();
    const head = title.slice(0, Math.min(40, title.length));
    if (!head || !real.startsWith(head)) continue;
    const hit = [...info.changed].find((f) => f === norm || f.startsWith(norm + "/") || norm.startsWith(f + "/"));
    if (hit) return "#" + pr + " " + hit;
  }
  return null;
}

/** token 在说明里的每一次出现所在的「段」：以空行分隔，句子可能在段内折行。
 *  返回 [段, 其后的各个段]；后续段用于判断无改动声明之后是否还跟着同一主语的补充。 */
function paragraphsOf(msg, tok) {
  const out = [];
  let from = 0;
  for (;;) {
    const at = msg.indexOf(tok, from);
    if (at < 0) break;
    // 标题行之前没有空行时 lastIndexOf 返回 -1，+2 会切掉首字符；此时段落从 0 开始。
    const pStart = msg.lastIndexOf("\n\n", at - 1) < 0 ? 0 : msg.lastIndexOf("\n\n", at - 1) + 2;
    let pEnd = msg.indexOf("\n\n", at);
    if (pEnd < 0) pEnd = msg.length;
    const para = msg.slice(pStart, pEnd);
    const rest = pEnd < msg.length ? msg.slice(pEnd).split(/\n\n+/).filter((x) => x.length > 0) : [];
    if (!out.some((x) => x[0] === para)) out.push([para, ...rest]);
    from = at + tok.length;
  }
  return out;
}

/** 在一段文字里找出所有被豁免措辞直接指向的路径（含其别名写法）。 */
const LINE_ANCHOR_END_RE = /(?::\d+(?:[:-]\d+)?|#L\d+(?:-L?\d+)?)$/;
const cleanPath = (s) => String(s || "").replace(/^[.\/]+|[.,;:)\"'\]]+$/g, "").replace(/\s+\(#\d+\).*$/, "").replace(/\/+$/, "");

function referencedOnlyPaths(para, followingParagraphs, pathExistsInCommit, pathAbsentInCommit) {
  const named = new Set();
  const flat = para.replace(/[ \t]+/g, " ");
  const add = (s) => { const c = cleanPath(s); if (c) named.add(c); };
  // ① 明确的无改动声明：只豁免语法上紧挨措辞的主语路径（单个路径，或以 " / " 连接的同主语列表，如
  // 「ratchet-baseline.json / docs/plan.md / verify/meta.json 与 master diff 0 行」），绝不跨逗号、and、
  // 括号或中间词连带豁免同句里的其他路径。
  // 谓语之后的检查范围是「同一主语的全部后续」而不只是第一个分句：从谓语起逐句往后看（以 ; ； 。 或换行分句，
  // 空行之后的段落也接续看），每一片都必须是空或白名单补语，直到出现**新主语**（以 Git 可证实的路径开头的分句或列表项）
  // 或右括号闭合为止——新主语另起一条陈述，前一条无改动声明成立。
  // 分句边界只用来区分主语：把例外、转折、只改等话挪到 。/；/换行/下一段之后，仍是同一主语的补充，照样不豁免。
  // 英文句点和逗号不断句（保守偏红）。出现白名单以外的任何词即视为确有改动，不豁免。
  // 单独的 untouched / unchanged 不算证据（易与 "cite untouched path:99" 混淆），只认带明确量词/等同词的谓语。
  const NO_CHANGE_TOKEN = String.raw`(?:\x60[^\x60]+\x60|<?[A-Za-z0-9_.\-]+(?:\/[A-Za-z0-9_.\-]+)*>?)`;
  const NO_CHANGE_SUBJECT = String.raw`(${NO_CHANGE_TOKEN}(?:\s+\/\s+${NO_CHANGE_TOKEN})*)`;
  const NO_CHANGE_PREDICATE = String.raw`(?::\s*(?:diff\s+0\s*行|\b0\s+lines?\b|\bbyte-identical\b|没有改动|无改动)|\s+(?:(?:is|are|stays?|remains?)\s+)?(?:(?:(?:与|和|vs\.?)\s+[^\s,，;；()（）]+\s+)?diff\s+0\s*行|(?:与|和)\s+[^\s,，;；()（）]+\s+(?:完全)?(?:一致|相同)|\b(?:byte-identical|identical\s+to|same\s+as|0\s+lines?)\b|没有改动|无改动))`;
  const NO_CHANGE_RE = new RegExp(NO_CHANGE_SUBJECT + NO_CHANGE_PREDICATE, "gi");
  // 谓语后的补语白名单：空；可选介词（to / with / vs / against）加可选基准（master|base|head|this commit）——
  // 介词或基准任一被谓语先吃掉时（identical to / same as / diff 0 行 vs …）剩下的那一半也认；in this commit/pass；as before。
  // 谓语本身吃掉 to / as 的，补语不得再重复介词（「identical to to master」不是白名单，见 DOUBLED_PREP_RE）。
  // 其余一律按「确有改动」处理（宁可红，不漏判）。
  const ALLOWED_TAIL_RE = /^(?:\s*(?:(?:to|with|vs\.?|against)\s*)?(?:master|base|head|this\s+commit)?\s*|\s*in\s+this\s+(?:commit|pass)\s*|\s*as\s+before\s*)$/i;
  // 介词重复（identical to to master / same as as before）不是任何真实补语形态，显式拒绝，不给白名单留含糊。
  const DOUBLED_PREP_RE = /\b(to|with|vs\.?|against|as)\s+\1\b/i;
  const tailAllowed = (piece) => !DOUBLED_PREP_RE.test(piece) && ALLOWED_TAIL_RE.test(piece);
  const SENTENCE_END_RE = /[;；。]/;
  // 新主语的候选可带列表符号或路径引用标记。路径存在性由本提交及第一父提交树验证。
  // 独立的文件不存在声明也须有 Git 树证据，且整片只陈述不存在。
  const PATH_SHAPED = String.raw`(?:\x60[^\x60]*[\/.][^\x60]*\x60|<?[A-Za-z0-9_.\-]*(?:\/[A-Za-z0-9_.\-]+)+>?|<?[A-Za-z0-9_.\-]+\.[A-Za-z0-9]+>?)`;
  const NEW_SUBJECT_RE = new RegExp(String.raw`^\s*(?:[-*•]|\d+[.)])?\s*(${PATH_SHAPED})(?:\s*[:：,]|\s|$)`);
  /** 把谓语之后的文本（含空行后的后续段落）切成句片段；右括号闭合即止，其后不属于这条声明。 */
  const piecesAfter = (rest, nextParas) => {
    const close = rest.indexOf(")");
    const scope = close >= 0 ? rest.slice(0, close) : rest;
    // 分句界：句末标点、真实换行，以及**字面 \n**（squash 工具会把提交说明压成单行并留下字面的反斜杠 n，如 #415）。
    // 三者同等对待：之后的句子另起，可能是新主语（到此为止），也可能是同一主语的补充（须过白名单）。
    const split = (t) => t.replace(/\\n/g, "\n").split(/(?<=[;；。])|\n/).map((x) => x.replace(/^[;；。\s]+/, "").replace(/\s+$/, "")).filter((x) => x.length > 0);
    const out = split(scope);
    if (close < 0) {
      for (const np of nextParas) {
        const t = np.replace(/[\t]+/g, " ").trim();
        if (!t) continue;
        const c2 = t.indexOf(")");
        out.push(...split(c2 >= 0 ? t.slice(0, c2) : t));
        if (c2 >= 0) break;
      }
    }
    return out;
  };
  for (const m of flat.matchAll(NO_CHANGE_RE)) {
    const rest = flat.slice(m.index + m[0].length);
    const nextParas = followingParagraphs;
    let tailOk = true;
    for (const piece of piecesAfter(rest, nextParas)) {
      // 新主语另起一条陈述：到此为止，前面这条无改动声明成立。
      const subject = NEW_SUBJECT_RE.exec(piece);
      if (subject) {
        const subjectPath = cleanPath(subject[1].replace(/^[`<]|[`>]$/g, ""));
        if (pathExistsInCommit(subjectPath)) break;
        const predicate = piece.slice(subject[0].length).trim();
        if (/^不存在[;；。]?$/.test(predicate) && pathAbsentInCommit(subjectPath)) break;
      }
      // 同一主语的补充：必须本身是空或白名单补语。
      if (!tailAllowed(piece)) { tailOk = false; break; }
    }
    if (!tailOk) continue;
    const parts = m[1].split(/\s+\/\s+/).map((part) => part.replace(/^`|`$/g, ""));
    // 斜杠并列链的每一节都必须是路径形：含 / 的仓内路径，或带扩展名的根文件名（如 ratchet-baseline.json）。
    // 混入 prose 词（rewritten 等）就不构成同一主语链，整链不豁免，不能让链首/链中路径借它过关。
    const isPathShaped = (p) => /^[A-Za-z0-9_.\-\/]+$/.test(p) && (p.includes("/") || /\.[A-Za-z0-9]+$/.test(p));
    if (!parts.every(isPathShaped)) continue;
    for (const p of parts) add(p);
  }
  // ② 「no [unrelated] … changes」：只豁免被 no … changes 夹住的那一个路径样对象。
  for (const m of flat.matchAll(/\bno\s+(?:(?:unrelated|other)\s+)?((?:[\w.\-]+\/)+[\w.\-]+)(?:\s+(?:DDL|schema))?\s+changes?\b/gi)) add(m[1]);
  // ③ 工具/依据提及：「regenerated via X」「pinned by X」「X already blocks」——X 紧跟在 via / by 之后。
  for (const m of flat.matchAll(/\bvia ([A-Za-z0-9_.\-\/]+)/gi)) add(m[1]);
  for (const m of flat.matchAll(/\bpinned by ([A-Za-z0-9_.\-\/]+)/gi)) add(m[1]);
  for (const m of flat.matchAll(/\b((?:[\w.\-]+\/)+[\w.\-]+) already blocks?\b/gi)) add(m[1]);
  // 「(X, pinned by Y …) already blocks」：括号里的 X 是门禁自己的文件，属依据提及。
  for (const m of flat.matchAll(/\(\s*((?:[\w.\-]+\/)+[\w.\-]+)\s*,[^)]{0,200}\)\s*already blocks?\b/gi)) add(m[1]);
  // ④ 校验值补记：「refresh … sha256 for X」——只豁免 for 后面的那一个。
  // 「refresh … sha256 for X」：只豁免 for 后面的那一个；中间允许出现别的路径（如 verify/meta.json），但不跨越句号。
  for (const m of flat.matchAll(/\brefresh\b[^。\n]*?\bsha-?256\b[^。\n]*?\bfor ((?:[\w.\-]+\/)+[\w.\-]+)/gi)) add(m[1]);
  return named;
}

/**
 * 这一段话是不是在「声称本提交改了该路径」？只有当豁免措辞直接指向**这个路径**时才算不算声明：
 *   ① 明确说它无改动（diff 0 行 / byte-identical / no … changes）——且这句话之后没有跟着同一主语的例外、转折或「只改…」；
 *   ② 只把它当工具或依据提及（regenerated via X / X already blocks / pinned by X）；
 *   ③ 只为它补记校验值（refresh … sha256 for X）。
 * 同一段里对别的对象说这些话，不连带豁免本路径。同一 token 多次出现时每次都判，有一次是改动声明就算声明。
 * 无法判定时按改动声明处理（宁可红）。
 */
function claimAssertsChange(tok, msg, pathExistsInCommit, pathAbsentInCommit) {
  // 带行号/锚点的引用（path:99 / path#L1-L5 / path:12:5）是对该文件具体内容的精确主张，与「整文件没改」
  // 的声明不是一回事：即便同句写了 untouched，也照常判。必须在 cleanPath 剥行号之前判定，
  // 所以不带反引号的 path:99 同样受守卫（既有红形态，不许弱化）。
  if (LINE_ANCHOR_END_RE.test(tok.trim().replace(/[.,;:)"'\]]+$/, ""))) return true;
  tok = cleanPath(tok);
  for (const [para, ...followingParagraphs] of paragraphsOf(msg, tok)) {
    if (!referencedOnlyPaths(para, followingParagraphs, pathExistsInCommit, pathAbsentInCommit).has(tok)) return true;
  }
  return false;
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
  // 提交的 squash）。只有带入段标题与祖先真实标题一致、且祖先差异含此路径时，才判为
  // 「已在祖先实现」并记入 exempted（via: ancestor-pr）。本提交自己标题里的 PR 号不参与
  // （它就是本提交）；祖先里找不到对应提交的 PR 号、标题对不上、以及祖先差异未覆盖的路径，一律照常判。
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
          ancestorPrChanged.set(m[2], { changed: new Set(files), subject: m[1] && git(["log", "-1", "--format=%s", m[1]]) });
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
  // 独立的不存在声明须指向仓内文件，且两侧 Git 树均可成功查询并证实文件缺席。
  const pathAbsentInCommit = (p) => {
    if (!firstParent || !/^(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]+$/.test(p)) return false;
    const parent = p.slice(0, p.lastIndexOf("/"));
    try {
      return [rev, firstParent].every((tree) =>
        git(["cat-file", "-t", `${tree}:${parent}`]).trim() === "tree" &&
        git(["ls-tree", "-z", "--full-tree", tree, "--", p]) === ""
      );
    } catch {
      return false;
    }
  };
  // 路径样 token：反引号内含 / 的串、裸含 / 且不带空格的词、<path> 形
  const tokens = new Set();
  for (const m of msg.matchAll(/`([^`\n]+)`/g)) {
    const s = m[1].trim();
    if (s.includes("/")) tokens.add(s);
  }
  // 裸路径 token 要把尾部的行号/锚点（:99 / :12:5 / #L1-L5）一并收入，否则行号在抽取阶段就丢了，
  // 后面的行号守卫永远看不到（#534 评审 3b）。行号本身在下方规范化时再剥，并登记 lineAnchored。
  for (const m of msg.matchAll(/(^|[\s（(【\[；，、：）])\n?([A-Za-z0-9_.\-]+\/[A-Za-z0-9_.\-/]+(?::\d+(?:[:-]\d+)?|#L\d+(?:-L?\d+)?)?)/g)) tokens.add(m[2]);
  for (const m of msg.matchAll(/<([A-Za-z0-9_.\-]+(?:\/[A-Za-z0-9_.\-]+)+)>/g)) tokens.add(m[1]);
  const lineSuffixRe = LINE_ANCHOR_END_RE;
  // 带行号/锚点的引用是对文件具体内容的精确主张。必须在去重循环之前先扫一遍全部 token：
  // 同一路径可能既以不带行号的形式出现（被豁免措辞覆盖），又以 X:99 的形式出现；
  // 只要它有一次带行号，整条路径就按改动声明处理，任何豁免通道都不放行。
  const lineAnchored = new Set();
  const anchorExists = (p) => spawnSync("git", ["cat-file", "-e", rev + ":" + p], { cwd: root, stdio: "ignore" }).status === 0
    || (firstParent !== null && spawnSync("git", ["cat-file", "-e", firstParent + ":" + p], { cwd: root, stdio: "ignore" }).status === 0);
  for (const t of tokens) {
    const rawT = t.replace(/^[.\/]+|[.,;:)"'\]]+$/g, "").replace(/\/+$/, "");
    if (!lineSuffixRe.test(rawT) || anchorExists(rawT)) continue;
    lineAnchored.add(rawT.replace(lineSuffixRe, "").replace(/\/+$/, ""));
  }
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
    // 带行号/锚点的路径默认按改动声明处理，但先看下面的硬证据通道（显式豁免、祖先 PR 已实现）。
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
    // 带行号/锚点的引用是对文件具体内容的精确主张：没有任何硬证据通道豁免它时，直接判为改动声明，
    // 不再进入 reference-only / suffix 这类措辞通道。
    if (lineAnchored.has(norm)) {
      misses.push({ commit: rev, short: rev.slice(0, 8), path: norm });
      continue;
    }
    if (!claimAssertsChange(tok, msg, pathExistsInCommit, pathAbsentInCommit)) {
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
