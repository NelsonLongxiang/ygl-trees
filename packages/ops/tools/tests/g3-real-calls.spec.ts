/** #96 G3 真调用门落地的对照测试：登记表 + 校验器的区分性。
 * 钉住的行为：只写 tools/list 充数 / 缺栏位 / 反证写「无」→ 判红；五件齐的条目 → 判绿。
 * 变异对照见 docs/reviews/mutation-pins.md 钉 4。
 */
import { describe, it, expect, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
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

  it("supports standalone --json and --file with tamper-evident registry_sha256", () => {
    scratch = mkdtempSync(join(tmpdir(), "ygl-g3-"));
    const reg = join(scratch, "real-calls.md");
    const content = [
      "# G3 test",
      "### 例：示例",
      "- **判据**：忽略",
      "### 正例：真实调用",
      "- **判据**：brief 返回当前项目。",
      "- **工具**：mcp__ygl__trees {domain:\"agent\",action:\"brief\"}",
      "- **往返**：返回 {\"current_project\":\"demo\"}。",
      "- **rc**：0",
      "- **反证**：若 current_project 为空则不成立。",
      "",
    ].join("\n");
    writeFileSync(reg, content, "utf8");
    const expectedSha = createHash("sha256").update(Buffer.from(content, "utf8")).digest("hex");

    const r = spawnSync(NODE, ["scripts/real-calls.mjs", "--json", "--file", reg], { encoding: "utf8", cwd: REPO });
    expect(r.status, String(r.stderr)).toBe(0);
    const body = JSON.parse(String(r.stdout));
    expect(body).toMatchObject({
      schema: "ygl.g3.real-calls.v1",
      gate: "G3",
      ok: true,
      registered: 1,
      min_registered: 0,
      registry_sha256: expectedSha,
      findings: [],
    });

    // Modifying 1 byte changes registry_sha256 in the receipt.
    writeFileSync(reg, content + "\n", "utf8");
    const r2 = spawnSync(NODE, ["scripts/real-calls.mjs", "--json", "--file", reg], { encoding: "utf8", cwd: REPO });
    expect(r2.status).toBe(0);
    expect(JSON.parse(String(r2.stdout)).registry_sha256).not.toBe(expectedSha);
  });

  it("writes auditable JSON receipts via --record on pass, finding-fail, and missing registry", () => {
    scratch = mkdtempSync(join(tmpdir(), "ygl-g3-rec-"));
    const okReg = join(scratch, "ok.md");
    const okText = [
      "### 正例：真实调用",
      "- **判据**：db stats 返回行数。",
      "- **工具**：ygl-trees db stats --json",
      "- **往返**：返回 {\"ok\":true,\"nodes\":3}。",
      "- **rc**：0",
      "- **反证**：若 nodes 非整数则不成立。",
    ].join("\n");
    writeFileSync(okReg, okText, "utf8");
    const passReceipt = join(scratch, "nested/pass.json");
    const rPass = spawnSync(NODE, ["scripts/real-calls.mjs", "--file", okReg, "--record", passReceipt], { encoding: "utf8", cwd: REPO });
    expect(rPass.status, String(rPass.stderr)).toBe(0);
    const savedPass = JSON.parse(readFileSync(passReceipt, "utf8"));
    expect(savedPass).toMatchObject({
      schema: "ygl.g3.real-calls.v1",
      gate: "G3",
      ok: true,
      registered: 1,
      registry_sha256: createHash("sha256").update(Buffer.from(okText, "utf8")).digest("hex"),
      findings: [],
    });

    const badReg = join(scratch, "bad.md");
    writeFileSync(badReg, entry("空证", "tools/list 里有它。", "若报错则不成立。"), "utf8");
    const failReceipt = join(scratch, "nested/fail.json");
    const rFail = spawnSync(NODE, ["scripts/real-calls.mjs", "--file", badReg, "--record", failReceipt, "--json"], { encoding: "utf8", cwd: REPO });
    expect(rFail.status).toBe(1);
    const savedFail = JSON.parse(readFileSync(failReceipt, "utf8"));
    expect(savedFail.ok).toBe(false);
    expect(savedFail.findings.map((f: { kind: string }) => f.kind)).toEqual(["tool-list-only"]);

    const missingReceipt = join(scratch, "nested/missing.json");
    const rMissing = spawnSync(NODE, ["scripts/real-calls.mjs", "--file", join(scratch, "absent.md"), "--record", missingReceipt, "--json"], { encoding: "utf8", cwd: REPO });
    expect(rMissing.status).toBe(1);
    const savedMissing = JSON.parse(readFileSync(missingReceipt, "utf8"));
    expect(savedMissing).toMatchObject({ ok: false, registry_sha256: null, registered: 0 });
    expect(savedMissing.findings.map((f: { kind: string }) => f.kind)).toEqual(["missing-registry"]);
  });

  it("enforces --require-registered and --min-registered <N> to prevent empty-registry release passes", () => {
    scratch = mkdtempSync(join(tmpdir(), "ygl-g3-min-"));
    const emptyReg = join(scratch, "empty.md");
    writeFileSync(emptyReg, "### 例：仅示例\n- **判据**：示例\n", "utf8");
    // Default (min=0) passes, --require-registered fails closed with insufficient-registered
    expect(spawnSync(NODE, ["scripts/real-calls.mjs", "--file", emptyReg], { encoding: "utf8", cwd: REPO }).status).toBe(0);
    const rReq = spawnSync(NODE, ["scripts/real-calls.mjs", "--file", emptyReg, "--require-registered", "--json"], { encoding: "utf8", cwd: REPO });
    expect(rReq.status).toBe(1);
    expect(JSON.parse(String(rReq.stdout))).toMatchObject({
      ok: false,
      registered: 0,
      min_registered: 1,
      findings: [{ section: "(registry)", kind: "insufficient-registered" }],
    });

    const oneReg = join(scratch, "one.md");
    const validOne = [
      "### 正例一：一次往返",
      "- **判据**：node list 返回列表。",
      "- **工具**：ygl-trees node list --json",
      "- **往返**：返回 {\"ok\":true,\"nodes\":[]}。",
      "- **rc**：0",
      "- **反证**：若 ok 非 true 则不成立。",
    ].join("\n");
    writeFileSync(oneReg, validOne, "utf8");
    expect(spawnSync(NODE, ["scripts/real-calls.mjs", "--file", oneReg, "--require-registered"], { encoding: "utf8", cwd: REPO }).status).toBe(0);
    const rMin2 = spawnSync(NODE, ["scripts/real-calls.mjs", "--file", oneReg, "--min-registered", "2", "--json"], { encoding: "utf8", cwd: REPO });
    expect(rMin2.status).toBe(1);
    expect(JSON.parse(String(rMin2.stdout)).findings.map((f: { kind: string }) => f.kind)).toEqual(["insufficient-registered"]);
  });

  it("fails closed with rc=2 on unknown flags, positional args, invalid values, and conflicting flags without writing receipts", () => {
    scratch = mkdtempSync(join(tmpdir(), "ygl-g3-cli-"));
    const outPath = join(scratch, "should-not-exist.json");
    const badArgvs: string[][] = [
      ["--check", "--bogus"],
      ["--bogus"],
      ["unexpected-pos"],
      ["--record"],
      ["--file"],
      ["--min-registered"],
      ["--min-registered", "-1"],
      ["--min-registered", "abc"],
      ["--require-registered", "--min-registered", "1"],
      ["--record", outPath, "--bogus"],
      ["--file", DOC, "--file", DOC],
      ["--record", outPath, "--record", join(scratch, "other.json")],
      ["--require-registered", "--require-registered"],
      ["--min-registered", "1", "--min-registered", "2"],
    ];
    for (const argv of badArgvs) {
      const r = spawnSync(NODE, ["scripts/real-calls.mjs", ...argv], { encoding: "utf8", cwd: REPO });
      expect(r.status, `argv=${JSON.stringify(argv)}`).toBe(2);
    }
    expect(existsSync(outPath)).toBe(false);
  });

  it("refuses --record with rc=2 when pointing to the registry file itself (direct or via symlink) without modifying bytes", () => {
    scratch = mkdtempSync(join(tmpdir(), "ygl-g3-self-"));
    const reg = join(scratch, "reg.md");
    const regText = "### 正例：真实调用\n- **判据**：a\n- **工具**：b\n- **往返**：返回 {\"ok\":true}。\n- **rc**：0\n- **反证**：若失败则不成立。\n";
    writeFileSync(reg, regText, "utf8");
    const linkPath = join(scratch, "reg-link.md");
    symlinkSync(reg, linkPath);

    const cases: string[][] = [
      ["--check", "--record", DOC],
      ["--file", reg, "--record", reg],
      ["--file", linkPath, "--record", reg],
      ["--file", reg, "--record", linkPath],
    ];
    for (const argv of cases) {
      const r = spawnSync(NODE, ["scripts/real-calls.mjs", ...argv], { encoding: "utf8", cwd: REPO });
      expect(r.status, `argv=${JSON.stringify(argv)}`).toBe(2);
    }
    expect(readFileSync(DOC, "utf8")).toBe(original);
    expect(readFileSync(reg, "utf8")).toBe(regText);
  });

  it("overwrites/invalidates a prior ok:true receipt on registry read errors (directory, chmod 000) and unwritable receipt dir", () => {
    scratch = mkdtempSync(join(tmpdir(), "ygl-g3-stale-"));
    const okReg = join(scratch, "ok.md");
    writeFileSync(okReg, "### 正例：真实调用\n- **判据**：a\n- **工具**：b\n- **往返**：返回 {\"ok\":true}。\n- **rc**：0\n- **反证**：若失败则不成立。\n", "utf8");
    const recDir = join(scratch, "receipts");
    mkdirSync(recDir, { recursive: true });
    const rec = join(recDir, "g3.json");

    // Round 1: pass writes ok:true
    const r1 = spawnSync(NODE, ["scripts/real-calls.mjs", "--file", okReg, "--record", rec, "--json"], { encoding: "utf8", cwd: REPO });
    expect(r1.status, String(r1.stderr)).toBe(0);
    expect(JSON.parse(readFileSync(rec, "utf8")).ok).toBe(true);

    // Round 2a: registry path is a directory (EISDIR) -> rc=1 and receipt overwritten to ok:false (unreadable-registry)
    const dirAsReg = join(scratch, "reg-is-dir");
    mkdirSync(dirAsReg, { recursive: true });
    const rDir = spawnSync(NODE, ["scripts/real-calls.mjs", "--file", dirAsReg, "--record", rec, "--json"], { encoding: "utf8", cwd: REPO });
    expect(rDir.status).toBe(1);
    const savedDir = JSON.parse(readFileSync(rec, "utf8"));
    expect(savedDir).toMatchObject({ ok: false, registry_sha256: null, registered: 0 });
    expect(savedDir.findings.map((f: { kind: string }) => f.kind)).toEqual(["unreadable-registry"]);

    if (process.platform !== "win32" && !(typeof process.geteuid === "function" && process.geteuid() === 0)) {
      // Re-seed ok:true, then make registry unreadable (chmod 000) -> rc=1 and receipt overwritten to ok:false
      expect(spawnSync(NODE, ["scripts/real-calls.mjs", "--file", okReg, "--record", rec], { encoding: "utf8", cwd: REPO }).status).toBe(0);
      expect(JSON.parse(readFileSync(rec, "utf8")).ok).toBe(true);
      const lockedReg = join(scratch, "locked.md");
      writeFileSync(lockedReg, "### 正例：locked\n", "utf8");
      chmodSync(lockedReg, 0o000);
      try {
        const rLocked = spawnSync(NODE, ["scripts/real-calls.mjs", "--file", lockedReg, "--record", rec, "--json"], { encoding: "utf8", cwd: REPO });
        expect(rLocked.status).toBe(1);
        const savedLocked = JSON.parse(readFileSync(rec, "utf8"));
        expect(savedLocked.ok).toBe(false);
        expect(savedLocked.findings.map((f: { kind: string }) => f.kind)).toEqual(["unreadable-registry"]);
      } finally {
        try { chmodSync(lockedReg, 0o644); } catch {}
      }

      // Re-seed ok:true, then make receipt dir read-only (0555) -> rc=1 and prior ok:true receipt invalidated to ok:false
      expect(spawnSync(NODE, ["scripts/real-calls.mjs", "--file", okReg, "--record", rec], { encoding: "utf8", cwd: REPO }).status).toBe(0);
      expect(JSON.parse(readFileSync(rec, "utf8")).ok).toBe(true);
      chmodSync(recDir, 0o555);
      try {
        const rRoDir = spawnSync(NODE, ["scripts/real-calls.mjs", "--file", okReg, "--record", rec, "--json"], { encoding: "utf8", cwd: REPO });
        expect(rRoDir.status).toBe(1);
        expect(JSON.parse(String(rRoDir.stdout)).ok).toBe(false);
        expect(JSON.parse(readFileSync(rec, "utf8")).ok).toBe(false);
      } finally {
        try { chmodSync(recDir, 0o755); } catch {}
      }
    }
  });

  it("ignores ### headings inside fenced code blocks and HTML comments when counting --require-registered", () => {
    scratch = mkdtempSync(join(tmpdir(), "ygl-g3-fence-"));
    const reg = join(scratch, "fenced.md");
    writeFileSync(reg, [
      "# G3 registry",
      "```markdown",
      "### 正例：代码围栏里的假条目",
      "- **判据**：a",
      "- **工具**：b",
      "- **往返**：返回 {\"ok\":true}。",
      "- **rc**：0",
      "- **反证**：若失败则不成立。",
      "```",
      "<!--",
      "### 正例：HTML 注释里的假条目",
      "- **判据**：a",
      "- **工具**：b",
      "- **往返**：返回 {\"ok\":true}。",
      "- **rc**：0",
      "- **反证**：若失败则不成立。",
      "-->",
    ].join("\n"), "utf8");
    const r = spawnSync(NODE, ["scripts/real-calls.mjs", "--file", reg, "--require-registered", "--json"], { encoding: "utf8", cwd: REPO });
    expect(r.status).toBe(1);
    expect(JSON.parse(String(r.stdout))).toMatchObject({
      ok: false,
      registered: 0,
      min_registered: 1,
      findings: [{ section: "(registry)", kind: "insufficient-registered" }],
    });
  });

  it("never swallows bad judgements behind unclosed fences, inline comment tokens, or fenced comment tokens, and flags unclosed fences/comments", () => {
    scratch = mkdtempSync(join(tmpdir(), "ygl-g3-swallow-"));
    const badSection = [
      "### 反例：坏 rc",
      "- **判据**：命令返回 0。",
      "- **工具**：ygl-trees db stats --json",
      "- **往返**：返回 {\"ok\":true,\"nodes\":1}。",
      "- **rc**：oops",
      "- **反证**：若 ok 非 true 则不成立。",
    ].join("\n");

    // 1) Unclosed fence before bad section -> rc1 (both unclosed-fence and bad-rc)
    const f1 = join(scratch, "unclosed-fence.md");
    writeFileSync(f1, ["# G3", "```", badSection].join("\n"), "utf8");
    const r1 = spawnSync(NODE, ["scripts/real-calls.mjs", "--file", f1, "--json"], { encoding: "utf8", cwd: REPO });
    expect(r1.status).toBe(1);
    const k1 = (JSON.parse(String(r1.stdout)).findings as { kind: string }[]).map((f) => f.kind);
    expect(k1).toContain("unclosed-fence");
    expect(k1).toContain("bad-rc");

    // 2) Inline `<!--` before bad section and `a --> b` after -> rc1 (bad-rc caught, still counted as active heading)
    const f2 = join(scratch, "inline-comment.md");
    writeFileSync(f2, ["# G3", "说明：行内写了 `<!--` 示例。", badSection, "结尾 a --> b"].join("\n"), "utf8");
    const r2 = spawnSync(NODE, ["scripts/real-calls.mjs", "--file", f2, "--json"], { encoding: "utf8", cwd: REPO });
    expect(r2.status).toBe(1);
    const j2 = JSON.parse(String(r2.stdout));
    expect(j2.registered).toBe(1);
    expect(j2.findings.map((f: { kind: string }) => f.kind)).toEqual(["bad-rc"]);

    // 3) Fenced `<!--` before bad section and fenced `-->` after -> rc1 (bad-rc caught, still counted as active heading)
    const f3 = join(scratch, "fenced-comments.md");
    writeFileSync(f3, ["# G3", "```html", "<!--", "```", badSection, "```html", "-->", "```"].join("\n"), "utf8");
    const r3 = spawnSync(NODE, ["scripts/real-calls.mjs", "--file", f3, "--json"], { encoding: "utf8", cwd: REPO });
    expect(r3.status).toBe(1);
    const j3 = JSON.parse(String(r3.stdout));
    expect(j3.registered).toBe(1);
    expect(j3.findings.map((f: { kind: string }) => f.kind)).toEqual(["bad-rc"]);

    // 4) Unclosed HTML comment -> rc1 (both unclosed-comment and bad-rc)
    const f4 = join(scratch, "unclosed-comment.md");
    writeFileSync(f4, ["# G3", "<!-- 未闭合注释", badSection].join("\n"), "utf8");
    const r4 = spawnSync(NODE, ["scripts/real-calls.mjs", "--file", f4, "--json"], { encoding: "utf8", cwd: REPO });
    expect(r4.status).toBe(1);
    const k4 = (JSON.parse(String(r4.stdout)).findings as { kind: string }[]).map((f) => f.kind);
    expect(k4).toContain("unclosed-comment");
    expect(k4).toContain("bad-rc");
  });

  it("rejects empty or comment-only field values with empty-fields while accepting multiline fenced values", () => {
    scratch = mkdtempSync(join(tmpdir(), "ygl-g3-empty-"));
    const allBlank = join(scratch, "all-blank.md");
    writeFileSync(allBlank, [
      "### 反例：全空壳条目",
      "- **判据**：",
      "- **工具**：",
      "- **往返**：",
      "- **rc**：0",
      "- **反证**：",
    ].join("\n"), "utf8");
    const rBlank = spawnSync(NODE, ["scripts/real-calls.mjs", "--file", allBlank, "--json"], { encoding: "utf8", cwd: REPO });
    expect(rBlank.status).toBe(1);
    expect(JSON.parse(String(rBlank.stdout)).findings).toEqual([
      { section: "反例：全空壳条目", kind: "empty-fields", detail: "判据/工具/往返/反证" },
    ]);

    const commentAndEmptyFence = join(scratch, "comment-fence.md");
    writeFileSync(commentAndEmptyFence, [
      "### 反例：注释与空围栏充数",
      "- **判据**：brief 返回当前项目。",
      "- **工具**：<!-- todo -->",
      "- **往返**：",
      "  ```json",
      "  ```",
      "- **rc**：0",
      "- **反证**：若返回空则不成立。",
    ].join("\n"), "utf8");
    const rComment = spawnSync(NODE, ["scripts/real-calls.mjs", "--file", commentAndEmptyFence, "--json"], { encoding: "utf8", cwd: REPO });
    expect(rComment.status).toBe(1);
    expect(JSON.parse(String(rComment.stdout)).findings).toEqual([
      { section: "反例：注释与空围栏充数", kind: "empty-fields", detail: "工具/往返" },
    ]);

    const blankRc = join(scratch, "blank-rc.md");
    writeFileSync(blankRc, [
      "### 反例：空 rc",
      "- **判据**：命令返回 0。",
      "- **工具**：ygl-trees db stats --json",
      "- **往返**：返回 {\"ok\":true}。",
      "- **rc**：",
      "- **反证**：若 ok 非 true 则不成立。",
    ].join("\n"), "utf8");
    const rBlankRc = spawnSync(NODE, ["scripts/real-calls.mjs", "--file", blankRc, "--json"], { encoding: "utf8", cwd: REPO });
    expect(rBlankRc.status).toBe(1);
    expect(JSON.parse(String(rBlankRc.stdout)).findings.map((f: { kind: string }) => f.kind)).toEqual(["bad-rc"]);

    const multilineOk = join(scratch, "multiline-ok.md");
    writeFileSync(multilineOk, [
      "### 正例：多行代码围栏往返",
      "- **判据**：db stats 返回统计。",
      "- **工具**：ygl-trees db stats --json",
      "- **往返**：",
      "  ```json",
      "  {\"ok\": true, \"nodes\": 2}",
      "  ```",
      "- **rc**：0",
      "- **反证**：若 nodes 非整数则不成立。",
    ].join("\n"), "utf8");
    const rMulti = spawnSync(NODE, ["scripts/real-calls.mjs", "--file", multilineOk, "--require-registered", "--json"], { encoding: "utf8", cwd: REPO });
    expect(rMulti.status, String(rMulti.stderr)).toBe(0);
    expect(JSON.parse(String(rMulti.stdout))).toMatchObject({ ok: true, registered: 1, findings: [] });
  });

  it("enforces --commit <40-hex-sha> binding against stale entries, SHA-256 substrings, examples, comments, fences, and invalid entries", () => {
    scratch = mkdtempSync(join(tmpdir(), "ygl-g3-commit-"));
    const realBoundSha = "337df2d1b67d07f8a028af56dca57e6a4db413fd";
    const staleSha = "add1be9f065d0f5c6a528a75dc8f09b9919246a8";
    const sha256Prefix40 = "595a03a760f019a1ab57a00bc742e9531a7a5cb5"; // prefix of 64-hex receipt SHA-256 in real-calls.md

    // 1) Repo registry matches its bound commit (case-insensitive) and rejects a newer candidate SHA or SHA-256 substring.
    const rRealOk = spawnSync(NODE, ["scripts/real-calls.mjs", "--check", "--commit", realBoundSha.toUpperCase(), "--json"], { encoding: "utf8", cwd: REPO });
    expect(rRealOk.status, String(rRealOk.stderr)).toBe(0);
    expect(JSON.parse(String(rRealOk.stdout))).toMatchObject({
      ok: true,
      commit: realBoundSha,
      commit_matched: 1,
      findings: [],
    });

    const rRealStale = spawnSync(NODE, ["scripts/real-calls.mjs", "--check", "--commit", staleSha, "--json"], { encoding: "utf8", cwd: REPO });
    expect(rRealStale.status).toBe(1);
    expect(JSON.parse(String(rRealStale.stdout))).toMatchObject({
      ok: false,
      commit: staleSha,
      commit_matched: 0,
      findings: [{ section: "(registry)", kind: "unmatched-commit" }],
    });

    const rSha256Sub = spawnSync(NODE, ["scripts/real-calls.mjs", "--check", "--commit", sha256Prefix40, "--json"], { encoding: "utf8", cwd: REPO });
    expect(rSha256Sub.status).toBe(1);
    expect(JSON.parse(String(rSha256Sub.stdout))).toMatchObject({
      ok: false,
      commit: sha256Prefix40,
      commit_matched: 0,
      findings: [{ section: "(registry)", kind: "unmatched-commit" }],
    });

    // 2) Spoof attempts (example section, HTML comment, fenced block, invalid entry) must not satisfy --commit.
    const targetSha = "1111111122222222333333334444444455555555";
    const spoofReg = join(scratch, "spoof.md");
    writeFileSync(spoofReg, [
      `### 例：示例里带了 ${targetSha}`,
      "- **判据**：示例",
      "### 正例：历史提交条目",
      `候选 SHA \`${realBoundSha}\`。<!-- ${targetSha} -->`,
      "- **判据**：brief 返回当前项目。",
      "- **工具**：ygl-trees agent brief --json",
      "- **往返**：返回 {\"ok\":true}。",
      "  ```text",
      `  ${targetSha}`,
      "  ```",
      "- **rc**：0",
      "- **反证**：若 ok 非 true 则不成立。",
      "### 反例：带目标 SHA 但空字段的坏条目",
      `候选 SHA \`${targetSha}\`。`,
      "- **判据**：",
      "- **工具**：ygl-trees db stats --json",
      "- **往返**：返回 {\"ok\":true}。",
      "- **rc**：0",
      "- **反证**：若报错则不成立。",
    ].join("\n"), "utf8");
    const rSpoof = spawnSync(NODE, ["scripts/real-calls.mjs", "--file", spoofReg, "--commit", targetSha, "--json"], { encoding: "utf8", cwd: REPO });
    expect(rSpoof.status).toBe(1);
    const spoofBody = JSON.parse(String(rSpoof.stdout));
    expect(spoofBody.commit).toBe(targetSha);
    expect(spoofBody.commit_matched).toBe(0);
    expect(spoofBody.findings.map((f: { kind: string }) => f.kind)).toEqual(["empty-fields", "unmatched-commit"]);

    // 3) Mixed historical + candidate entries with --min-registered 2 and --record.
    const mixedReg = join(scratch, "mixed.md");
    const histEntry = [
      "### 正例一：历史提交条目",
      `候选 SHA \`${realBoundSha}\`。`,
      "- **判据**：brief 返回当前项目。",
      "- **工具**：ygl-trees agent brief --json",
      "- **往返**：返回 {\"ok\":true}。",
      "- **rc**：0",
      "- **反证**：若 ok 非 true 则不成立。",
    ].join("\n");
    const candEntry1 = [
      "### 正例二：候选提交首条往返",
      `候选 SHA \`${targetSha}\`。`,
      "- **判据**：db stats 返回统计。",
      "- **工具**：ygl-trees db stats --json",
      "- **往返**：返回 {\"ok\":true,\"nodes\":1}。",
      "- **rc**：0",
      "- **反证**：若 nodes 非整数则不成立。",
    ].join("\n");
    const candEntry2 = [
      `### 正例三：标题绑定 ${targetSha}`,
      "- **判据**：node list 返回数组。",
      "- **工具**：ygl-trees node list --json",
      "- **往返**：返回 {\"ok\":true,\"nodes\":[]}。",
      "- **rc**：0",
      "- **反证**：若 nodes 非数组则不成立。",
    ].join("\n");
    writeFileSync(mixedReg, [histEntry, candEntry1].join("\n\n"), "utf8");
    const recPath = join(scratch, "commit-receipt.json");
    const rNeed2 = spawnSync(NODE, ["scripts/real-calls.mjs", "--file", mixedReg, "--commit", targetSha, "--min-registered", "2", "--record", recPath, "--json"], { encoding: "utf8", cwd: REPO });
    expect(rNeed2.status).toBe(1);
    expect(JSON.parse(readFileSync(recPath, "utf8"))).toMatchObject({
      ok: false,
      registered: 2,
      min_registered: 2,
      commit: targetSha,
      commit_matched: 1,
      findings: [{ section: "(registry)", kind: "unmatched-commit" }],
    });

    writeFileSync(mixedReg, [histEntry, candEntry1, candEntry2].join("\n\n"), "utf8");
    const rHave2 = spawnSync(NODE, ["scripts/real-calls.mjs", "--file", mixedReg, "--commit", targetSha, "--min-registered", "2", "--record", recPath, "--json"], { encoding: "utf8", cwd: REPO });
    expect(rHave2.status, String(rHave2.stderr)).toBe(0);
    expect(JSON.parse(readFileSync(recPath, "utf8"))).toMatchObject({
      ok: true,
      registered: 3,
      min_registered: 2,
      commit: targetSha,
      commit_matched: 2,
      findings: [],
    });

    // 4) Missing registry with --commit preserves commit/commit_matched in receipt.
    const missingRec = join(scratch, "missing-commit.json");
    const rMiss = spawnSync(NODE, ["scripts/real-calls.mjs", "--file", join(scratch, "absent.md"), "--commit", targetSha, "--record", missingRec, "--json"], { encoding: "utf8", cwd: REPO });
    expect(rMiss.status).toBe(1);
    expect(JSON.parse(readFileSync(missingRec, "utf8"))).toMatchObject({
      ok: false,
      commit: targetSha,
      commit_matched: 0,
      findings: [{ section: "(registry)", kind: "missing-registry" }],
    });

    // 5) Invalid --commit CLI arguments fail closed with rc=2 without writing receipts.
    const badOut = join(scratch, "bad-commit.json");
    const badCommitArgvs: string[][] = [
      ["--commit"],
      ["--commit", "337df2d1"],
      ["--commit", `${targetSha}a`],
      ["--commit", "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"],
      ["--commit", targetSha, "--commit", realBoundSha],
      ["--commit", targetSha, "--min-registered", "0"],
      ["--commit", "short", "--record", badOut],
    ];
    for (const argv of badCommitArgvs) {
      const r = spawnSync(NODE, ["scripts/real-calls.mjs", ...argv], { encoding: "utf8", cwd: REPO });
      expect(r.status, `argv=${JSON.stringify(argv)}`).toBe(2);
    }
    expect(existsSync(badOut)).toBe(false);
  });
});
