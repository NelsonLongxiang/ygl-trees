// Repository-local tree contract ledger. Shared by the generator and read-only meta admission check.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const TREE_LEDGER_MANIFEST = "docs/reviews/tree-contract-matrix.json";
export const TREE_LEDGER_REPORT = "docs/reviews/tree-contract-matrix.md";
const contractFiles = [
  TREE_LEDGER_MANIFEST,
  "docs/reviews/verify-tree-run-contract-v1.2.md",
  "docs/validator-charter.md",
  // Tree contract 1.3 is specified in the package README, not in docs/reviews.
  "packages/ops/tools/README.md",
  "skills/ygl-trees-verify/SKILL.md",
];

export interface LedgerTest { file: string; title: string }
interface LedgerRow {
  id: string;
  assertion: string;
  source: string;
  probe: string;
  evidence: string;
  planned?: boolean;
  partial?: boolean;
  tests?: LedgerTest[];
}

const readText = (repo: string, path: string) => readFileSync(join(repo, path), "utf8").replace(/\r\n/g, "\n");
const requiredString = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

export function readTreeContractLedger(repo: string): { rows: LedgerRow[]; digest: string } {
  const manifest = JSON.parse(readText(repo, TREE_LEDGER_MANIFEST));
  if (manifest.ledger_version !== 1 || !Array.isArray(manifest.rows) || !manifest.rows.length) {
    throw new Error("tree contract ledger: expected ledger_version=1 and nonempty rows");
  }
  const ids = new Set<string>();
  const files = new Set(contractFiles);
  for (const row of manifest.rows as LedgerRow[]) {
    if (!row || ![row.id, row.assertion, row.source, row.probe, row.evidence].every(requiredString) || ids.has(row.id)) {
      throw new Error(`tree contract ledger: incomplete or duplicate row ${row?.id ?? "?"}`);
    }
    ids.add(row.id);
    if (row.planned === true) {
      if (row.partial || row.tests !== undefined) throw new Error(`tree contract ledger ${row.id}: planned row has test claims`);
      continue;
    }
    if (!Array.isArray(row.tests) || row.tests.length === 0) throw new Error(`tree contract ledger ${row.id}: missing tests`);
    const refs = new Set<string>();
    for (const test of row.tests) {
      if (!test || !requiredString(test.title) || test.title !== test.title.trim() ||
          !/^packages\/ops\/tools\/tests\/[\w-]+\.spec\.ts$/.test(test.file)) {
        throw new Error(`tree contract ledger ${row.id}: invalid test reference`);
      }
      const key = `${test.file}\0${test.title}`;
      if (refs.has(key)) throw new Error(`tree contract ledger ${row.id}: duplicate test reference ${test.title}`);
      refs.add(key);
      files.add(test.file);
    }
  }
  const hash = createHash("sha256");
  for (const file of [...files].sort()) hash.update(JSON.stringify([file, readText(repo, file)]));
  return { rows: manifest.rows, digest: hash.digest("hex") };
}

export function renderTreeContractLedger(ledger: ReturnType<typeof readTreeContractLedger>): string {
  const status = (row: LedgerRow) => row.planned ? "planned" : row.partial ? "partial" : "green";
  const order = ["green", "partial", "planned"];
  const rows = [...ledger.rows].sort((a, b) => order.indexOf(status(a)) - order.indexOf(status(b)) || a.id.localeCompare(b.id, "en"));
  const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
  const testSummary = (row: LedgerRow) => {
    if (!row.tests) return "—";
    const counts = new Map<string, number>();
    for (const { file } of row.tests) {
      const name = file.split("/").at(-1)!;
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return [...counts].map(([file, count]) => `${file} (${count})`).join("<br>");
  };
  return [
    "---", "name: tree-contract-matrix",
    "description: A1 tree run 契约对照表（机器生成，禁手改）", "kind: 评审", "---", "",
    "# A1 tree run 契约对照表（机器生成）", "",
    `> 契约、清单及所列测试源码摘要 sha256: ${ledger.digest}`,
    "> 生成：`node scripts/tree-contract-matrix.mjs --results <vitest.json> --force`。完整测试结果必须通过全部映射用例才可生成。",
    "> green=映射用例通过；partial=映射用例通过但断言面未全覆盖；planned=尚未交付。门禁拒绝缺失、重名、失败或跳过的映射用例。",
    "> **不得手改本表**。contract:audit 复查实时测试结果及表格，verify meta 静态核对摘要和渲染内容。", "",
    "> 测试列列出文件与映射用例数。逐条完整标题及路径见[台账清单](tree-contract-matrix.json)中对应 ID 的 tests。", "",
    "| # | 断言 | 来源 | 状态 | 测试 | 探针 | 证据 |", "|---|---|---|---|---|---|---|",
    ...rows.map(r => `| ${cell(r.id)} | ${cell(r.assertion)} | ${cell(r.source)} | **${status(r)}** | ${cell(testSummary(r))} | ${cell(r.probe)} | ${cell(r.evidence)} |`),
    "", "## 汇总", "", ...order.map(s => `- ${s}: **${rows.filter(r => status(r) === s).length}**`), "",
  ].join("\n");
}

export function checkTreeContractLedger(repo: string): string[] {
  try {
    const expected = renderTreeContractLedger(readTreeContractLedger(repo));
    return readText(repo, TREE_LEDGER_REPORT) === expected ? [] : ["tree contract ledger: report is stale or modified; run the mapped tests and regenerate it"];
  } catch (e) {
    return [`tree contract ledger: ${e instanceof Error ? e.message : String(e)}`];
  }
}
