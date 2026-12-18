/**
 * #96 G2 全量 diff 门（scripts/full-diff-gate.mjs）测试：
 * 钉住完整 diff 回执生成（两/三点区间、单提交、重命名、二进制、中文路径）与
 * 复核拦截面（漏文件/grep 过滤抽读、截断/改写单文件补丁、篡改摘要、陈旧 head/base、
 * 缺 reviewer、空 diff 拒收、非法参数 rc=2）。
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const REPO = resolve(__dirname, "../../../..");
const SCRIPT = join(REPO, "scripts/full-diff-gate.mjs");
const NODE = process.execPath;

let sandbox = "";
let gitRepo = "";
let cBase = "";
let cFeat1 = "";
let cFeat2 = "";
let cMainMove = "";

function git(args: string[]) {
  return execFileSync("git", args, {
    cwd: gitRepo,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "g2-test",
      GIT_AUTHOR_EMAIL: "g2@example.test",
      GIT_COMMITTER_NAME: "g2-test",
      GIT_COMMITTER_EMAIL: "g2@example.test",
    },
  }).trim();
}

function gate(args: string[]) {
  const r = spawnSync(NODE, [SCRIPT, ...args, "--cwd", gitRepo], {
    cwd: REPO,
    encoding: "utf8",
    timeout: 30_000,
  });
  return { rc: r.status ?? -1, out: r.stdout || "", err: r.stderr || "", raw: (r.stdout || "") + (r.stderr || "") };
}

describe("#96 G2 full-diff-gate", () => {
  beforeAll(() => {
    mkdirSync(join(REPO, "tmp"), { recursive: true });
    sandbox = mkdtempSync(join(REPO, "tmp/g2-full-diff-"));
    gitRepo = join(sandbox, "repo");
    mkdirSync(gitRepo, { recursive: true });

    git(["init", "-b", "main"]);
    writeFileSync(join(gitRepo, "keep.txt"), "line1\nline2\n");
    writeFileSync(join(gitRepo, "old-name.txt"), "rename target line 1\nrename target line 2\n");
    writeFileSync(join(gitRepo, "drop.txt"), "goodbye\n");
    git(["add", "."]);
    git(["commit", "-m", "base commit"]);
    cBase = git(["rev-parse", "HEAD"]);

    // Feature branch: modify, rename, delete, add CJK filename, add binary file
    git(["checkout", "-b", "feat"]);
    writeFileSync(join(gitRepo, "keep.txt"), "line1\nline2-edited\nline3\n");
    git(["mv", "old-name.txt", "new-name.txt"]);
    git(["rm", "drop.txt"]);
    mkdirSync(join(gitRepo, "文档"), { recursive: true });
    writeFileSync(join(gitRepo, "文档/说明 空间.md"), "# 标题\n正文\n");
    writeFileSync(join(gitRepo, "asset.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]));
    git(["add", "."]);
    git(["commit", "-m", "feat commit 1"]);
    cFeat1 = git(["rev-parse", "HEAD"]);

    writeFileSync(join(gitRepo, "extra.txt"), "second commit file\n");
    git(["add", "extra.txt"]);
    git(["commit", "-m", "feat commit 2"]);
    cFeat2 = git(["rev-parse", "HEAD"]);

    // Advance main so three-dot `main...feat` differs from two-dot `main..feat`
    git(["checkout", "main"]);
    writeFileSync(join(gitRepo, "main-only.txt"), "main moved\n");
    git(["add", "main-only.txt"]);
    git(["commit", "-m", "main advance"]);
    cMainMove = git(["rev-parse", "HEAD"]);
    git(["checkout", "feat"]);
  });

  afterAll(() => {
    if (sandbox) rmSync(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("records a complete auditable full-diff receipt (modify/rename/delete/CJK/binary) and verifies rc=0", () => {
    const recPath = join(sandbox, "receipts/g2-feat1.json");
    const r = gate([`${cBase}..${cFeat1}`, "--reviewer", "seat-alpha", "--record", recPath, "--json"]);
    expect(r.rc, r.raw).toBe(0);
    const payload = JSON.parse(r.out);
    expect(payload.ok).toBe(true);
    expect(payload.receipt.schema).toBe("ygl-g2-full-diff/1");
    expect(payload.receipt.gate).toBe("G2");
    expect(payload.receipt.reviewer).toBe("seat-alpha");
    expect(payload.receipt.base_sha).toBe(cBase);
    expect(payload.receipt.head_sha).toBe(cFeat1);
    expect(payload.receipt.summary).toMatchObject({ files_changed: 5, binary_files: 1 });
    expect(payload.receipt.files.map((f: any) => [f.path, f.status])).toEqual([
      ["asset.bin", "A"],
      ["drop.txt", "D"],
      ["keep.txt", "M"],
      ["new-name.txt", "R"],
      ["文档/说明 空间.md", "A"],
    ]);
    expect(payload.receipt.files.find((f: any) => f.path === "new-name.txt").old_path).toBe("old-name.txt");
    expect(payload.receipt.files.find((f: any) => f.path === "asset.bin").binary).toBe(true);

    const v = gate(["--verify", recPath, "--head", cFeat1, "--base", cBase, "--require-reviewer", "--json"]);
    expect(v.rc, v.raw).toBe(0);
    expect(JSON.parse(v.out)).toMatchObject({ ok: true, files_verified: 5, findings: [] });
  });

  it("supports three-dot (merge-base) and single-commit ranges accurately", () => {
    const rec3 = join(sandbox, "receipts/three-dot.json");
    const r3 = gate([`${cMainMove}...${cFeat1}`, "--record", rec3, "--json"]);
    expect(r3.rc, r3.raw).toBe(0);
    const p3 = JSON.parse(r3.out).receipt;
    expect(p3.range_mode).toBe("three-dot");
    expect(p3.base_sha).toBe(cBase); // merge-base, NOT cMainMove!
    expect(p3.files.map((f: any) => f.path)).not.toContain("main-only.txt");
    expect(gate(["--verify", rec3, "--base", cMainMove, "--head", cFeat1, "--json"]).rc).toBe(0);

    const rec1 = join(sandbox, "receipts/single.json");
    const r1 = gate([cFeat2, "--record", rec1, "--json"]);
    expect(r1.rc, r1.raw).toBe(0);
    const p1 = JSON.parse(r1.out).receipt;
    expect(p1.range_mode).toBe("single");
    expect(p1.base_sha).toBe(cFeat1);
    expect(p1.files.map((f: any) => f.path)).toEqual(["extra.txt"]);
  });

  it("rejects partial/grep-filtered receipt omitting a changed file (missing-files -> rc=1)", () => {
    const recPath = join(sandbox, "receipts/missing-file.json");
    expect(gate([`${cBase}..${cFeat1}`, "--reviewer", "r1", "--record", recPath, "--json"]).rc).toBe(0);
    const tampered = JSON.parse(readFileSync(recPath, "utf8"));
    tampered.files = tampered.files.filter((f: any) => f.path !== "keep.txt");
    writeFileSync(recPath, JSON.stringify(tampered, null, 2));

    const v = gate(["--verify", recPath, "--json"]);
    expect(v.rc).toBe(1);
    const res = JSON.parse(v.out);
    expect(res.ok).toBe(false);
    expect(res.findings.some((f: any) => f.kind === "missing-files" && f.files.includes("keep.txt"))).toBe(true);
  });

  it("rejects truncated/altered file patch hash or line counts (file-mismatch -> rc=1)", () => {
    const recPath = join(sandbox, "receipts/bad-patch.json");
    expect(gate([`${cBase}..${cFeat1}`, "--reviewer", "r1", "--record", recPath, "--json"]).rc).toBe(0);
    const tampered = JSON.parse(readFileSync(recPath, "utf8"));
    const target = tampered.files.find((f: any) => f.path === "keep.txt");
    target.patch_sha256 = "0".repeat(64);
    writeFileSync(recPath, JSON.stringify(tampered, null, 2));

    const v = gate(["--verify", recPath, "--json"]);
    expect(v.rc).toBe(1);
    const res = JSON.parse(v.out);
    expect(res.findings.some((f: any) => f.kind === "file-mismatch" && f.path === "keep.txt" && f.fields.includes("patch_sha256"))).toBe(true);
  });

  it("rejects stale head or base mismatch (head-mismatch / base-mismatch -> rc=1)", () => {
    const recPath = join(sandbox, "receipts/stale-head.json");
    expect(gate([`${cBase}..${cFeat1}`, "--reviewer", "r1", "--record", recPath, "--json"]).rc).toBe(0);

    const vHead = gate(["--verify", recPath, "--head", cFeat2, "--json"]);
    expect(vHead.rc).toBe(1);
    expect(JSON.parse(vHead.out).findings.some((f: any) => f.kind === "head-mismatch")).toBe(true);

    const vBase = gate(["--verify", recPath, "--base", cMainMove, "--json"]);
    expect(vBase.rc).toBe(1);
    expect(JSON.parse(vBase.out).findings.some((f: any) => f.kind === "base-mismatch")).toBe(true);
  });

  it("rejects tampered top-level digest and summary totals (digest-mismatch / summary-mismatch -> rc=1)", () => {
    const recPath = join(sandbox, "receipts/bad-digest.json");
    expect(gate([`${cBase}..${cFeat1}`, "--reviewer", "r1", "--record", recPath, "--json"]).rc).toBe(0);
    const tampered = JSON.parse(readFileSync(recPath, "utf8"));
    tampered.raw_diff_sha256 = "f".repeat(64);
    tampered.summary.total_additions = 9999;
    writeFileSync(recPath, JSON.stringify(tampered, null, 2));

    const v = gate(["--verify", recPath, "--json"]);
    expect(v.rc).toBe(1);
    const kinds = JSON.parse(v.out).findings.map((f: any) => f.kind);
    expect(kinds).toContain("digest-mismatch");
    expect(kinds).toContain("summary-mismatch");
  });

  it("enforces --require-reviewer and refuses missing reviewer (rc=1)", () => {
    const recPath = join(sandbox, "receipts/no-reviewer.json");
    expect(gate([`${cBase}..${cFeat1}`, "--record", recPath, "--json"]).rc).toBe(0);
    expect(gate(["--verify", recPath, "--json"]).rc).toBe(0);
    const v = gate(["--verify", recPath, "--require-reviewer", "--json"]);
    expect(v.rc).toBe(1);
    expect(JSON.parse(v.out).findings.map((f: any) => f.kind)).toEqual(["missing-reviewer"]);
  });

  it("fails closed on empty diff in both record and --verify unless --allow-empty is passed", () => {
    const r = gate([`${cBase}..${cBase}`, "--json"]);
    expect(r.rc).toBe(1);
    expect(JSON.parse(r.out).error).toMatch(/empty diff/);

    const emptyRec = join(sandbox, "receipts/empty-diff.json");
    const ok = gate([`${cBase}..${cBase}`, "--allow-empty", "--record", emptyRec, "--json"]);
    expect(ok.rc).toBe(0);
    expect(JSON.parse(ok.out).receipt.summary.files_changed).toBe(0);

    // --verify MUST also reject an empty-diff receipt unless --allow-empty is explicitly passed.
    const vReject = gate(["--verify", emptyRec, "--json"]);
    expect(vReject.rc).toBe(1);
    expect(JSON.parse(vReject.out).findings.some((f: any) => f.kind === "empty-diff")).toBe(true);

    const vAllow = gate(["--verify", emptyRec, "--allow-empty", "--json"]);
    expect(vAllow.rc, vAllow.raw).toBe(0);
    expect(JSON.parse(vAllow.out)).toMatchObject({ ok: true, files_verified: 0, findings: [] });
  });

  it("rejects invalid range_mode, invalid recorded_at, and unrelated three-dot --base in --verify (rc=1)", () => {
    const recPath = join(sandbox, "receipts/meta-check.json");
    expect(gate([`${cMainMove}...${cFeat1}`, "--reviewer", "r1", "--record", recPath, "--json"]).rc).toBe(0);

    const badMeta = JSON.parse(readFileSync(recPath, "utf8"));
    badMeta.range_mode = "four-dot";
    badMeta.recorded_at = "not-a-timestamp";
    const badMetaPath = join(sandbox, "receipts/bad-meta.json");
    writeFileSync(badMetaPath, JSON.stringify(badMeta, null, 2));
    const vMeta = gate(["--verify", badMetaPath, "--json"]);
    expect(vMeta.rc).toBe(1);
    const metaKinds = JSON.parse(vMeta.out).findings.map((f: any) => f.kind);
    expect(metaKinds).toContain("bad-range-mode");
    expect(metaKinds).toContain("bad-recorded-at");

    // Non-ISO strings like "1" that Date.parse() accepts must still fail recorded_at validation.
    const looseTs = JSON.parse(readFileSync(recPath, "utf8"));
    looseTs.recorded_at = "1";
    const looseTsPath = join(sandbox, "receipts/loose-ts.json");
    writeFileSync(looseTsPath, JSON.stringify(looseTs, null, 2));
    const vLooseTs = gate(["--verify", looseTsPath, "--json"]);
    expect(vLooseTs.rc).toBe(1);
    expect(JSON.parse(vLooseTs.out).findings.map((f: any) => f.kind)).toContain("bad-recorded-at");

    // Create an orphan commit with no merge-base with cFeat1; --verify --base <orphan> on a three-dot receipt must fail closed.
    const curBranch = git(["rev-parse", "--abbrev-ref", "HEAD"]);
    git(["checkout", "--orphan", "orphan-g2"]);
    git(["rm", "-rf", "."]);
    writeFileSync(join(gitRepo, "orphan.txt"), "unrelated\n");
    git(["add", "orphan.txt"]);
    git(["commit", "-m", "orphan commit"]);
    const cOrphan = git(["rev-parse", "HEAD"]);
    git(["checkout", curBranch]);

    const forgedUnrelated = JSON.parse(readFileSync(recPath, "utf8"));
    forgedUnrelated.base_sha = cOrphan;
    const forgedPath = join(sandbox, "receipts/forged-unrelated.json");
    writeFileSync(forgedPath, JSON.stringify(forgedUnrelated, null, 2));
    const vUnrelated = gate(["--verify", forgedPath, "--base", cOrphan, "--head", cFeat1, "--json"]);
    expect(vUnrelated.rc).toBe(1);
    expect(JSON.parse(vUnrelated.out).findings.some((f: any) => f.kind === "base-mismatch")).toBe(true);
  });

  it("rejects a receipt whose structure is not a G2 receipt, and extra or duplicate file rows, in --verify (rc=1)", () => {
    // #96 coverage audit on 101b7ed5: these six --verify refusals existed in the script but no test
    // asserted them (each one could be removed with all 13 cases still green).
    const recPath = join(sandbox, "receipts/structure-check.json");
    expect(gate([`${cBase}..${cFeat1}`, "--reviewer", "r2", "--record", recPath, "--json"]).rc).toBe(0);
    const genuine = JSON.parse(readFileSync(recPath, "utf8"));

    const tamper = (name: string, mutate: (r: Record<string, any>) => void, expectKind: string, verifyArgs: string[] = []) => {
      const forged = JSON.parse(JSON.stringify(genuine));
      mutate(forged);
      const forgedPath = join(sandbox, "receipts", `structure-${name}.json`);
      writeFileSync(forgedPath, JSON.stringify(forged, null, 2));
      const v = gate(["--verify", forgedPath, ...verifyArgs, "--json"]);
      expect(v.rc, `${name}: ${v.raw}`).toBe(1);
      const kinds = JSON.parse(v.out).findings.map((f: any) => f.kind);
      expect(kinds, name).toContain(expectKind);
    };

    // Receipt identity: a JSON file that does not declare this schema and gate must not be accepted as a G2 receipt.
    tamper("gate", (r) => { r.gate = "G5"; }, "bad-schema");
    tamper("schema", (r) => { r.schema = "some-other-schema/9"; }, "bad-schema");

    // Shape of the recorded identifiers and file list.
    tamper("sha", (r) => { r.head_sha = "not-a-sha"; }, "bad-sha");
    tamper("files-not-array", (r) => { r.files = { not: "an array" }; }, "bad-files");

    // The recorded commits must exist in the repository being verified.
    tamper("missing-commit", (r) => { r.base_sha = "0".repeat(40); }, "missing-commit");

    // File rows must match the diff in both directions: an invented row and a repeated row are refusals,
    // exactly like an omitted one (missing-files above).
    tamper("extra-file", (r) => { r.files.push({ ...r.files[0], path: "invented.txt", status: "M" }); }, "extra-files");
    tamper("duplicate-file", (r) => { r.files.push(JSON.parse(JSON.stringify(r.files[0]))); }, "duplicate-files");
  });

  it("produces identical patch hashes and passes --verify across differing host git diff configs", () => {
    const recPath = join(sandbox, "receipts/git-cfg.json");
    expect(gate([`${cBase}..${cFeat1}`, "--reviewer", "node-a", "--record", recPath, "--json"]).rc).toBe(0);

    // Override user-level git diff settings that normally alter patch bytes across nodes.
    const adversarialEnv: Record<string, string> = {
      GIT_CONFIG_COUNT: "8",
      GIT_CONFIG_KEY_0: "diff.noprefix",
      GIT_CONFIG_VALUE_0: "true",
      GIT_CONFIG_KEY_1: "color.ui",
      GIT_CONFIG_VALUE_1: "always",
      GIT_CONFIG_KEY_2: "color.diff",
      GIT_CONFIG_VALUE_2: "always",
      GIT_CONFIG_KEY_3: "diff.mnemonicPrefix",
      GIT_CONFIG_VALUE_3: "true",
      GIT_CONFIG_KEY_4: "diff.algorithm",
      GIT_CONFIG_VALUE_4: "histogram",
      GIT_CONFIG_KEY_5: "diff.context",
      GIT_CONFIG_VALUE_5: "5",
      GIT_CONFIG_KEY_6: "diff.renames",
      GIT_CONFIG_VALUE_6: "copies",
      GIT_CONFIG_KEY_7: "diff.relative",
      GIT_CONFIG_VALUE_7: "true",
    };
    const r = spawnSync(
      NODE,
      [SCRIPT, "--verify", recPath, "--head", cFeat1, "--require-reviewer", "--cwd", gitRepo, "--json"],
      { encoding: "utf8", env: { ...process.env, ...adversarialEnv } },
    );
    expect(r.status).toBe(0);
    const body = JSON.parse(r.stdout);
    expect(body.ok).toBe(true);
    expect(body.findings).toEqual([]);
  });

  it("stays invariant under core.abbrev, core.quotePath, diff.interHunkContext, diff.suppressBlankEmpty, and diff.orderFile", () => {
    const cfgRepo = join(sandbox, "cfg-repo");
    mkdirSync(cfgRepo, { recursive: true });
    const g = (args: string[]) => execFileSync("git", args, { cwd: cfgRepo, encoding: "utf8" }).trim();
    g(["init", "-b", "main"]);
    g(["config", "user.email", "t@t"]);
    g(["config", "user.name", "t"]);
    // Include a non-ASCII (Chinese) filename, two nearby hunks separated by blank lines, and multiple files for orderFile testing.
    const multiHunkBefore = ["h1", "", "m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8", "", "h2", ""].join("\n");
    const multiHunkAfter = ["h1-mod", "", "m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8", "", "h2-mod", ""].join("\n");
    writeFileSync(join(cfgRepo, "a.txt"), multiHunkBefore);
    writeFileSync(join(cfgRepo, "z.txt"), "z0\n\nz1\n");
    writeFileSync(join(cfgRepo, "中文文件.txt"), "行1\n\n行2\n");
    g(["add", "."]);
    g(["commit", "-m", "init"]);
    const bSha = g(["rev-parse", "HEAD"]);
    writeFileSync(join(cfgRepo, "a.txt"), multiHunkAfter);
    writeFileSync(join(cfgRepo, "z.txt"), "z0-mod\n\nz1\n");
    writeFileSync(join(cfgRepo, "中文文件.txt"), "行1-改\n\n行2\n");
    g(["add", "."]);
    g(["commit", "-m", "edit"]);
    const hSha = g(["rev-parse", "HEAD"]);

    const orderFile = join(sandbox, "reverse-order.txt");
    writeFileSync(orderFile, "z.txt\n中文文件.txt\na.txt\n");

    const recPath = join(sandbox, "receipts/git-cfg-r2.json");
    const cleanEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    const rec = spawnSync(
      NODE,
      [SCRIPT, `${bSha}..${hSha}`, "--reviewer", "node-a", "--record", recPath, "--cwd", cfgRepo, "--json"],
      { encoding: "utf8", env: cleanEnv },
    );
    expect(rec.status).toBe(0);

    const knobs: Array<[string, string]> = [
      ["core.abbrev", "12"],
      ["core.abbrev", "no"],
      ["core.quotePath", "false"],
      ["diff.interHunkContext", "10"],
      ["diff.suppressBlankEmpty", "true"],
      ["diff.orderFile", orderFile],
    ];
    for (const [key, val] of knobs) {
      const env = {
        ...cleanEnv,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: key,
        GIT_CONFIG_VALUE_0: val,
      };
      const v = spawnSync(
        NODE,
        [SCRIPT, "--verify", recPath, "--head", hSha, "--require-reviewer", "--cwd", cfgRepo, "--json"],
        { encoding: "utf8", env },
      );
      expect(v.status, `expected --verify pass under ${key}=${val}: ${v.stdout} ${v.stderr}`).toBe(0);
      expect(JSON.parse(v.stdout).ok, `${key}=${val}`).toBe(true);
    }
  });

  it("uses full 40-char index hashes and verifies identically across two clones with different object counts", () => {
    // Verify canonical diff uses full 40-char index hashes (never object-count-dependent auto-abbrev).
    const fullIndexOut = execFileSync(
      "git",
      ["-c", "core.quotePath=true", "-c", "diff.suppressBlankEmpty=false", "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", "--diff-algorithm=myers", "-U3", "--no-relative", "-M50%", "--full-index", "--inter-hunk-context=0", "-O/dev/null", "--binary", cBase, cFeat1],
      { cwd: gitRepo, encoding: "utf8" },
    );
    const indexLines = fullIndexOut.split("\n").filter((l) => l.startsWith("index "));
    expect(indexLines.length).toBeGreaterThan(0);
    for (const line of indexLines) {
      expect(line).toMatch(/^index [0-9a-f]{40}\.\.[0-9a-f]{40}( \d+)?$/);
    }

    // Clone into a fresh repo and pad the original repo with many extra commits/blobs so git auto-abbrev differs (7 vs 8+ hex chars).
    const cloneRepo = join(sandbox, "clone-repo");
    execFileSync("git", ["clone", "--no-local", gitRepo, cloneRepo], { encoding: "utf8" });
    const g = (args: string[]) => execFileSync("git", args, { cwd: gitRepo, encoding: "utf8" }).trim();
    // Add 300 distinct blobs to inflate object count in gitRepo without changing cBase..cFeat1.
    for (let i = 0; i < 300; i++) {
      execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: gitRepo, input: `pad-blob-${i}-${"x".repeat(32)}\n`, encoding: "utf8" });
    }
    expect(g(["rev-parse", "--short", cFeat1]).length).toBeGreaterThanOrEqual(7);

    const recPath = join(sandbox, "receipts/cross-clone.json");
    const cleanEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    // Record in the padded repo with core.abbrev=12, verify in the fresh clone with core.abbrev=4.
    const rec = spawnSync(
      NODE,
      [SCRIPT, `${cBase}..${cFeat1}`, "--reviewer", "node-a", "--record", recPath, "--cwd", gitRepo, "--json"],
      { encoding: "utf8", env: { ...cleanEnv, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.abbrev", GIT_CONFIG_VALUE_0: "12" } },
    );
    expect(rec.status).toBe(0);
    expect(JSON.parse(rec.stdout).receipt.raw_diff_sha256).toBe(createHash("sha256").update(fullIndexOut).digest("hex"));
    const ver = spawnSync(
      NODE,
      [SCRIPT, "--verify", recPath, "--head", cFeat1, "--require-reviewer", "--cwd", cloneRepo, "--json"],
      { encoding: "utf8", env: { ...cleanEnv, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.abbrev", GIT_CONFIG_VALUE_0: "4" } },
    );
    expect(ver.status).toBe(0);
    const parsed = JSON.parse(ver.stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.findings).toEqual([]);
  });

  it("refuses unknown flags, duplicate flags, invalid combos, bad --cwd/directory receipt, invalid refs, and malformed receipt JSON with rc=2", () => {
    expect(gate([]).rc).toBe(2);
    expect(gate(["--bogus"]).rc).toBe(2);
    expect(gate([`${cBase}..${cFeat1}`, "--record"]).rc).toBe(2);
    expect(gate(["no-such-ref..HEAD"]).rc).toBe(2);
    expect(gate([`${cBase}..${cFeat1}`, "--head", cFeat1]).rc).toBe(2);
    expect(gate([`${cBase}..${cFeat1}`, "--reviewer", "a", "--reviewer", "b"]).rc).toBe(2);
    expect(gate([`${cBase}..${cFeat1}`, "--reviewer", "   "]).rc).toBe(2);
    expect(gate([`${cBase}..${cFeat1}`, "--json", "--json"]).rc).toBe(2);
    expect(gate([`${cBase}..${cFeat1}`, "--record", join(sandbox, "r1.json"), "--record", join(sandbox, "r2.json")]).rc).toBe(2);

    const recPath = join(sandbox, "receipts/cli-valid.json");
    expect(gate([`${cBase}..${cFeat1}`, "--reviewer", "r1", "--record", recPath, "--json"]).rc).toBe(0);
    expect(gate(["--verify", recPath, "--reviewer", "r2"]).rc).toBe(2);
    expect(gate(["--verify", recPath, "--verify", recPath]).rc).toBe(2);
    expect(gate(["--verify", recPath, "--head", cFeat1, "--head", cFeat2]).rc).toBe(2);
    expect(gate(["--verify", recPath, "--base", cBase, "--base", cMainMove]).rc).toBe(2);
    const verifyDir = gate(["--verify", sandbox]);
    expect(verifyDir.rc).toBe(2);
    expect(verifyDir.raw).toMatch(/receipt path is not a regular file/);

    // Missing --cwd and non-directory --cwd (regular file) both fail with rc=2 and clear diagnostic.
    const badCwd = spawnSync(NODE, [SCRIPT, `${cBase}..${cFeat1}`, "--cwd", join(sandbox, "no-such-dir")], {
      cwd: REPO,
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(badCwd.status).toBe(2);
    expect(badCwd.stderr).toMatch(/invalid --cwd directory/);

    const fileCwd = spawnSync(NODE, [SCRIPT, `${cBase}..${cFeat1}`, "--cwd", recPath], {
      cwd: REPO,
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(fileCwd.status).toBe(2);
    expect(fileCwd.stderr).toMatch(/invalid --cwd directory/);

    // Atomic write cleans up stray .tmp file when target path is an existing directory.
    const dirTarget = join(sandbox, "receipts/is-a-dir");
    mkdirSync(dirTarget, { recursive: true });
    const dirRec = gate([`${cBase}..${cFeat1}`, "--record", dirTarget]);
    expect(dirRec.rc).not.toBe(0);
    expect(readdirSync(join(sandbox, "receipts")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    expect(existsSync(dirTarget)).toBe(true);

    const badJson = join(sandbox, "bad.json");
    writeFileSync(badJson, "{not json");
    expect(gate(["--verify", badJson]).rc).toBe(2);
  });
});
