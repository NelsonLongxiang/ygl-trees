#!/usr/bin/env node
/**
 * G3 真调用门（roadmap #96 条目 G3）——把「工具/MCP 类判据必须有真实往返」从评审口头确认
 * 变成可机械校验的登记：逐节核对五件（判据/工具/往返/rc/反证），缺件即红。
 *
 * 判据来源：docs/release.md:68「工具/MCP 类判据必须有一次真实往返——tools/list 里出现不算证明」；
 * docs/roadmap.md:33 同义。登记表：docs/reviews/real-calls.md。
 *
 * 本脚本只校验**登记的形状与自洽**，不代跑工具、不判断业务对错——
 * 它拦的是「拿 tools/list 或凭记忆转述充数」这类空证，不是替代发布席的真实往返。
 * rc：0 登记齐 + 无空证；1 有空证/缺件/空字段/登记不足/未绑定候选提交；2 用法错误。
 *
 * 用法：
 *   node scripts/real-calls.mjs [--check] [--json] [--file <path>] [--record <path>]
 *                               [--require-registered | --min-registered <N>] [--commit <40-hex-sha>]
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCHEMA = "ygl.g3.real-calls.v1";
const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const DEFAULT_DOC = join(ROOT, "docs", "reviews", "real-calls.md");
const USAGE =
  "usage: node scripts/real-calls.mjs [--check] [--json] [--file <path>] [--record <path>] [--require-registered | --min-registered <N>] [--commit <40-hex-sha>]";

function usage(msg) {
  if (msg) console.error(`real-calls: ${msg}`);
  console.error(USAGE);
  process.exit(2);
}

function parseArgs(argv) {
  const opts = {
    asJson: false,
    file: null,
    record: null,
    minRegistered: null,
    requireRegistered: false,
    commit: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check") continue;
    if (a === "--json") {
      opts.asJson = true;
      continue;
    }
    if (a === "--require-registered") {
      if (opts.requireRegistered) usage("duplicate --require-registered");
      opts.requireRegistered = true;
      continue;
    }
    if (a === "--file") {
      const val = argv[++i];
      if (opts.file !== null || !val || val.startsWith("-")) usage("--file requires a single path");
      opts.file = resolve(val);
      continue;
    }
    if (a === "--record") {
      const val = argv[++i];
      if (opts.record !== null || !val || val.startsWith("-")) usage("--record requires a single path");
      opts.record = resolve(val);
      continue;
    }
    if (a === "--min-registered") {
      const val = argv[++i];
      if (opts.minRegistered !== null || !val || !/^[0-9]+$/.test(val)) {
        usage("--min-registered requires a non-negative integer");
      }
      opts.minRegistered = Number(val);
      continue;
    }
    if (a === "--commit") {
      const val = argv[++i];
      if (opts.commit !== null || !val || !/^[0-9a-f]{40}$/i.test(val)) {
        usage("--commit requires a full 40-hex commit SHA");
      }
      opts.commit = val.toLowerCase();
      continue;
    }
    if (a.startsWith("-")) usage(`unknown flag: ${a}`);
    usage(`unexpected positional argument: ${a}`);
  }
  if (opts.requireRegistered && opts.minRegistered !== null) {
    usage("cannot combine --require-registered with --min-registered");
  }
  if (opts.commit !== null && opts.minRegistered === 0) {
    usage("--min-registered must be >= 1 when combined with --commit");
  }
  return {
    asJson: opts.asJson,
    docPath: opts.file ?? DEFAULT_DOC,
    recordPath: opts.record,
    minRegistered: opts.requireRegistered ? 1 : (opts.minRegistered ?? 0),
    commit: opts.commit,
  };
}

function canonicalPath(p) {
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
    return join(realpathSync(cur), ...tailParts);
  } catch {
    return abs;
  }
}

function isSameFilePath(a, b) {
  if (canonicalPath(a) === canonicalPath(b)) return true;
  try {
    const sa = statSync(a);
    const sb = statSync(b);
    if (sa.dev && sb.dev && sa.ino && sb.ino && sa.dev === sb.dev && sa.ino === sb.ino) return true;
  } catch {}
  return false;
}

function displayRegistryPath(absPath) {
  const rel = relative(ROOT, absPath);
  if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return rel.replace(/\\/g, "/");
  return absPath.replace(/\\/g, "/");
}

function writeAtomicJson(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 10)}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
    renameSync(tmp, filePath);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

function writeOrInvalidateReceipt(recordPath, receipt) {
  try {
    writeAtomicJson(recordPath, receipt);
  } catch (err) {
    try {
      if (existsSync(recordPath) && statSync(recordPath).isFile()) {
        const invalidated = { ...receipt, ok: false, record_error: String(err?.message || err) };
        try {
          writeFileSync(recordPath, JSON.stringify(invalidated, null, 2) + "\n", "utf8");
        } catch {
          try { rmSync(recordPath, { force: true }); } catch {}
        }
      }
    } catch {}
    throw err;
  }
}

function stripCommentsFromLine(line, inComment) {
  let out = "";
  let i = 0;
  let activeComment = inComment;
  while (i < line.length) {
    if (!activeComment) {
      if (line[i] === "`") {
        let ticks = 1;
        while (line[i + ticks] === "`") ticks++;
        const close = line.indexOf("`".repeat(ticks), i + ticks);
        if (close !== -1) {
          out += line.slice(i, close + ticks);
          i = close + ticks;
          continue;
        }
        out += line.slice(i, i + ticks);
        i += ticks;
        continue;
      }
      if (line.startsWith("<!--", i)) {
        activeComment = true;
        out += " ";
        i += 4;
        continue;
      }
      out += line[i];
      i++;
    } else {
      const close = line.indexOf("-->", i);
      if (close === -1) break;
      activeComment = false;
      out += " ";
      i = close + 3;
    }
  }
  return { text: out, inComment: activeComment };
}

function scanMarkdownStructure(md) {
  const lines = md.split(/\r?\n/);
  const headingActive = [];
  const sectionActiveText = [];
  let currentSection = -1;
  let fence = null;
  let inComment = false;
  for (const line of lines) {
    if (!inComment) {
      const fm = /^(\s*)(`{3,}|~{3,})/.exec(line);
      if (fm) {
        const ch = fm[2][0];
        if (!fence) {
          fence = { ch, len: fm[2].length };
          continue;
        }
        if (fence.ch === ch && fm[2].length >= fence.len && /^\s*$/.test(line.slice(fm[0].length))) {
          fence = null;
          continue;
        }
      }
    }
    if (fence) {
      if (line.startsWith("### ")) {
        headingActive.push(false);
        sectionActiveText.push("");
        currentSection = headingActive.length - 1;
      }
      continue;
    }
    if (line.startsWith("### ")) {
      headingActive.push(!inComment);
      sectionActiveText.push("");
      currentSection = headingActive.length - 1;
    }
    const cleaned = stripCommentsFromLine(line, inComment);
    inComment = cleaned.inComment;
    if (currentSection >= 0 && headingActive[currentSection] && cleaned.text) {
      sectionActiveText[currentSection] += cleaned.text + "\n";
    }
  }
  return { headingActive, sectionActiveText, unclosedFence: fence !== null, unclosedComment: inComment };
}

const VALUE_FIELDS = ["判据", "工具", "往返", "反证"];
const FIELD_LINE_RE = /^\s*(?:[-*+]\s+)?\*\*(判据|工具|往返|rc|反证)\*\*/;

function hasFieldValue(sectionBody, fieldName) {
  const lines = sectionBody.split(/\r?\n/);
  const marker = `**${fieldName}**`;
  let idx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].includes(marker)) {
      idx = i;
      break;
    }
  }
  if (idx === -1) return false;
  let commentState = false;
  const firstAfter = lines[idx].slice(lines[idx].indexOf(marker) + marker.length);
  const cleanedFirst = stripCommentsFromLine(firstAfter, commentState);
  commentState = cleanedFirst.inComment;
  const inlineVal = cleanedFirst.text.replace(/^[\s:：]+/, "").trim();
  if (inlineVal.length > 0) return true;
  for (let i = idx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (FIELD_LINE_RE.test(line) || /^#{1,6}\s/.test(line)) break;
    if (/^\s*(`{3,}|~{3,})/.test(line)) continue;
    const cleaned = stripCommentsFromLine(line, commentState);
    commentState = cleaned.inComment;
    if (cleaned.text.trim().length > 0) return true;
  }
  return false;
}

const opts = parseArgs(process.argv.slice(2));
const DOC = opts.docPath;
if (opts.recordPath && isSameFilePath(opts.recordPath, DOC)) {
  usage("--record path must not point to the registry file itself");
}
const recordedAt = new Date().toISOString();

function emitAndExit(receipt, exitCode, humanFn) {
  let code = exitCode;
  if (opts.recordPath) {
    try {
      writeOrInvalidateReceipt(opts.recordPath, receipt);
    } catch (err) {
      receipt.ok = false;
      receipt.record_error = String(err?.message || err);
      code = 1;
    }
  }
  if (opts.asJson) {
    console.log(JSON.stringify(receipt, null, 1));
  } else {
    humanFn(receipt);
    if (receipt.record_error) console.error(`real-calls: failed to write receipt ${opts.recordPath}: ${receipt.record_error}`);
  }
  process.exit(code);
}

if (!existsSync(DOC)) {
  const msg = `real-calls: registry missing at ${DOC}`;
  const receipt = {
    schema: SCHEMA,
    gate: "G3",
    recorded_at: recordedAt,
    registry_path: displayRegistryPath(DOC),
    registry_sha256: null,
    ok: false,
    registered: 0,
    min_registered: opts.minRegistered,
    ...(opts.commit !== null ? { commit: opts.commit, commit_matched: 0 } : {}),
    error: msg,
    findings: [{ section: "(registry)", kind: "missing-registry", detail: msg }],
  };
  emitAndExit(receipt, 1, () => console.error(msg));
}

let rawBuf;
try {
  rawBuf = readFileSync(DOC);
} catch (err) {
  const msg = `real-calls: failed to read registry at ${DOC}: ${String(err?.message || err)}`;
  const receipt = {
    schema: SCHEMA,
    gate: "G3",
    recorded_at: recordedAt,
    registry_path: displayRegistryPath(DOC),
    registry_sha256: null,
    ok: false,
    registered: 0,
    min_registered: opts.minRegistered,
    ...(opts.commit !== null ? { commit: opts.commit, commit_matched: 0 } : {}),
    error: msg,
    findings: [{ section: "(registry)", kind: "unreadable-registry", detail: msg }],
  };
  emitAndExit(receipt, 1, () => console.error(msg));
}
const registrySha256 = createHash("sha256").update(rawBuf).digest("hex");
const text = rawBuf.toString("utf8");
const structure = scanMarkdownStructure(text);
// 登记条目以 `### ` 开头；模板/示例节（含「例：」「示例」）不计入判据，但也不允许它们冒充已登记判据。
const sections = text.split(/^### /m).slice(1).map((s) => ({
  title: (s.split("\n")[0] || "").trim(),
  body: s,
}));

const FIELDS = ["判据", "工具", "往返", "rc", "反证"];
const findings = [];
if (structure.unclosedFence) {
  findings.push({ section: "(registry)", kind: "unclosed-fence", detail: "unclosed fenced code block in registry" });
}
if (structure.unclosedComment) {
  findings.push({ section: "(registry)", kind: "unclosed-comment", detail: "unclosed HTML comment in registry" });
}
// 只把「以 例/示例 开头」的节当示范；不能用宽匹配，否则「反例：…」会被当成示例放行（本片首版即栽在此）。
const isExample = (t) => /^(例|示例)[:：]?/.test(t);

const sectionFindings = new Array(sections.length).fill(0);

for (let idx = 0; idx < sections.length; idx++) {
  const sec = sections[idx];
  if (isExample(sec.title)) continue; // 示例不参与判红，也不计为已登记
  const before = findings.length;
  const missing = FIELDS.filter((f) => !new RegExp(`\\*\\*${f}\\*\\*`).test(sec.body));
  if (missing.length) findings.push({ section: sec.title, kind: "missing-fields", detail: missing.join("/") });
  const empty = VALUE_FIELDS.filter((f) => !missing.includes(f) && !hasFieldValue(sec.body, f));
  if (empty.length) findings.push({ section: sec.title, kind: "empty-fields", detail: empty.join("/") });
  // 空证：只列 tools/list 或以「应该/大概/按文档」代替实返
  if (/tools\/list/i.test(sec.body) && !/往返\*\*[:：]?\s*\S{20,}/.test(sec.body))
    findings.push({ section: sec.title, kind: "tool-list-only", detail: "tools/list listed without a real round trip" });
  if (/(应该|大概|按文档|按预期)/.test(sec.body)) findings.push({ section: sec.title, kind: "hedged", detail: "hedging wording stands in for a real response" });
  // 反证栏写「无」= 不可证伪
  const disproof = /\*\*反证\*\*[:：]?\s*([^\n]*)/.exec(sec.body);
  if (disproof && /^(无|none|n\/a)[。.]?\s*$/i.test((disproof[1] || "").trim()))
    findings.push({ section: sec.title, kind: "unfalsifiable", detail: "反证 not stated" });
  // rc 栏必须是裸数字（管道取码会得到别的命令的码）
  const rc = /\*\*rc\*\*[:：]?\s*([^\n]*)/.exec(sec.body);
  if (rc && !/^\s*[0-9]+\b/.test(rc[1] || "")) findings.push({ section: sec.title, kind: "bad-rc", detail: `rc must start with a bare number, got: ${(rc[1] || "").trim().slice(0, 40)}` });
  sectionFindings[idx] = findings.length - before;
}

const registered = sections.filter((s, idx) => !isExample(s.title) && structure.headingActive[idx]).length;
if (registered < opts.minRegistered) {
  findings.push({
    section: "(registry)",
    kind: "insufficient-registered",
    detail: `registered ${registered} < required ${opts.minRegistered}`,
  });
}

let commitMatched = null;
if (opts.commit !== null) {
  const commitRe = new RegExp(`(?<![0-9a-f])${opts.commit}(?![0-9a-f])`, "i");
  commitMatched = sections.filter(
    (s, idx) =>
      !isExample(s.title) &&
      structure.headingActive[idx] &&
      sectionFindings[idx] === 0 &&
      commitRe.test(structure.sectionActiveText[idx] || "")
  ).length;
  const minForCommit = Math.max(1, opts.minRegistered);
  if (commitMatched < minForCommit) {
    findings.push({
      section: "(registry)",
      kind: "unmatched-commit",
      detail: `matched ${commitMatched} valid active judgement(s) for commit ${opts.commit} < required ${minForCommit}`,
    });
  }
}

const ok = findings.length === 0;
const receipt = {
  schema: SCHEMA,
  gate: "G3",
  recorded_at: recordedAt,
  registry_path: displayRegistryPath(DOC),
  registry_sha256: registrySha256,
  ok,
  registered,
  min_registered: opts.minRegistered,
  ...(opts.commit !== null ? { commit: opts.commit, commit_matched: commitMatched } : {}),
  findings,
};
emitAndExit(receipt, ok ? 0 : 1, (r) => {
  for (const f of r.findings) console.error(`  ✗ [${f.kind}] ${f.section} — ${f.detail}`);
  console.log(`  ~ registered judgements      ${r.registered}`);
  if (opts.commit !== null) {
    console.log(`  ~ commit matched (${opts.commit.slice(0, 8)})  ${r.commit_matched}/${Math.max(1, opts.minRegistered)}`);
  }
  if (opts.recordPath && !r.record_error) console.log(`  ~ receipt                    ${opts.recordPath}`);
  console.log(`real-calls: ${r.ok ? "every registered judgement carries a round trip (G3)" : `${r.findings.length} finding(s) — G3 not satisfied`}`);
});
