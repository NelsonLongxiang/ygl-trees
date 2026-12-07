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
 * rc：0 登记齐 + 无空证；1 有空证或缺件；2 用法错误。
 */
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DOC = join(ROOT, "docs", "reviews", "real-calls.md");
const asJson = process.argv.includes("--json");
const check = process.argv.includes("--check") || process.argv.length === 2;

if (!check) {
  console.error("usage: node scripts/real-calls.mjs [--check] [--json]");
  process.exit(2);
}
if (!existsSync(DOC)) {
  const msg = `real-calls: registry missing at ${DOC}`;
  if (asJson) console.log(JSON.stringify({ gate: "G3", ok: false, error: msg }));
  else console.error(msg);
  process.exit(1);
}

const text = readFileSync(DOC, "utf8");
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
const ok = findings.length === 0;
if (asJson) {
  console.log(JSON.stringify({ gate: "G3", ok, registered, findings }, null, 1));
} else {
  for (const f of findings) console.error(`  ✗ [${f.kind}] ${f.section} — ${f.detail}`);
  console.log(`  ~ registered judgements      ${registered}`);
  console.log(`real-calls: ${ok ? "every registered judgement carries a round trip (G3)" : `${findings.length} finding(s) — G3 not satisfied`}`);
}
process.exit(ok ? 0 : 1);