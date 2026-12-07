/**
 * #75 计数写入端（scripts/readme-count.mjs）的测试。
 *
 * 校验端有两层保护（count-gate.spec.ts 钉门槛语义、readme-count-diagnostics.spec.ts 钉诊断行为），
 * 写入端此前一层都没有——这正是它带着「npx + 管道收全量输出」这个会挂住的结构活到现在的原因。
 *
 * 沿用同一套手法：只替换 vitest 生产者，取数、写回、失败点名都是生产代码。
 */
import { describe, expect, it, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const ROOT = process.cwd();
const SCRIPT = join(ROOT, "scripts", "readme-count.mjs");

let home: string | undefined;
afterEach(() => {
  if (home !== undefined) { rmSync(home, { recursive: true, force: true }); home = undefined; }
});

function run(readme: string, producer: string, isolated = false) {
  home = isolated
    ? mkdtempSync(join(tmpdir(), "readme-count-writer-bare-"))
    : mkdtempSync(join(ROOT, "tmp/readme-count-writer-"));
  mkdirSync(join(home, "tmp"), { recursive: true });
  writeFileSync(join(home, "README.md"), readme, "utf8");
  const fake = join(home, "fake-vitest.mjs");
  writeFileSync(fake, producer, "utf8");
  const r = spawnSync(process.execPath, [SCRIPT], {
    cwd: home,
    env: { ...process.env, README_COUNT_VITEST_ENTRY: fake },
    encoding: "utf8",
    timeout: 30_000,
  });
  return { ...r, readme: readFileSync(join(home, "README.md"), "utf8") };
}

describe("#75 计数写入端", () => {
  it("从汇总行取 total（含 skip）并写回 README", () => {
    const r = run("前 vitest 1 例 后\n", 'console.log("      Tests  983 passed | 1 skipped (984)");');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.readme).toContain("vitest 984 例");
    expect(r.stdout).toContain("1 → 984");
  });

  it("数字没变时也报出来（能区分「跑完了没变」与「没跑起来」）", () => {
    const r = run("vitest 984 例\n", 'console.log("      Tests  983 passed | 1 skipped (984)");');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.readme).toBe("vitest 984 例\n");
    expect(r.stdout).toContain("unchanged");
  });

  it("取不到汇总行时非零退出、README 不动、并点名日志", () => {
    const before = "vitest 2665 例\n";
    const r = run(before, 'console.log("nothing useful here");');
    expect(r.status).toBe(1);
    expect(r.readme).toBe(before);
    expect(r.stderr).toContain("cannot find the vitest summary line");
    expect(r.stderr).toContain("完整输出：");
  });

  it("汇总行在但取不到 total 时点名那一行，README 不动", () => {
    const before = "vitest 2665 例\n";
    const r = run(before, 'console.log("      Tests  12 passed");');
    expect(r.status).toBe(1);
    expect(r.readme).toBe(before);
    expect(r.stderr).toContain("cannot extract the test total");
  });

  it("README 没有锚点时拒绝改写（不静默追加）", () => {
    const before = "# 没有计数锚的 README\n";
    const r = run(before, 'console.log("      Tests  9 passed (9)");');
    expect(r.status).toBe(1);
    expect(r.readme).toBe(before);
    expect(r.stderr).toContain("anchor");
  });

  it("把基底写进输出：这个数对应哪个 commit", () => {
    const r = run("vitest 1 例\n", 'console.log("      Tests  983 passed | 1 skipped (984)");');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    // 测试目录开在仓库里，git 会向上解析到本仓，所以这里能读到真实 HEAD。
    // 断言「读到的就是本仓 HEAD」而不是只匹配形状——否则把基底换成常量占位也能过。
    const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).stdout.trim().slice(0, 8);
    expect(head).toMatch(/^[0-9a-f]{8}$/);
    expect(r.stdout).toContain("readme-count: base ");
    expect(r.stdout).toContain("@" + head);
    expect(r.stdout).toContain("readme-count: 1 → 984");
    expect(r.stdout).toContain("@" + head);
  });

  it("不在 git 仓库里时安全回落，不中断计数", () => {
    // describeBase 不能因为 git 不可用就让整个脚本失败：计数本身与 git 无关。
    const r = run("vitest 1 例\n", 'console.log("      Tests  983 passed | 1 skipped (984)");', true);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain("readme-count: 1 → 984");
  });

  it("生产调用不含 npx、不用管道收全量输出（钉住这次修的根因）", () => {
    const src = readFileSync(SCRIPT, "utf8");
    const code = src.split("\n").filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line)).join("\n");
    expect(code).not.toContain("npx");
    expect(code).toContain("spawnSync(process.execPath");
    expect(code).not.toContain('["pipe"');
  });
});
