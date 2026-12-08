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
 * rc：0 登记齐 + 无空证；1 有空证/缺件/登记不足；2 用法错误。
 *
 * 用法：
 *   node scripts/real-calls.mjs [--check] [--json] [--file <path>] [--record <path>]
 *                               [--require-registered | --min-registered <N>]
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCHEMA = "ygl.g3.real-calls.v1";
const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const DEFAULT_DOC = join(ROOT, "docs", "reviews", "real-calls.md");
const USAGE =
  "usage: node scripts/real-calls.mjs [--check] [--json] [--file <path>] [--record <path>] [--require-registered | --min-registered <N>]";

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
    if (a.startsWith("-")) usage(`unknown flag: ${a}`);
    usage(`unexpected positional argument: ${a}`);
  }
  if (opts.requireRegistered && opts.minRegistered !== null) {
    usage("cannot combine --require-registered with --min-registered");
  }
  return {
    asJson: opts.asJson,
    docPath: opts.file ?? DEFAULT_DOC,
    recordPath: opts.record,
    minRegistered: opts.requireRegistered ? 1 : (opts.minRegistered ?? 0),
  };
}

function displayRegistryPath(absPath) {
  const rel = relative(ROOT, absPath);
  if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return rel.replace(/\\/g, "/");
  return absPath.replace(/\\/g, "/");
}

function writeAtomicJson(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  renameSync(tmp, filePath);
}

const opts = parseArgs(process.argv.slice(2));
const DOC = opts.docPath;
const recordedAt = new Date().toISOString();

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
    error: msg,
    findings: [{ section: "(registry)", kind: "missing-registry", detail: msg }],
  };
  if (opts.recordPath) writeAtomicJson(opts.recordPath, receipt);
  if (opts.asJson) console.log(JSON.stringify(receipt, null, 1));
  else console.error(msg);
  process.exit(1);
}

const rawBuf = readFileSync(DOC);
const registrySha256 = createHash("sha256").update(rawBuf).digest("hex");
const text = rawBuf.toString("utf8");
// 登记条目以 `### ` 开头；模板/示例节（含「例：」「示例」）不计入判据，但也不允许它们冒充已登记判据。
const sections = text.split(/^### /m).slice(1).map((s) => ({
  title: (s.split("\n")[0] || "").trim(),
  body: s,
}));

const FIELDS = ["判据", "工具", "往返", "rc", "反证"];
const findings = [];
// 只把「以 例/示例 开头」的节当示范；不能用宽匹配，否则「反例：…」会被当成示例放行（本片首版即栽在此）。
const isExample = (t) => /^(例|示例)[:：]?/.test(t);

for (const sec of sections) {
  if (isExample(sec.title)) continue; // 示例不参与判红，也不计为已登记
  const missing = FIELDS.filter((f) => !new RegExp(`\\*\\*${f}\\*\\*`).test(sec.body));
  if (missing.length) findings.push({ section: sec.title, kind: "missing-fields", detail: missing.join("/") });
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
}

const registered = sections.filter((s) => !isExample(s.title)).length;
if (registered < opts.minRegistered) {
  findings.push({
    section: "(registry)",
    kind: "insufficient-registered",
    detail: `registered ${registered} < required ${opts.minRegistered}`,
  });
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
  findings,
};
if (opts.recordPath) writeAtomicJson(opts.recordPath, receipt);
if (opts.asJson) {
  console.log(JSON.stringify(receipt, null, 1));
} else {
  for (const f of findings) console.error(`  ✗ [${f.kind}] ${f.section} — ${f.detail}`);
  console.log(`  ~ registered judgements      ${registered}`);
  if (opts.recordPath) console.log(`  ~ receipt                    ${opts.recordPath}`);
  console.log(`real-calls: ${ok ? "every registered judgement carries a round trip (G3)" : `${findings.length} finding(s) — G3 not satisfied`}`);
}
process.exit(ok ? 0 : 1);
