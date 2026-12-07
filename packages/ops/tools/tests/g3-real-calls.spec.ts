/** #96 G3 真调用门落地的对照测试：登记表 + 校验器的区分性。
 * 钉住的行为：只写 tools/list 充数 / 缺栏位 / 反证写「无」→ 判红；五件齐的条目 → 判绿。
 * 变异对照见 docs/reviews/mutation-pins.md 钉 4。
 */
import { describe, it, expect, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";

const REPO = resolve(__dirname, "../../../..");
const NODE = process.execPath;
const DOC = join(REPO, "docs", "reviews", "real-calls.md");
// 原生退出码：不接管道（管道后取到的是 head/grep 的码）
const run = () => spawnSync(NODE, ["scripts/real-calls.mjs"], { encoding: "utf8", timeout: 60_000, cwd: REPO });
const original = readFileSync(DOC, "utf8");
let scratch: string | undefined;
// 单条反例只许触发它自己那一类：比对完整的 kind 列表，别的检查不能替它判红
function kinds() {
  const r = spawnSync(NODE, ["scripts/real-calls.mjs", "--check", "--json"], { encoding: "utf8", timeout: 60_000, cwd: REPO });
  expect(r.status, String(r.stderr)).toBe(1);
  return (JSON.parse(String(r.stdout)).findings as { kind: string }[]).map((f) => f.kind);
}
const entry = (title: string, roundTrip: string, disproof: string) =>
  ["", `### 反例：${title}`, "", "- **判据**：工具返回请求的项目。", "- **工具**：mcp__ygl__trees {domain:\"agent\",action:\"brief\"}",
    `- **往返**：${roundTrip}`, "- **rc**：0", `- **反证**：${disproof}`, ""].join("\n");

function withDoc(body: string) {
  writeFileSync(DOC, original + "\n" + body);
}

afterEach(() => {
  writeFileSync(DOC, original);
  if (scratch !== undefined) { rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); scratch = undefined; }
});

describe("#96 G3 real-calls", () => {
  it("baseline: registry parses and no registered judgement is hollow → rc0", () => {
    const r = run();
    expect(r.status, String(r.stderr)).toBe(0);
    expect(String(r.stdout)).toMatch(/registered judgements/);
  });

  it("rejects a judgement that offers tools/list as its round trip → only tool-list-only", () => {
    withDoc(entry("只列工具", "tools/list 里有它。", "若调用时报未知工具则不成立。"));
    expect(kinds()).toEqual(["tool-list-only"]);
  });

  it("rejects a judgement whose disproof says none → only unfalsifiable", () => {
    withDoc(entry("反证写无", "返回 {\"current_project\":\"demo\"}。", "无"));
    expect(kinds()).toEqual(["unfalsifiable"]);
  });

  it("rejects hedged wording in place of a response → only hedged", () => {
    withDoc(entry("凭记忆转述", "按文档会返回所请求的项目。", "若返回别的项目则不成立。"));
    expect(kinds()).toEqual(["hedged"]);
  });

  it("rejects a judgement missing required fields → rc1", () => {
    withDoc(["", "### 反例：只有判据", "", "- **判据**：某工具能跑。", ""].join("\n"));
    const r = run();
    expect(r.status).toBe(1);
    expect(String(r.stderr)).toMatch(/missing-fields/);
  });

  // 这一条必须**只**触发 bad-rc：其余四件写全、无反证/含糊措辞，
  // 否则别的 finding 会把它掩盖——本片首版正是因此让「删掉 rc 检查」的变异存活（mutation-pins 钉 4 记下）。
  it("rejects an rc taken through a pipe (non-numeric) → rc1, and only bad-rc fires", () => {
    withDoc(["", "### 反例：rc 取自管道", "", "- **判据**：命令退出码为 0。", "- **工具**：node scripts/x.mjs 真实调用一次并读取返回值。",
      "- **往返**：返回 {\"ok\":true}，字段与请求一致，此处为原文摘录的占位说明。", "- **rc**：head 的退出码 0",
      "- **反证**：若返回 ok 为 false 则不成立。", ""].join("\n"));
    const r = run();
    expect(r.status).toBe(1);
    expect(String(r.stderr)).toMatch(/bad-rc/);
    expect(String(r.stderr)).not.toMatch(/hedged/);
  });

  it("accepts a complete judgement (five fields, real round trip, falsifiable) → rc0", () => {
    withDoc(["", "### 正例：一次真实往返", "", "- **判据**：brief 返回请求的项目。", "- **工具**：mcp__ygl__trees {domain:\"agent\",action:\"brief\"}",
      "- **往返**：返回 {\"current_project\":\"team-SupperAgent--基础设施组\"}。", "- **rc**：0", "- **反证**：若 current_project 与请求不符即不成立。", ""].join("\n"));
    const r = run();
    expect(r.status, String(r.stderr)).toBe(0);
  });
});