/**
 * #96 Now 门禁 G1–G9 落地的对照测试。
 * G4：commit-claims 对 5e4978d 形（声称 skills/ 但 diff 无）红、诚实提交绿。
 * G6：ratchet --write 拒绝缺失或不合格式的归因；合格归因只写入隔离基线。
 * G9：merge-check 对 ancestor/非 ancestor 判定。
 * G1/G7/G8：脚本在场 + bash -n 语法钉（内容语义由发布流程实跑）。
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, spawnSync, execSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve, join } from "node:path";

const REPO = resolve(__dirname, "../../../..");
// #98: bash 解析平台无关——GIT_BASH 优先，win 回退 Git 安装路径，其余平台用 PATH 里的 bash；
// 不可得时显式 skip（断言 skip 原因，不许静默绿）。
const BASH = process.env.GIT_BASH || (process.platform === "win32" ? "C:\\Program Files\\Git\\bin\\bash.exe" : "bash");
// #98: bash 解析平台无关——GIT_BASH 优先，win 回退 Git 安装路径，其余平台用 PATH 里的 bash；
// 不可得时显式 skip（断言 skip 原因，不许静默绿）。
const NODE = process.execPath;
const run = (args, opts = {}) => spawnSync(NODE, args, { encoding: "utf8", timeout: 60_000, cwd: REPO, ...opts });

// #96 既有红归因（shallow 克隆）：下列用例钉的是仓库自带的历史提交（5e4978d / a91a220 / 6e5d84e..830db22）。
// 浅克隆（git clone --depth / worktree 引用浅库）里这些对象不存在，被测工具只能报
// "Needed a single revision" 退 2，与被测语义无关——同上 bash 不可得的口径：显式 skip 并断言原因，不许静默绿。
const hasObject = (rev) => spawnSync("git", ["cat-file", "-e", rev + "^{commit}"], { cwd: REPO, encoding: "utf8" }).status === 0;
// 环境是否满足「完整历史」：浅克隆时下面四条依赖历史提交对象的用例无从成立。
const historyAvailable = () => ["5e4978d", "a91a220", "6e5d84e", "830db22"].every(hasObject);
// #96 修正（D）：元测试自己的前提**不能经 hasObject/historyAvailable**——那正是被守护的 skip 条件，
// 它一旦被改成恒 false，四条目标用例与本元测试一起跳过，静默变绿（变异 D 就是这样存活的）。
// 这里改用不经过它们的独立探针：先问浅克隆，再自己逐个 cat-file 一次。
const fullHistoryByIndependentProbe = (): boolean => {
  const shallow = spawnSync("git", ["rev-parse", "--is-shallow-repository"], { cwd: REPO, encoding: "utf8" });
  const mark = String(shallow.stdout || "").trim();
  if (shallow.status !== 0 || (mark !== "true" && mark !== "false")) return false;
  if (mark === "true") return false;
  for (const rev of ["5e4978d", "a91a220", "6e5d84e", "830db22"]) {
    const probe = spawnSync("git", ["cat-file", "-e", rev + "^{commit}"], { cwd: REPO, encoding: "utf8" });
    if (probe.status !== 0) return false;
  }
  return true;
};
// 每次 needHistory 的判定结果都记下来（名字 + 是否跳过），供末尾的元测试核对。
// 为什么需要：skip 条件一旦被写歪（放宽到正常环境也命中），套件会安静地变绿——
// 没有任何断言会失败。所以除了「skip 带原因」，还要能自证「环境正常时没有过度 skip」。
// 记录目标用例走到哪一步：skipped=因环境跳过；completed=全部断言跑完。
// completed 是关键——只记 skipped 抓不到「条件被改歪但用例仍走完」的情形（变异自证实测过）。
const historyDecisions = [];
const ranToEnd = (name) => {
  const d = historyDecisions.find((x) => x.name === name);
  if (d) d.completed = true;
};
const needHistory = (ctx, name, ...revs) => {
  const missing = revs.filter((r) => !hasObject(r));
  historyDecisions.push({ name, skipped: missing.length > 0, completed: false });
  if (missing.length) ctx.skip(`shallow clone: 历史对象 ${missing.join(", ")} 不在本克隆中（git fetch --unshallow 后即跑）`);
};

describe("#96 G4 commit-claims", () => {
  it("5e4978d shape: message names skills/… but diff touches none → rc1", (ctx) => {
    needHistory(ctx, "G4 5e4978d shape", "5e4978d");
    const r = run(["scripts/commit-claims.mjs", "5e4978d"]);
    expect(r.status).toBe(1);
    expect(String(r.stdout || "") + String(r.stderr || "")).toMatch(/skills\/ygl-trees-research/);
    ranToEnd("G4 5e4978d shape");
  });
  it("honest commit (message paths all in diff) → rc0", (ctx) => {
    needHistory(ctx, "G4 honest commit", "a91a220");
    const r = run(["scripts/commit-claims.mjs", "a91a220"]);
    expect(r.status).toBe(0);
    ranToEnd("G4 honest commit");
  });
  it("scratch repo: claimed-but-absent path in fresh commit → rc1; matched → rc0", () => {
    const root = mkdtempSync(join(tmpdir(), "ygl-g4-"));
    const git = (c) => execSync("git " + c, { cwd: root, encoding: "utf8" });
    git("-c init.defaultBranch=master init -q"); git("config user.email t@t"); git("config user.name t");
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(join(root, "docs", "a.md"), "x\n");
    writeFileSync(join(root, "README.md"), "r\n");
    git("add -A"); git("commit -q -m base");
    writeFileSync(join(root, "README.md"), "r2\n");
    git("add -A"); git('commit -q -m "fix: update docs/b.md section"'); // 声称 docs/b.md——不在 diff
    const bad = run(["scripts/commit-claims.mjs", "HEAD", "--root", root]);
    expect(bad.status).toBe(1);
    writeFileSync(join(root, "docs", "a.md"), "x2\n");
    git("add -A"); git('commit -q -m "touch docs/a.md"');
    const ok = run(["scripts/commit-claims.mjs", "HEAD", "--root", root]);
    expect(ok.status).toBe(0);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("G4 counts both paths of a rename and still rejects an unrelated claimed path", () => {
    const scratch = join(REPO, "tmp");
    mkdirSync(scratch, { recursive: true });
    const root = mkdtempSync(join(scratch, "ygl-g4-rename-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
      git("init", "-q");
      git("config", "user.email", "t@t");
      git("config", "user.name", "t");
      git("config", "diff.renames", "true");
      mkdirSync(join(root, "docs/reviews/archive"), { recursive: true });
      writeFileSync(join(root, "docs/reviews/a.md"), "original\n");
      git("add", "-A");
      git("commit", "-qm", "base");
      git("mv", "docs/reviews/a.md", "docs/reviews/archive/a.md");
      const claim = "docs: move docs/reviews/a.md to docs/reviews/archive/a.md";
      git("commit", "-qm", claim);
      const renamed = run(["scripts/commit-claims.mjs", "HEAD", "--root", root, "--json"]);
      expect(renamed.status, renamed.stdout).toBe(0);
      expect(JSON.parse(renamed.stdout)).toMatchObject({ ok: true, commits: 1, misses: [], exempted: [] });

      git("commit", "--amend", "-qm", claim + " and update docs/reviews/missing.md");
      const missing = run(["scripts/commit-claims.mjs", "HEAD", "--root", root, "--json"]);
      expect(missing.status, missing.stdout).toBe(1);
      expect(JSON.parse(missing.stdout).misses).toEqual([
        expect.objectContaining({ path: "docs/reviews/missing.md" }),
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  // #531（含 8ef12279 对 #534 的评审 3a–3c）：每条豁免都必须绑定到措辞所说的那个路径；
  // 对别的对象说「无改动 / 当工具提及 / 补记校验值」，不得连带放过同句里真实缺失的改动。
  describe("#531 G4 reference-only vs real change claims", () => {
    const scratchRepo = (prefix: string) => {
      mkdirSync(join(REPO, "tmp"), { recursive: true });
      const root = mkdtempSync(join(REPO, "tmp", prefix));
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
      git("init", "-q");
      git("config", "user.email", "t@t");
      git("config", "user.name", "t");
      const put = (rel: string, text = "x\n") => {
        mkdirSync(dirname(join(root, rel)), { recursive: true });
        writeFileSync(join(root, rel), text);
      };
      put("docs/a.md"); put("README.md"); put("scripts/gen.mjs"); put("scripts/tool.mjs");
      put("verify/meta.json"); put("src/feature.ts"); put("src/keep.ts"); put("src/leaked.ts");
      // The real repo has a top-level tests/ dir; G4 only inspects tokens whose first segment is a top-level entry.
      put("tests/.keep");
      git("add", "-A"); git("commit", "-qm", "base");
      const commit = (msg: string, ...files: string[]) => {
        for (const f of files) put(f, Math.random().toString(36).slice(2) + "\n");
        git("add", "-A"); git("commit", "-qm", msg);
      };
      const g4 = () => {
        const r = run(["scripts/commit-claims.mjs", "HEAD", "--root", root, "--json"]);
        return { rc: r.status, ...JSON.parse(r.stdout) };
      };
      return { root, git, put, commit, g4 };
    };
    const cleanup = (root: string) => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    // 造一个「某提交只改了 docs/a.md、却声称改了别的仓内文件」的 HEAD，并断言那个路径仍红。
    const expectRed = (prefix: string, msg: string, path: string, alsoChanged: string[] = []) => {
      const { root, commit, g4 } = scratchRepo(prefix);
      try {
        commit(msg, "docs/a.md", ...alsoChanged);
        const j = g4();
        expect(j.rc, JSON.stringify(j.misses)).toBe(1);
        expect(j.ok).toBe(false);
        // The claimed-but-unchanged path must be a miss, and must not have been exempted by any channel.
        expect(j.misses).toEqual(expect.arrayContaining([expect.objectContaining({ path })]));
        expect(j.exempted.filter((x: any) => x.path === path)).toEqual([]);
      } finally { cleanup(root); }
    };

    it("ancestor-pr: a carried PR block is exempt only when its title matches the ancestor commit that carried the path", () => {
      const { root, commit, g4 } = scratchRepo("ygl-g4-anc-");
      try {
        commit("feat: add src/feature.ts (#412)", "src/feature.ts");
        commit("feat: merge work (#416)\n\n* feat: add src/feature.ts (#412)\n- src/feature.ts: added in that PR\n\n- docs/a.md: updated here", "docs/a.md");
        const ok = g4();
        expect(ok).toMatchObject({ rc: 0, ok: true, misses: [] });
        expect(ok.exempted).toEqual([expect.objectContaining({ path: "src/feature.ts", via: "ancestor-pr", matched: expect.stringContaining("#412") })]);

        // Negative: the cited PR number has no commit in history.
        commit("feat: merge work (#417)\n\n* feat: missing (#999)\n- src/feature.ts: claimed\n\n- docs/a.md: updated here", "docs/a.md");
        expect(g4().misses).toEqual([expect.objectContaining({ path: "src/feature.ts" })]);

        // Negative: the cited PR exists but never touched the path.
        commit("feat: merge work (#418)\n\n* feat: add src/feature.ts (#412)\n- scripts/gen.mjs: claimed in that PR\n\n- docs/a.md: updated here", "docs/a.md");
        expect(g4().misses).toEqual([expect.objectContaining({ path: "scripts/gen.mjs" })]);
      } finally { cleanup(root); }
    });

    // 3c：单父提交不能靠一行伪造的「* … (#NNN)」标题借祖先 PR 的豁免——带入段的标题必须与祖先真实标题一致。
    it("ancestor-pr: a single-parent commit cannot borrow an ancestor PR exemption with a forged block title", () => {
      const { root, commit, g4 } = scratchRepo("ygl-g4-ancforge-");
      try {
        commit("feat: add src/feature.ts (#412)", "src/feature.ts");
        commit("fix: follow-up\n\n* feat: earlier (#412)\n- src/feature.ts: claimed again here\n- docs/a.md: note", "docs/a.md");
        const j = g4();
        expect(j.rc).toBe(1);
        expect(j.misses).toEqual([expect.objectContaining({ path: "src/feature.ts" })]);
        expect(j.exempted.filter((x: any) => x.path === "src/feature.ts")).toEqual([]);
      } finally { cleanup(root); }
    });

    it("reference-only: no-change statements, tool mentions and checksum notes are not claims (bound to the named path)", () => {
      const { root, commit, g4 } = scratchRepo("ygl-g4-ref-");
      try {
        commit("chore: tidy\n\n守则实测: docs/plan.md / scripts/gen.mjs 与 master diff 0 行。\n- docs/a.md: updated here", "docs/a.md");
        // Both slashed paths named in the one "diff 0 行" clause are exempt (the real 84b63871 shape names two).
        expect(g4()).toMatchObject({ rc: 0, misses: [] });
        expect(g4().exempted.map((x: any) => x.path).sort()).toEqual(["docs/plan.md", "scripts/gen.mjs"]);
        expect(g4().exempted.every((x: any) => x.via === "reference-only")).toBe(true);

        commit("chore: regen\n\nThe golden gate (verify-example) pins examples.generated.ts; the generated\nexamples must be regenerated via scripts/gen.mjs.\n- docs/a.md: updated here", "docs/a.md");
        expect(g4()).toMatchObject({ rc: 0, misses: [] });

        // The commit really does re-record verify/meta.json (the real 03cc37ec shape); only the tool named
        // after "for" is reference-only. verify/meta.json is NOT exempted by this wording — it is changed, so it is clean.
        commit("fix(meta): refresh verify/meta.json sha256 for scripts/gen.mjs\n\n- docs/a.md: re-recorded", "docs/a.md", "verify/meta.json");
        const rec = g4();
        expect(rec).toMatchObject({ rc: 0, misses: [] });
        expect(rec.exempted).toEqual([expect.objectContaining({ path: "scripts/gen.mjs", via: "reference-only" })]);

        // Control for the anchor cases above: the same wording with no line anchor is reference-only.
        commit("docs: regenerate via scripts/tool.mjs\n\n- docs/a.md: note", "docs/a.md");
        expect(g4()).toMatchObject({ rc: 0, misses: [] });
        expect(g4().exempted).toEqual([expect.objectContaining({ path: "scripts/tool.mjs", via: "reference-only" })]);

        // Positive: colon and uppercase no-change predicates still exempt directly named paths.
        commit("chore: colon diff 0\n\nfix: scripts/gen.mjs: diff 0 行\n- docs/a.md: note", "docs/a.md");
        expect(g4()).toMatchObject({ rc: 0, misses: [] });
        expect(g4().exempted).toEqual([expect.objectContaining({ path: "scripts/gen.mjs", via: "reference-only" })]);
        commit("chore: uppercase\n\nfix: scripts/gen.mjs BYTE-IDENTICAL\n- docs/a.md: note", "docs/a.md");
        expect(g4()).toMatchObject({ rc: 0, misses: [] });
        expect(g4().exempted).toEqual([expect.objectContaining({ path: "scripts/gen.mjs", via: "reference-only" })]);

        // Positive: every complement the comment promises is reachable — including the ones where the predicate
        // already consumed the preposition (identical to / same as), which the round-4 note found unreachable.
        for (const tail of ["is identical to master", "is same as master", "byte-identical to master", "diff 0 行 vs base", "diff 0 行 in this commit"]) {
          commit(`chore: tail ${tail}\n\nfix: scripts/gen.mjs ${tail}\n- docs/a.md: note`, "docs/a.md");
          expect(g4(), tail).toMatchObject({ rc: 0, misses: [] });
          expect(g4().exempted, tail).toEqual([expect.objectContaining({ path: "scripts/gen.mjs", via: "reference-only" })]);
        }
        // Positive: a clause boundary that introduces a NEW subject ends the statement; what follows is not its tail.
        // This is the real 84b63871 / b33f2192 shape (semicolon, then a flattened newline and a path subject).
        commit("docs(g11): resubmit\n\n守则实测: ratchet-baseline.json / docs/plan.md / README.md / verify/meta.json 与 master diff 0 行；\ndocs/a.md: 收口。 (#415)", "docs/a.md");
        expect(g4()).toMatchObject({ rc: 0, misses: [] });
        // The whole same-subject chain is exempt (the real commit exempts all three); the new subject after the
        // boundary (docs/a.md) is a real change, so it is clean rather than exempt.
        // Only slash-bearing members are ever judged: root filenames without '/' (ratchet-baseline.json, README.md)
        // are not extracted at all (header exemption ④), so they never appear as exempted.
        expect(g4().exempted.map((x: any) => x.path).sort()).toEqual(["docs/plan.md", "verify/meta.json"]);
        expect(g4().exempted.every((x: any) => x.via === "reference-only")).toBe(true);

        // Negative: the same filename in a real change claim (no exempting wording).
        commit("fix: harden scripts/gen.mjs arg validation\n\n- docs/a.md: note only", "docs/a.md");
        expect(g4().misses).toEqual([expect.objectContaining({ path: "scripts/gen.mjs" })]);
      } finally { cleanup(root); }
    });

    it("reference-only: a verified absent file is an independent historical path-state statement", () => {
      const { root, commit, g4 } = scratchRepo("ygl-g4-absent-");
      try {
        // Historical squash messages preserve literal backslash-n boundaries.
        commit("docs: archived review\n\n守则实测: scripts/gen.mjs / verify/meta.json 与 master diff 0 行；\\ndocs/plan-archive.md 不存在；G11 docs_active_bytes 817286/880000", "docs/a.md");
        const j = g4();
        expect(j).toMatchObject({ rc: 0, ok: true, misses: [] });
        expect(j.exempted.map((x: any) => x.path).sort()).toEqual(["scripts/gen.mjs", "verify/meta.json"]);
        expect(j.exempted.every((x: any) => x.via === "reference-only")).toBe(true);
      } finally { cleanup(root); }
    });

    // 3a：豁免措辞必须直接指向该路径；对别的对象说的话，不连带豁免同句里的真实缺失。
    it.each([
      ["no-unrelated about another object", "- src/leaked.ts hardened; no unrelated schema changes in this pass", "src/leaked.ts"],
      ["byte-identical said about another file", "fix: adjust src/keep.ts and src/leaked.ts; src/keep.ts is byte-identical", "src/leaked.ts"],
      ["regenerated via names the tool, not the leak", "Golden examples were regenerated via scripts/gen.mjs and src/leaked.ts was updated.", "src/leaked.ts"],
      ["refresh sha256 for names the tool, not the leak", "fix(meta): refresh verify/meta.json sha256 for scripts/gen.mjs; src/leaked.ts follows", "src/leaked.ts", ["verify/meta.json"]],
      ["untouched earlier, a real change claim later", "scripts/gen.mjs stays untouched.\n\nthis commit changes scripts/gen.mjs", "scripts/gen.mjs"],
      // #534 round-2 review (node-a): commas, "and", and parentheses in the same clause must never sweep another path into reference-only.
      ["comma after byte-identical", "fix: src/keep.ts is byte-identical, src/leaked.ts fixed", "src/leaked.ts"],
      ["and after byte-identical", "fix: src/keep.ts is byte-identical and src/leaked.ts was rewritten", "src/leaked.ts"],
      ["bare byte-identical + comma", "fix: src/keep.ts byte-identical, src/leaked.ts hardened against null input", "src/leaked.ts"],
      ["change claim before comma + byte-identical", "fix(parser): src/leaked.ts rejects empty input, src/keep.ts byte-identical", "src/leaked.ts"],
      ["change claim with parenthesized byte-identical", "- src/leaked.ts: rejects empty input (src/keep.ts byte-identical)", "src/leaked.ts"],
      ["identical-to + comma does not exempt neighbor", "fix: src/keep.ts is identical to master, src/leaked.ts updated", "src/leaked.ts"],
      ["diff 0 行 + Chinese comma does not exempt neighbor", "fix: src/keep.ts 与 master diff 0 行，src/leaked.ts 重写", "src/leaked.ts"],
      // #534 round-3 review: an exception qualifier after the no-change predicate means a real change.
      ["byte-identical except", "fix: src/leaked.ts byte-identical except the null guard", "src/leaked.ts"],
      ["identical to apart from", "fix: src/leaked.ts is identical to master apart from the retry loop", "src/leaked.ts"],
      ["Chinese 除了", "fix: src/leaked.ts 与 master 一致（除了空值判断）", "src/leaked.ts"],
      ["diff 0 行 以外", "fix: src/leaked.ts diff 0 行以外的逻辑重写", "src/leaked.ts"],
      ["slash chain mixed with prose word", "fix: src/leaked.ts / rewritten / src/keep.ts byte-identical", "src/leaked.ts"],
      // #534 round-4 review: the exception blacklist is replaced by a tail whitelist; these synonym forms mean a real change.
      ["byte-identical aside from", "fix: src/leaked.ts byte-identical aside from the guard", "src/leaked.ts"],
      ["byte-identical excluding", "fix: src/leaked.ts byte-identical excluding the guard", "src/leaked.ts"],
      ["identical to besides", "fix: src/leaked.ts is identical to master besides the retry loop", "src/leaked.ts"],
      ["parenthesized aside", "fix: src/leaked.ts byte-identical (the null guard aside)", "src/leaked.ts"],
      ["Chinese comma 只改", "fix: src/leaked.ts 与 master 一致，只改了空值判断", "src/leaked.ts"],
      ["Chinese 但 no comma", "fix: src/leaked.ts 与 master 一致但空值判断重写", "src/leaked.ts"],
      // #534 round-5 review: a clause boundary only separates subjects. The same exception wording moved
      // behind 。/；/a newline/a blank line (or a literal backslash-n left by squash tooling) is still this
      // subject's continuation and must not exempt it.
      ["Chinese period 只改", "fix: src/leaked.ts 与 master 一致。只改了空值判断", "src/leaked.ts"],
      ["Chinese semicolon 但", "fix: src/leaked.ts 与 master 一致；但空值判断重写", "src/leaked.ts"],
      ["exception in the next paragraph", "fix: src/leaked.ts byte-identical\n\nexcept the null guard", "src/leaked.ts"],
      ["但 in the next paragraph", "fix: src/leaked.ts 与 master 一致\n\n但空值判断重写", "src/leaked.ts"],
      ["next-paragraph exception followed by a list item", "fix: src/leaked.ts byte-identical\n\nexcept the null guard\n\n- docs/a.md: note", "src/leaked.ts"],
      ["newline 只改", "fix: src/leaked.ts 与 master 一致\n只改了空值判断", "src/leaked.ts"],
      ["literal backslash-n 只改", "fix: src/leaked.ts 与 master 一致。\n只改了空值判断", "src/leaked.ts"],
      ["English period excluding", "fix: src/leaked.ts byte-identical. excluding the guard", "src/leaked.ts"],
      ["semicolon then a complement and a real change", "fix: src/leaked.ts is byte-identical; as before, but the guard was rewritten", "src/leaked.ts"],
      // #534 round-6: common slash-bearing prose is not a new repository-path subject.
      ["slash abbreviation after a sentence boundary", "fix: src/leaked.ts 与 master 一致。N/A 但空值判断重写", "src/leaked.ts"],
      ["slash conjunction after a sentence boundary", "fix: src/leaked.ts 与 master 一致。and/or 只改了空值判断", "src/leaked.ts"],
      ["technical abbreviation after a semicolon", "fix: src/leaked.ts byte-identical; I/O path rewritten", "src/leaked.ts"],
      ["fraction in a list item", "fix: src/leaked.ts 与 master 一致。\n- 1/2 只改了空值判断", "src/leaked.ts"],
      // Guards for the reachable tail whitelist: a whitelisted complement never covers an exception that follows.
      ["identical to + exception", "fix: src/leaked.ts is identical to master except the null guard", "src/leaked.ts"],
      ["same as + 但", "fix: src/leaked.ts is same as master but the guard changed", "src/leaked.ts"],
      ["as before + except", "fix: src/leaked.ts byte-identical as before except the guard", "src/leaked.ts"],
      ["vs master + rewritten", "fix: src/leaked.ts vs master was rewritten", "src/leaked.ts"],
      // Same flattened shape as the real 84b63871, but the sentence after the boundary is an exception with a path:
      // it opens with 但 (not a subject), so the no-change clause must not exempt docs/plan.md.
      ["flattened ; then 但 + path", "守则实测: ratchet-baseline.json / docs/plan.md 与 master diff 0 行；\n但 docs/plan.md 的验收口径重写", "docs/plan.md"],
    ])("reference-only is bound to its object: %s", (_name, msg, path, alsoChanged) => {
      // The one path the message claims without changing must be red, even though the same sentence
      // says something exempting about a different file.
      expectRed("ygl-g4-bound-", msg as string, path as string, (alsoChanged as string[] | undefined) ?? []);
    });

    // 3b：带行号/锚点的引用是对文件具体内容的精确主张；不论带不带反引号，都不被 untouched 放过。
    it.each([
      "docs: cite untouched `scripts/tool.mjs:99`",
      "docs: cite untouched scripts/tool.mjs:99",
      "docs: scripts/tool.mjs:99 is untouched",
      "docs: cite untouched `scripts/tool.mjs`",
      // The sentence carries wording that WOULD exempt the path; only the line anchor keeps it red.
      "docs: refresh verify/meta.json sha256 for scripts/tool.mjs:99",
      // The same path is named both plainly (covered by exempting wording) and with a line anchor:
      // one anchored occurrence keeps the whole path a change claim.
      "docs: regenerate via scripts/tool.mjs (see scripts/tool.mjs:99)",
      "docs: refresh verify/meta.json sha256 for scripts/tool.mjs; the citation at scripts/tool.mjs:99 is stale",
    ])("a line-anchored or untouched citation stays red: %s", (msg) => {
      expectRed("ygl-g4-anchor-", msg, "scripts/tool.mjs");
    });

    it("suffix: a bare tail path resolves only to a single changed file with that suffix; zero or many candidates stay red", () => {
      const { root, commit, g4 } = scratchRepo("ygl-g4-suffix-");
      try {
        // The real #531 shape: the tail shares no leading segment with the full path.
        commit("fix(rust): add tests/asof_form.rs", "rust/yglverify/tests/asof_form.rs");
        const one = g4();
        expect(one).toMatchObject({ rc: 0, ok: true, misses: [] });
        expect(one.exempted).toEqual([expect.objectContaining({ path: "tests/asof_form.rs", via: "suffix", matched: "rust/yglverify/tests/asof_form.rs" })]);

        // Negative: two changed files share the tail → ambiguous, not resolved.
        commit("fix(rust): update tests/asof_form.rs again", "rust/yglverify/tests/asof_form.rs", "other/crate/tests/asof_form.rs");
        expect(g4().misses).toEqual([expect.objectContaining({ path: "tests/asof_form.rs" })]);

        // Negative: a same-tail file exists in the tree but was NOT changed in this commit.
        commit("fix: adjust tests/asof_form.rs and document it\n\n- docs/a.md: note", "docs/a.md");
        expect(g4().misses).toEqual([expect.objectContaining({ path: "tests/asof_form.rs" })]);
      } finally { cleanup(root); }
    });
  });


  it("G4 CLI parser: supports flag ordering, repeatable --allow, strict prefix boundary, and rc2 usage guards", () => {
    const root = mkdtempSync(join(tmpdir(), "ygl-g4-cli-"));
    try {
      const git = (c: string) => execSync("git " + c, { cwd: root, encoding: "utf8" });
      git("init -q"); git("config user.email t@t"); git("config user.name t");
      mkdirSync(join(root, "docs"), { recursive: true });
      mkdirSync(join(root, "docs-extra"), { recursive: true });
      writeFileSync(join(root, "docs/a.md"), "a\n");
      writeFileSync(join(root, "docs-extra/x.md"), "x\n");
      writeFileSync(join(root, "README.md"), "r\n");
      git("add -A"); git("commit -q -m base");
      writeFileSync(join(root, "README.md"), "r2\n");
      git("add -A"); git('commit -q -m "fix: mentions docs/a.md and docs-extra/x.md"');

      // --allow before <target> and --root before <target> must not steal <target>
      const siblingNotExempt = run(["scripts/commit-claims.mjs", "--allow", "docs", "--root", root, "HEAD", "--json"]);
      expect(siblingNotExempt.status).toBe(1);
      const j1 = JSON.parse(siblingNotExempt.stdout);
      expect(j1.ok).toBe(false);
      expect(j1.misses.map((m: any) => m.path)).toEqual(["docs-extra/x.md"]);
      expect(j1.exempted).toHaveLength(1);
      expect(j1.exempted[0]).toMatchObject({ path: "docs/a.md", via: "allow", matched: "docs" });

      // Repeatable --allow covers both paths cleanly
      const bothOk = run(["scripts/commit-claims.mjs", "--allow", "docs", "--allow", "docs-extra/x.md", "--root", root, "HEAD", "--json"]);
      expect(bothOk.status).toBe(0);
      const j2 = JSON.parse(bothOk.stdout);
      expect(j2.ok).toBe(true);
      expect(j2.exempted).toHaveLength(2);

      // Bad CLI usage -> rc=2
      const unknownOnly = run(["scripts/commit-claims.mjs", "--unknown"]);
      expect(unknownOnly.status).toBe(2);
      expect(unknownOnly.stderr).toMatch(/unknown option/);
      for (const badArgs of [
        [],
        ["HEAD", "EXTRA"],
        ["--unknown", "HEAD"],
        ["--allow", "--json", "HEAD"],
        ["--root", "--json", "HEAD"],
        ["--record", "--json", "HEAD"],
        ["--root", root, "--root", root, "HEAD"],
        ["--record", join(root, "a.json"), "--record", join(root, "b.json"), "HEAD"],
      ]) {
        expect(run(["scripts/commit-claims.mjs", ...badArgs]).status, JSON.stringify(badArgs)).toBe(2);
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("G4 --allow-at exempts only the exact commit and path and records its use", () => {
    const scratch = join(REPO, "tmp");
    mkdirSync(scratch, { recursive: true });
    const root = mkdtempSync(join(scratch, "ygl-g4-allow-at-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
      git("init", "-q");
      git("config", "user.email", "t@t");
      git("config", "user.name", "t");
      mkdirSync(join(root, "docs"));
      writeFileSync(join(root, "docs/index.md"), "index\n");
      writeFileSync(join(root, "README.md"), "base\n");
      git("add", "-A");
      git("commit", "-qm", "base");
      const base = git("rev-parse", "HEAD");
      const write = (content: string, msg: string) => {
        writeFileSync(join(root, "README.md"), content);
        git("commit", "-qam", msg);
        return git("rev-parse", "HEAD");
      };
      const reference = write("reference\n", "docs: follow docs/guide and cite docs/index.md");
      const claim = write("claim\n", "docs: update docs/guide");
      const nestedClaim = write("nested\n", "docs: follow docs/guide and update docs/guide/detail.md");
      const rule = reference + ":docs/guide";
      const nestedRule = nestedClaim + ":docs/guide";
      const receipt = join(root, "g4.json");
      const audit = run(["scripts/commit-claims.mjs", base + "..HEAD", "--root", root,
        "--allow-at", rule, "--allow-at", nestedRule, "--json", "--record", receipt]);
      expect(audit.status, audit.stdout + audit.stderr).toBe(1);
      const result = JSON.parse(audit.stdout);
      expect(result).toMatchObject({
        ok: false, allow_at: [rule, nestedRule],
        misses: [{ commit: nestedClaim, path: "docs/guide/detail.md" }, { commit: claim, path: "docs/guide" },
          { commit: reference, path: "docs/index.md" }],
        exempted: [
          { commit: nestedClaim, path: "docs/guide", via: "allow-at", matched: "docs/guide" },
          { commit: reference, path: "docs/guide", via: "allow-at", matched: "docs/guide" },
        ],
      });
      expect(JSON.parse(readFileSync(receipt, "utf8"))).toEqual(result);

      const outside = run(["scripts/commit-claims.mjs", claim, "--allow-at", rule, "--root", root, "--json"]);
      expect(outside.status, outside.stdout + outside.stderr).toBe(2);
      expect(JSON.parse(outside.stdout)).toMatchObject({ ok: false, error: expect.stringContaining("outside the audit range") });
      for (const invalid of ["HEAD:docs/guide", reference + ":", reference + ":/docs/guide", reference + ":docs/../guide"]) {
        const bad = run(["scripts/commit-claims.mjs", claim, "--allow-at", invalid, "--root", root]);
        expect(bad.status, bad.stdout + bad.stderr).toBe(2);
        expect(bad.stderr).toContain("--allow-at");
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("G4 --json and --record emit auditable evidence, handle empty ranges cleanly, and fail cleanly on invalid refs", () => {
    const root = mkdtempSync(join(tmpdir(), "ygl-g4-rec-"));
    try {
      const git = (c: string) => execSync("git " + c, { cwd: root, encoding: "utf8" });
      git("init -q"); git("config user.email t@t"); git("config user.name t");
      mkdirSync(join(root, "docs"), { recursive: true });
      writeFileSync(join(root, "docs/a.md"), "a\n");
      writeFileSync(join(root, "README.md"), "r\n");
      git("add -A"); git("commit -q -m base");
      writeFileSync(join(root, "README.md"), "r2\n");
      git("add -A"); git('commit -q -m "fix: read docs/a.md" -m "reads: docs/a.md"');

      // Empty range HEAD..HEAD and reversed range HEAD..HEAD~1 fail closed (rc=2) by default
      for (const emptyRange of ["HEAD..HEAD", "HEAD..HEAD~1"]) {
        const empty = run(["scripts/commit-claims.mjs", emptyRange, "--root", root, "--json"]);
        expect(empty.status, emptyRange + "\n" + empty.stderr).toBe(2);
        const emptyJson = JSON.parse(empty.stdout);
        expect(emptyJson).toMatchObject({ gate: "G4", ok: false, commits: 0, allow_empty: false, misses: [], exempted: [] });
        expect(emptyJson.error).toMatch(/empty range/i);
      }

      // Explicit --allow-empty opts into passing an empty range cleanly (rc=0)
      const emptyAllowed = run(["scripts/commit-claims.mjs", "HEAD..HEAD", "--allow-empty", "--root", root, "--json"]);
      expect(emptyAllowed.status, emptyAllowed.stderr).toBe(0);
      expect(JSON.parse(emptyAllowed.stdout)).toMatchObject({ gate: "G4", ok: true, commits: 0, allow_empty: true, misses: [], exempted: [] });

      // Invalid ref and non-commit object (tree hash) -> clean rc=2 JSON error
      const treeHash = execFileSync("git", ["rev-parse", "HEAD^{tree}"], { cwd: root, encoding: "utf8" }).trim();
      for (const badRef of ["nonexistent-ref-xyz", treeHash]) {
        const invalid = run(["scripts/commit-claims.mjs", badRef, "--root", root, "--json"]);
        expect(invalid.status, badRef).toBe(2);
        const invalidJson = JSON.parse(invalid.stdout);
        expect(invalidJson).toMatchObject({ gate: "G4", ok: false, commits: 0 });
        expect(invalidJson.error).toBeTruthy();
      }

      // reads: exemption audited in --record artifact
      const recFile = join(root, "out/g4-evidence.json");
      const rec = run(["scripts/commit-claims.mjs", "HEAD", "--root", root, "--record", recFile, "--json"]);
      expect(rec.status, rec.stderr).toBe(0);
      const recorded = JSON.parse(readFileSync(recFile, "utf8"));
      expect(recorded).toEqual(JSON.parse(rec.stdout));
      expect(recorded.ok).toBe(true);
      expect(recorded.exempted).toHaveLength(1);
      expect(recorded.exempted[0]).toMatchObject({ path: "docs/a.md", via: "reads", matched: "docs/a.md" });
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("G4 release range v0.129.0..v0.130.0 audits e8600f2f read-mention cleanly with --allow verify/meta.json", (ctx) => {
    const hasTags = spawnSync("git", ["rev-parse", "--verify", "v0.129.0^{commit}"], { cwd: REPO }).status === 0
      && spawnSync("git", ["rev-parse", "--verify", "v0.130.0^{commit}"], { cwd: REPO }).status === 0;
    if (!hasTags) { ctx.skip("release tags v0.129.0..v0.130.0 not present in clone"); return; }

    const raw = run(["scripts/commit-claims.mjs", "v0.129.0..v0.130.0", "--json"]);
    expect(raw.status).toBe(1);
    const jRaw = JSON.parse(raw.stdout);
    expect(jRaw).toMatchObject({ gate: "G4", ok: false, commits: 52 });
    expect(jRaw.misses).toHaveLength(1);
    expect(jRaw.misses[0]).toMatchObject({ short: "e8600f2f", path: "verify/meta.json" });

    const allowed = run(["scripts/commit-claims.mjs", "--allow", "verify/meta.json", "v0.129.0..v0.130.0", "--json"]);
    expect(allowed.status, allowed.stderr).toBe(0);
    const jOk = JSON.parse(allowed.stdout);
    expect(jOk).toMatchObject({ gate: "G4", ok: true, commits: 52, misses: [] });
    expect(jOk.exempted).toHaveLength(1);
    expect(jOk.exempted[0]).toMatchObject({ short: "e8600f2f", path: "verify/meta.json", via: "allow", matched: "verify/meta.json" });
  });

  it("G4 release range v0.130.0..a36a2d26 preserves verified historical no-change statements", (ctx) => {
    const refs = ["v0.130.0", "a36a2d26573cff659749446ef36e46b98cb970d3"];
    if (refs.some(ref => spawnSync("git", ["rev-parse", "--verify", ref + "^{commit}"], { cwd: REPO }).status !== 0)) {
      ctx.skip("historical release objects not present in clone"); return;
    }
    const result = run(["scripts/commit-claims.mjs", refs.join(".."), "--json"]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const receipt = JSON.parse(result.stdout);
    expect(receipt).toMatchObject({ gate: "G4", ok: true, commits: 150, misses: [], allow: [] });
    expect(receipt.exempted).toEqual(expect.arrayContaining([
      expect.objectContaining({ short: "b33f2192", path: "docs/plan.md" }),
      expect.objectContaining({ short: "84b63871", path: "docs/plan.md" }),
      expect.objectContaining({ short: "84b63871", path: "verify/meta.json" }),
    ]));
  });

  it("G4 handles clean merge commits, deduplicates normalized misses per commit, and strips backtick line refs", () => {
    const scratch = join(REPO, "tmp");
    mkdirSync(scratch, { recursive: true });
    const root = mkdtempSync(join(scratch, "ygl-g4-merge-dedup-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
      git("-c", "init.defaultBranch=master", "init", "-q");
      git("config", "user.email", "t@t");
      git("config", "user.name", "t");
      mkdirSync(join(root, "docs"), { recursive: true });
      mkdirSync(join(root, "scripts"), { recursive: true });
      writeFileSync(join(root, "docs/guide.md"), "v1\n");
      writeFileSync(join(root, "scripts/tool.mjs"), "v1\n");
      git("add", "-A");
      git("commit", "-qm", "init docs/guide.md and scripts/tool.mjs");

      // 1) Clean two-parent merge commit: changed paths from the merged branch must match,
      // while an unmerged claimed path still fails closed.
      git("checkout", "-qb", "topic");
      writeFileSync(join(root, "docs/guide.md"), "v2\n");
      git("commit", "-qam", "docs: update docs/guide.md");
      git("checkout", "-q", "master");
      writeFileSync(join(root, "scripts/tool.mjs"), "v2\n");
      git("commit", "-qam", "chore: update scripts/tool.mjs");
      git("merge", "--no-ff", "-q", "-m", "merge: bring in `docs/guide.md:1-2` and `docs/guide.md#L1-L2`", "topic");
      const mergeOk = run(["scripts/commit-claims.mjs", "HEAD", "--root", root, "--json"]);
      expect(mergeOk.status, mergeOk.stdout + mergeOk.stderr).toBe(0);
      expect(JSON.parse(mergeOk.stdout)).toMatchObject({ ok: true, commits: 1, misses: [] });

      // 2) Merge commit claiming an untouched file still fails, and repeated forms of the same path
      // (bare + punctuation + backtick line ref) are deduplicated to one miss per commit.
      git("checkout", "-qb", "topic-bad");
      writeFileSync(join(root, "docs/guide.md"), "v3\n");
      git("commit", "-qam", "docs: update docs/guide.md");
      git("checkout", "-q", "master");
      writeFileSync(join(root, "scripts/tool.mjs"), "v3\n");
      git("commit", "-qam", "chore: update scripts/tool.mjs");
      git(
        "merge",
        "--no-ff",
        "-q",
        "-m",
        "merge: touches docs/guide.md but falsely claims `scripts/missing.mjs`, scripts/missing.mjs., and `scripts/missing.mjs:42`",
        "topic-bad"
      );
      const mergeBad = run(["scripts/commit-claims.mjs", "HEAD", "--root", root, "--json"]);
      expect(mergeBad.status).toBe(1);
      const badJson = JSON.parse(mergeBad.stdout);
      expect(badJson.ok).toBe(false);
      expect(badJson.misses).toHaveLength(1);
      expect(badJson.misses[0]).toMatchObject({ path: "scripts/missing.mjs" });

      // 3) Backticked path:line / path#L... matches when the file IS modified and fails when it is NOT.
      writeFileSync(join(root, "docs/guide.md"), "v4\n");
      git("commit", "-qam", "docs: edit `docs/guide.md:12`, `docs/guide.md:12:5`, and `docs/guide.md#L12-L20`");
      const lineRefOk = run(["scripts/commit-claims.mjs", "HEAD", "--root", root, "--json"]);
      expect(lineRefOk.status, lineRefOk.stdout + lineRefOk.stderr).toBe(0);

      writeFileSync(join(root, "docs/guide.md"), "v5\n");
      git("commit", "-qam", "docs: cite untouched `scripts/tool.mjs:99` and `scripts/tool.mjs#L1-L5`");
      const lineRefBad = run(["scripts/commit-claims.mjs", "HEAD", "--root", root, "--json"]);
      expect(lineRefBad.status).toBe(1);
      const lineBadJson = JSON.parse(lineRefBad.stdout);
      expect(lineBadJson.misses).toHaveLength(1);
      expect(lineBadJson.misses[0]).toMatchObject({ path: "scripts/tool.mjs" });

      // 4) Merge commit must diff ONLY against first parent: a file changed on master (second-parent diff only)
      // must NOT satisfy a merge message claiming it was modified by the merge.
      git("checkout", "-qb", "topic-second-parent");
      writeFileSync(join(root, "docs/topic.md"), "topic\n");
      git("add", "docs/topic.md");
      git("commit", "-qm", "docs: add docs/topic.md");
      git("checkout", "-q", "master");
      writeFileSync(join(root, "docs/master.md"), "master\n");
      git("add", "docs/master.md");
      git("commit", "-qm", "docs: add docs/master.md");
      git("merge", "--no-ff", "-q", "-m", "merge: brings docs/topic.md and falsely claims docs/master.md", "topic-second-parent");
      const secondParentMiss = run(["scripts/commit-claims.mjs", "HEAD", "--root", root, "--json"]);
      expect(secondParentMiss.status, secondParentMiss.stdout + secondParentMiss.stderr).toBe(1);
      const secondParentJson = JSON.parse(secondParentMiss.stdout);
      expect(secondParentJson.misses).toHaveLength(1);
      expect(secondParentJson.misses[0]).toMatchObject({ path: "docs/master.md" });

      // 5) Real tracked file whose name ends with a line-anchor suffix (e.g. docs/master.md#L12)
      // must NOT be collapsed into docs/master.md when only docs/master.md was modified.
      writeFileSync(join(root, "docs/master.md#L12"), "literal anchor file\n");
      git("add", "docs/master.md#L12");
      git("commit", "-qm", "docs: add `docs/master.md#L12`");
      const realAnchorAdd = run(["scripts/commit-claims.mjs", "HEAD", "--root", root, "--json"]);
      expect(realAnchorAdd.status, realAnchorAdd.stdout + realAnchorAdd.stderr).toBe(0);

      writeFileSync(join(root, "docs/master.md"), "master v2\n");
      git("commit", "-qam", "docs: falsely claims `docs/master.md#L12` while only touching docs/master.md");
      const realAnchorMiss = run(["scripts/commit-claims.mjs", "HEAD", "--root", root, "--json"]);
      expect(realAnchorMiss.status, realAnchorMiss.stdout + realAnchorMiss.stderr).toBe(1);
      const realAnchorJson = JSON.parse(realAnchorMiss.stdout);
      expect(realAnchorJson.misses).toHaveLength(1);
      expect(realAnchorJson.misses[0]).toMatchObject({ path: "docs/master.md#L12" });

      // Meanwhile, a non-existent line anchor (#L99) on docs/master.md still normalizes to docs/master.md.
      writeFileSync(join(root, "docs/master.md"), "master v3\n");
      git("commit", "-qam", "docs: update `docs/master.md#L99`");
      const virtualAnchorOk = run(["scripts/commit-claims.mjs", "HEAD", "--root", root, "--json"]);
      expect(virtualAnchorOk.status, virtualAnchorOk.stdout + virtualAnchorOk.stderr).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe("#96 G6 ratchet attribution", () => {
  it.each([[30, 0], [230, 1]])("counts every bundle file, including %i-byte nested chunks", (chunkBytes, expectedRc) => {
    mkdirSync(join(REPO, "tmp"), { recursive: true });
    const root = mkdtempSync(join(REPO, "tmp/ratchet-payload-"));
    try {
      for (const dir of ["scripts", "dist/bundle/nested", "dist/apps/web/dist"]) mkdirSync(join(root, dir), { recursive: true });
      writeFileSync(join(root, "scripts/ratchet.mjs"), readFileSync(join(REPO, "scripts/ratchet.mjs")));
      const entry = 'console.log("fixture-version");';
      writeFileSync(join(root, "dist/bundle/bin.cjs"), entry);
      writeFileSync(join(root, "dist/bundle/nested/payload.cjs"), "x".repeat(chunkBytes));
      writeFileSync(join(root, "dist/apps/web/dist/index.html"), "x");
      const baseline = JSON.stringify({ version: 1, metrics: { bundle_bytes: { value: 200 }, web_dist_bytes: { value: 1 }, cold_start_ms: { value: 10000 } } });
      writeFileSync(join(root, "ratchet-baseline.json"), baseline);
      const r = run([join(root, "scripts/ratchet.mjs"), "--json"], { cwd: root });
      expect(r.error).toBeUndefined(); expect(r.signal).toBeNull();
      expect(r.status, r.stdout + r.stderr).toBe(expectedRc);
      const report = JSON.parse(r.stdout);
      expect(report.report.find((m: any) => m.metric === "bundle_bytes").value).toBe(Buffer.byteLength(entry) + chunkBytes);
      expect(readFileSync(join(root, "ratchet-baseline.json"), "utf8")).toBe(baseline);
    } finally { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  });

  function withAttributionFixture(check: (script: string, baselinePath: string, original: string, root: string) => void) {
    mkdirSync(join(REPO, "tmp"), { recursive: true });
    const root = mkdtempSync(join(REPO, "tmp/ratchet-attribution-"));
    try {
      mkdirSync(join(root, "scripts"));
      const script = join(root, "scripts/ratchet.mjs");
      const baselinePath = join(root, "ratchet-baseline.json");
      const original = JSON.stringify({ version: 1, _note: "fixture note", metrics: {} });
      writeFileSync(script, readFileSync(join(REPO, "scripts/ratchet.mjs")));
      writeFileSync(baselinePath, original);
      check(script, baselinePath, original, root);
    } finally { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  }

  it("scopes a ratchet relock to the requested metric and its attribution", () => {
    withAttributionFixture((script, baselinePath, _original, root) => {
      const baseline = {
        version: 1, node: "fixture-node", platform: "fixture-platform", measured_at: "baseline time",
        _attribution: "#83: previous attribution", _note: "fixture note",
        metrics: {
          bundle_bytes: { value: 1000, measured_at: "bundle time" },
          web_dist_bytes: { value: 2, measured_at: "web time" },
          cold_start_ms: { value: 100, by_platform: { linux: { value: 98 }, darwin: { value: 96 } } },
        },
      };
      const original = JSON.stringify(baseline);
      writeFileSync(baselinePath, original);
      const reason = "#96: web payload +4 B";
      for (const flags of [
        ["--metric", "web_dist_bytes"],
        ["--write", "--metric"],
        ["--write", "--metric=web_dist_bytes"],
        ["--write", "--metric", "unknown"],
        ["--write", "--metric", "web_dist_bytes", "--metric", "bundle_bytes"],
      ]) {
        const r = run([script, "--reason", reason, ...flags]);
        expect(r.status, JSON.stringify(flags) + "\n" + r.stderr).toBe(2);
        expect(r.stderr).toContain("--metric");
        expect(readFileSync(baselinePath, "utf8")).toBe(original);
      }

      // Only the selected metric's artifact is needed for a scoped write.
      mkdirSync(join(root, "dist/apps/web/dist"), { recursive: true });
      writeFileSync(join(root, "dist/apps/web/dist/index.html"), "123456");
      const r = run([script, "--write", "--reason", reason, "--metric", "web_dist_bytes", "--json"]);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(JSON.parse(r.stdout)).toMatchObject({ ok: true, report: [{ metric: "web_dist_bytes", value: 6, status: "accepted" }] });
      expect(JSON.parse(readFileSync(baselinePath, "utf8"))).toEqual({
        ...baseline,
        _attribution: reason,
        metrics: {
          ...baseline.metrics,
          web_dist_bytes: { value: 6, tolerance_rel: 0.02, method: "sum-file-sizes-recursive", measured_at: expect.any(String) },
        },
      });
    });
  });

  it("rejects a misspelled write selector even when all three metrics can run", () => {
    withAttributionFixture((script, baselinePath, _original, root) => {
      for (const dir of ["dist/bundle", "dist/apps/web/dist"]) mkdirSync(join(root, dir), { recursive: true });
      writeFileSync(join(root, "dist/bundle/bin.cjs"), 'console.log("fixture-version");');
      writeFileSync(join(root, "dist/apps/web/dist/index.html"), "123456");
      const original = Buffer.from(JSON.stringify({
        version: 1,
        metrics: { bundle_bytes: { value: 1 }, web_dist_bytes: { value: 1 }, cold_start_ms: { value: 1 } },
      }) + "\n");
      writeFileSync(baselinePath, original);
      const r = run([script, "--write", "--reason", "#96: fixture relock", "--metirc", "web_dist_bytes"]);
      expect(r.status, r.stdout + r.stderr).toBe(2);
      expect(r.stderr).toContain("--metirc");
      expect(readFileSync(baselinePath)).toEqual(original);
    });
  });

  it("invalid --write attribution exits rc2 before loading the bundle and leaves baseline untouched", () => {
    withAttributionFixture((script, baselinePath, original) => {
      for (const flags of [[], ["--reason"], ["--reason", "   "], ["--reason", "bundle grew"],
        ["--reason", "bundle: grew 7 B"], ["--reason", ": bundle +7 B"], ["--reason", "#83:   "],
        ["--reason", "d-invalid: bundle +7 B"], ["--reason", "#83: bundle +7 B", "--reason", "free text"]]) {
        const r = run([script, "--write", ...flags]);
        expect(r.status, JSON.stringify(flags) + "\n" + r.stderr).toBe(2);
        expect(r.stderr).toMatch(/--reason.*<ruling id>: <attribution>/);
        expect(readFileSync(baselinePath, "utf8")).toBe(original);
      }
    });
  });

  it("writes exact attribution and keeps the note in the isolated baseline", () => {
    withAttributionFixture((script, baselinePath, _original, root) => {
      for (const dir of ["dist/bundle", "dist/apps/web/dist"]) mkdirSync(join(root, dir), { recursive: true });
      writeFileSync(join(root, "dist/bundle/bin.cjs"), 'console.log("fixture-version");');
      writeFileSync(join(root, "dist/apps/web/dist/index.html"), "x");
      for (const reason of ["#83: bundle +7 B; drift +2 B", "d-1234abcd: bundle +7 B", "direct-1234abcdef01: notes: bundle +7 B"]) {
        const r = run([script, "--write", "--reason", reason, "--json"]);
        expect(r.status, reason + "\n" + r.stderr).toBe(0);
        expect(JSON.parse(r.stdout)).toMatchObject({ ok: true });
        expect(JSON.parse(readFileSync(baselinePath, "utf8"))).toMatchObject({ _attribution: reason, _note: "fixture note" });
      }
    });
  });

  it("#385: resolves per-platform cold_start_ms baselines, falls back cleanly, and keeps byte metrics platform-independent", () => {
    withAttributionFixture((script, baselinePath, _original, root) => {
      for (const dir of ["dist/bundle", "dist/apps/web/dist"]) mkdirSync(join(root, dir), { recursive: true });
      const entry = 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15); console.log("fixture-version");';
      writeFileSync(join(root, "dist/bundle/bin.cjs"), entry);
      writeFileSync(join(root, "dist/apps/web/dist/index.html"), "x");
      const baseline = JSON.stringify({
        version: 1,
        _note: "fixture note",
        metrics: {
          bundle_bytes: { value: Buffer.byteLength(entry) },
          web_dist_bytes: { value: 1 },
          cold_start_ms: {
            value: 5000,
            by_platform: {
              darwin: { value: 8000, measured_at: "2026-11-13T18:40:00.899Z", method: "warm2-min7-retry-once" },
              linux: { value: 6000, measured_at: "2026-11-13T18:40:00.899Z", method: "warm2-min7-retry-once" },
              win32: { value: 1, measured_at: "2026-12-06T19:29:42.000Z", method: "warm2-min7-retry-once" },
              solaris: { value: "not-a-number", measured_at: "2026-11-13T18:40:00.899Z", method: "warm2-min7-retry-once" },
            },
          },
        },
      });
      writeFileSync(baselinePath, baseline);

      const okDarwin = run([script, "--platform", "darwin", "--json"], { cwd: root });
      expect(okDarwin.status, okDarwin.stdout + okDarwin.stderr).toBe(0);
      const darwinJson = JSON.parse(okDarwin.stdout);
      expect(darwinJson.report.find((m: any) => m.metric === "cold_start_ms")).toMatchObject({
        base: 8000,
        platform: "darwin",
        base_source: "darwin",
        status: "tightened",
      });
      expect(darwinJson.report.find((m: any) => m.metric === "bundle_bytes")).toMatchObject({
        base: Buffer.byteLength(entry),
        status: "held",
      });
      expect(darwinJson.report.find((m: any) => m.metric === "bundle_bytes").platform).toBeUndefined();

      const fallbackFreebsd = run([script, "--platform", "freebsd", "--json"], { cwd: root });
      expect(fallbackFreebsd.status, fallbackFreebsd.stdout + fallbackFreebsd.stderr).toBe(0);
      const freebsdJson = JSON.parse(fallbackFreebsd.stdout);
      expect(freebsdJson.report.find((m: any) => m.metric === "cold_start_ms")).toMatchObject({
        base: 5000,
        platform: "freebsd",
        base_source: "default",
      });

      const nonNumericSolaris = run([script, "--platform", "solaris", "--json"], { cwd: root });
      expect(nonNumericSolaris.status, nonNumericSolaris.stdout + nonNumericSolaris.stderr).toBe(0);
      const solarisJson = JSON.parse(nonNumericSolaris.stdout);
      expect(solarisJson.report.find((m: any) => m.metric === "cold_start_ms")).toMatchObject({
        base: 5000,
        platform: "solaris",
        base_source: "default",
      });

      const failWin = run([script, "--platform", "win32", "--json"], { cwd: root });
      expect(failWin.status, failWin.stdout + failWin.stderr).toBe(1);
      const winJson = JSON.parse(failWin.stdout);
      expect(winJson.ok).toBe(false);
      expect(winJson.report.find((m: any) => m.metric === "cold_start_ms")).toMatchObject({
        base: 1,
        tolerance: 0,
        platform: "win32",
        base_source: "win32",
        status: "regressed",
        retried: true,
      });
      expect(readFileSync(baselinePath, "utf8")).toBe(baseline);
    });
  });

  it("#385: --write updates only host platform cold_start_ms without clobbering other platforms or legacy fallback", () => {
    withAttributionFixture((script, baselinePath, _original, root) => {
      for (const dir of ["dist/bundle", "dist/apps/web/dist"]) mkdirSync(join(root, dir), { recursive: true });
      writeFileSync(join(root, "dist/bundle/bin.cjs"), 'console.log("fixture-version");');
      writeFileSync(join(root, "dist/apps/web/dist/index.html"), "x");
      const hostPlat = process.platform;
      const siblings = ["darwin", "linux", "win32"].filter((p) => p !== hostPlat);
      const oldStamp = "2026-11-13T18:40:00.899Z";
      const siblingEntries: Record<string, any> = {};
      for (const s of siblings) siblingEntries[s] = { value: 75, measured_at: oldStamp, method: "warm2-min7-retry-once" };
      writeFileSync(
        baselinePath,
        JSON.stringify({
          version: 1,
          _note: "keep-note",
          metrics: {
            bundle_bytes: { value: 10 },
            web_dist_bytes: { value: 1 },
            cold_start_ms: {
              value: 80,
              measured_at: oldStamp,
              method: "warm2-min7-retry-once",
              by_platform: {
                ...siblingEntries,
                [hostPlat]: { value: 9999, measured_at: oldStamp, method: "warm2-min7-retry-once" },
              },
            },
          },
        }),
      );

      const r = run([script, "--write", "--reason", "#385: relock host cold start", "--json"], { cwd: root });
      expect(r.status, r.stdout + r.stderr).toBe(0);
      const written = JSON.parse(readFileSync(baselinePath, "utf8"));
      expect(written.platform).toBe(hostPlat);
      expect(written._attribution).toBe("#385: relock host cold start");
      expect(written._note).toBe("keep-note");
      expect(written.metrics.cold_start_ms.value).toBe(80);
      expect(written.metrics.cold_start_ms.measured_at).toBe(oldStamp);
      for (const s of siblings) expect(written.metrics.cold_start_ms.by_platform[s]).toEqual(siblingEntries[s]);
      expect(written.metrics.cold_start_ms.by_platform[hostPlat].value).not.toBe(9999);
      expect(written.metrics.cold_start_ms.by_platform[hostPlat].measured_at).not.toBe(oldStamp);
      expect(written.metrics.cold_start_ms.by_platform[hostPlat].method).toBe("warm2-min7-retry-once");

      // Legacy baseline without by_platform: --write with explicit host --platform seeds by_platform[hostPlat] while preserving legacy value
      writeFileSync(
        baselinePath,
        JSON.stringify({
          version: 1,
          _note: "legacy-note",
          metrics: {
            bundle_bytes: { value: 10 },
            web_dist_bytes: { value: 1 },
            cold_start_ms: { value: 999, measured_at: oldStamp, method: "warm2-min7-retry-once" },
          },
        }),
      );
      const rLegacy = run([script, "--write", "--platform", hostPlat, "--reason", "#385: seed host from legacy", "--json"], { cwd: root });
      expect(rLegacy.status, rLegacy.stdout + rLegacy.stderr).toBe(0);
      const legacyWritten = JSON.parse(readFileSync(baselinePath, "utf8"));
      expect(legacyWritten.metrics.cold_start_ms.value).toBe(999);
      expect(legacyWritten.metrics.cold_start_ms.measured_at).toBe(oldStamp);
      expect(legacyWritten.metrics.cold_start_ms.by_platform[hostPlat].value).toBeTypeOf("number");
      expect(legacyWritten.metrics.cold_start_ms.by_platform[hostPlat].value).not.toBe(999);
      expect(legacyWritten.metrics.cold_start_ms.by_platform[hostPlat].measured_at).not.toBe(oldStamp);
      expect(legacyWritten._note).toBe("legacy-note");
    });
  });

  it("#385: --write with a foreign --platform exits rc2 and refuses cross-platform overwrite", () => {
    withAttributionFixture((script, baselinePath, original) => {
      const foreign = process.platform === "win32" ? "linux" : "win32";
      const r = run([script, "--write", "--platform", foreign, "--reason", "#385: foreign write probe"]);
      expect(r.status, r.stdout + r.stderr).toBe(2);
      expect(r.stderr).toMatch(/cannot be combined with --write/);
      expect(readFileSync(baselinePath, "utf8")).toBe(original);
    });
  });

  it("#385: invalid --platform exits rc2 before touching bundle or baseline", () => {
    withAttributionFixture((script, baselinePath, original) => {
      for (const flags of [
        ["--platform"],
        ["--platform", "--json"],
        ["--platform", ""],
        ["--platform", "../escape"],
        ["--platform", "__proto__"],
        ["--platform", "constructor"],
        ["--platform", "win32", "--platform", "linux"],
        ["--platform=linux"],
      ]) {
        const r = run([script, ...flags]);
        expect(r.status, JSON.stringify(flags) + "\n" + r.stderr).toBe(2);
        expect(r.stderr).toMatch(/--platform requires one valid platform name/);
        expect(readFileSync(baselinePath, "utf8")).toBe(original);
      }
    });
  });

  it("#96 G6: keeps --json stdout pure when metrics tighten or seed, rejects invalid read-only/duplicate CLI args with rc2, and writes atomic --record receipts", () => {
    withAttributionFixture((script, baselinePath, original, root) => {
      for (const dir of ["dist/bundle", "dist/apps/web/dist"]) mkdirSync(join(root, dir), { recursive: true });
      const entry = 'console.log("fixture-version");';
      writeFileSync(join(root, "dist/bundle/bin.cjs"), entry);
      writeFileSync(join(root, "dist/apps/web/dist/index.html"), "123456");

      // 1) Read-only and duplicate CLI errors exit rc2 without touching baseline or writing a receipt.
      const badReceipt = join(root, "receipts/should-not-exist.json");
      const dirTarget = join(root, "receipts/existing-dir");
      mkdirSync(dirTarget, { recursive: true });
      const symlinkTarget = join(root, "receipts/baseline-link.json");
      if (process.platform !== "win32") symlinkSync(baselinePath, symlinkTarget);
      for (const flags of [
        ["--bogus"],
        ["--reason", "#96: forgot --write"],
        ["--reason=#96: eq-form"],
        ["--json", "--json"],
        ["--write", "--write", "--reason", "#96: dup write"],
        ["--record"],
        ["--record", "   "],
        ["--record", "--json"],
        ["--record", badReceipt, "--record", badReceipt],
        ["--record=" + badReceipt],
        ["--record", dirTarget],
        ["--record", baselinePath],
        ["--record", "ratchet-baseline.json"],
        ["--write", "--reason", "#96: collide baseline", "--record", baselinePath],
        ...(process.platform !== "win32" ? [["--record", symlinkTarget], ["--write", "--reason", "#96: collide symlink", "--record", symlinkTarget]] : []),
      ]) {
        const r = run([script, ...flags], { cwd: root });
        expect(r.status, JSON.stringify(flags) + "\n" + r.stderr).toBe(2);
        expect(readFileSync(baselinePath, "utf8")).toBe(original);
        expect(existsSync(badReceipt)).toBe(false);
      }

      // 2) Seeded baseline under --json produces pure parseable JSON (no leading human prose).
      const seededRun = run([script, "--json"], { cwd: root });
      expect(seededRun.status, seededRun.stdout + seededRun.stderr).toBe(0);
      expect(seededRun.stdout.trimStart().startsWith("{")).toBe(true);
      const seededBody = JSON.parse(seededRun.stdout);
      expect(seededBody.ok).toBe(true);
      expect(seededBody.report.every((m: any) => m.status === "seeded")).toBe(true);

      // 3) Tightened check + --record writes atomic ygl-g6-ratchet/1 receipt with baseline_sha256 and pure --json stdout.
      const passBaseline = JSON.stringify({
        version: 1,
        metrics: {
          bundle_bytes: { value: Buffer.byteLength(entry) + 500 },
          web_dist_bytes: { value: 6 },
          cold_start_ms: { value: 10000 },
        },
      });
      writeFileSync(baselinePath, passBaseline);
      const passRecPath = join(root, "receipts/pass.json");
      const passRun = run([script, "--json", "--record", passRecPath], { cwd: root });
      expect(passRun.status, passRun.stdout + passRun.stderr).toBe(0);
      expect(passRun.stdout.trimStart().startsWith("{")).toBe(true);
      const passStdout = JSON.parse(passRun.stdout);
      expect(passStdout).toMatchObject({ ok: true, record_path: passRecPath });
      const passReceipt = JSON.parse(readFileSync(passRecPath, "utf8"));
      expect(passReceipt).toMatchObject({
        schema: "ygl-g6-ratchet/1",
        gate: "G6",
        ok: true,
        mode: "check",
        platform: process.platform,
        baseline_sha256: createHash("sha256").update(passBaseline).digest("hex"),
      });
      expect(passReceipt.report.find((m: any) => m.metric === "bundle_bytes")?.status).toBe("tightened");
      expect(readdirSync(join(root, "receipts")).filter((f) => f.endsWith(".tmp"))).toEqual([]);

      // 4) Regression still writes --record receipt with ok: false and exits rc1.
      const failBaseline = JSON.stringify({
        version: 1,
        metrics: {
          bundle_bytes: { value: 1 },
          web_dist_bytes: { value: 6 },
          cold_start_ms: { value: 10000 },
        },
      });
      writeFileSync(baselinePath, failBaseline);
      const failRecPath = join(root, "receipts/fail.json");
      const failRun = run([script, "--json", "--record", failRecPath], { cwd: root });
      expect(failRun.status, failRun.stdout + failRun.stderr).toBe(1);
      expect(JSON.parse(failRun.stdout).ok).toBe(false);
      const failReceipt = JSON.parse(readFileSync(failRecPath, "utf8"));
      expect(failReceipt).toMatchObject({ schema: "ygl-g6-ratchet/1", gate: "G6", ok: false, mode: "check" });
      expect(failReceipt.report.find((m: any) => m.metric === "bundle_bytes")?.status).toBe("regressed");

      // 5) Scoped --write --record persists baseline atomically and records attribution + updated baseline_sha256.
      const writeRecPath = join(root, "receipts/write.json");
      const reason = "#96: lock web_dist_bytes in fixture";
      const writeRun = run([script, "--write", "--reason", reason, "--metric", "web_dist_bytes", "--record", writeRecPath, "--json"], { cwd: root });
      expect(writeRun.status, writeRun.stdout + writeRun.stderr).toBe(0);
      expect(JSON.parse(writeRun.stdout)).toMatchObject({ ok: true, record_path: writeRecPath });
      const writeReceipt = JSON.parse(readFileSync(writeRecPath, "utf8"));
      const updatedBaselineRaw = readFileSync(baselinePath);
      expect(writeReceipt).toMatchObject({
        schema: "ygl-g6-ratchet/1",
        gate: "G6",
        ok: true,
        mode: "write",
        attribution: reason,
        metric: "web_dist_bytes",
        baseline_sha256: createHash("sha256").update(updatedBaselineRaw).digest("hex"),
      });
      expect(readdirSync(root).filter((f) => f.endsWith(".tmp"))).toEqual([]);
      expect(readdirSync(join(root, "receipts")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    });
  });
});

describe("#96 G9 merge-check", () => {
  it("ancestor sha → rc0; non-ancestor (scratch orphan) → rc1", (ctx) => {
    needHistory(ctx, "G9 ancestor sha", "a91a220");
    const ok = run(["scripts/merge-check.mjs", "a91a220", "HEAD"]);
    expect([0]).toContain(ok.status); // a91a220 is an ancestor of current HEAD
    const root = mkdtempSync(join(tmpdir(), "ygl-g9-"));
    const git = (c) => execSync("git " + c, { cwd: root, encoding: "utf8" });
    git("-c init.defaultBranch=master init -q"); git("config user.email t@t"); git("config user.name t");
    writeFileSync(join(root, "a"), "1"); git("add -A"); git("commit -q -m a");
    git("checkout -q -b orphan"); execSync("git commit -q --allow-empty -m o", { cwd: root, encoding: "utf8" });
    git("checkout -q master");
    const orphan = git("rev-parse orphan").trim();
    // merge-check doesn't take --root; run via cwd instead
    const bad2 = spawnSync(NODE, [join(REPO, "scripts", "merge-check.mjs"), orphan, "master"], { encoding: "utf8", timeout: 30_000, cwd: root });
    expect(bad2.status).toBe(1);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    ranToEnd("G9 ancestor sha");
  });

  it("rejects bad flags, extra args, --github-master mixing, and invalid/non-commit refs with rc=2 without writing receipt", () => {
    const root = mkdtempSync(join(tmpdir(), "ygl-g9-cli-"));
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "empty.gitconfig"), GIT_ALLOW_PROTOCOL: "file" };
    for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) delete env[key];
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
    const call = (...args: string[]) => run([join(REPO, "scripts", "merge-check.mjs"), ...args], { cwd: root, env });
    try {
      git("init", "-q", "-b", "master");
      git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "init", "--allow-empty");
      const c1 = git("rev-parse", "HEAD");
      const tree = git("rev-parse", "HEAD^{tree}");
      const rec = join(root, "should-not-exist.json");

      for (const badArgs of [
        [],
        ["--unknown"],
        ["--json"],
        ["--record"],
        ["--record", "--json", c1],
        ["--record", ""],
        ["--record", rec, "--record", rec, c1],
        ["--json", "--json", c1, "HEAD"],
        [c1, "HEAD", "extra", "--record", rec],
        ["--github-master", "--json"],
        ["--github-master", c1],
        ["--github-master", "--record", rec],
        ["--github-master", "--github-master"],
      ]) {
        const r = call(...badArgs);
        expect(r.status, JSON.stringify(badArgs) + "\n" + r.stderr).toBe(2);
        expect(r.stdout).toBe("");
        expect(existsSync(rec)).toBe(false);
      }

      for (const [badArgs, label] of [
        [[`${"deadbeef".repeat(5)}`, "--record", rec], /invalid target commit ref/],
        [[tree, "HEAD", "--record", rec], /invalid target commit ref/],
        [[c1, "refs/heads/no-such-base", "--record", rec], /invalid base commit ref/],
        [[c1, tree, "--record", rec], /invalid base commit ref/],
      ] as [string[], RegExp][]) {
        const r = call(...badArgs);
        expect(r.status, JSON.stringify(badArgs) + "\n" + r.stderr).toBe(2);
        expect(r.stdout).toBe("");
        expect(r.stderr).toMatch(label);
        expect(existsSync(rec)).toBe(false);
      }
    } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  });

  it("emits --json and atomic --record receipts for ok, not-ancestor, and github-master-unavailable", () => {
    const github = "https://github.com/NelsonLongxiang/ygl-trees.git";
    const root = mkdtempSync(join(tmpdir(), "ygl-g9-rec-"));
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "empty.gitconfig"), GIT_ALLOW_PROTOCOL: "file" };
    for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) delete env[key];
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
    const call = (...args: string[]) => run([join(REPO, "scripts", "merge-check.mjs"), ...args], { cwd: root, env });
    try {
      git("init", "-q", "-b", "master");
      git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "base", "--allow-empty");
      const old = git("rev-parse", "HEAD");
      git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "master", "--allow-empty");
      const master = git("rev-parse", "HEAD");
      git("init", "-q", "--bare", "master.git");
      git("push", "./master.git", "HEAD:refs/heads/master");
      git("config", `url.${join(root, "master.git").replace(/\\/g, "/")}.insteadOf`, github);
      git("checkout", "-q", "-b", "diverged", old);
      git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "diverged", "--allow-empty");
      const diverged = git("rev-parse", "HEAD");

      const recDir = join(root, "receipts", "g9");
      const okFile = join(recDir, "ok.json");
      const rOk = call(old.slice(0, 8), "--json", "--record", okFile);
      expect(rOk.status, rOk.stderr).toBe(0);
      const jOk = JSON.parse(rOk.stdout);
      expect(jOk).toEqual(JSON.parse(readFileSync(okFile, "utf8")));
      expect(jOk).toMatchObject({
        schema: "ygl-g9-merge-check/1",
        gate: "G9",
        ok: true,
        ancestor: true,
        reason: "ok",
        commit: old,
        base_input: "github-master",
        base_source: "github-master",
        base_commit: master,
      });
      expect(Number.isNaN(Date.parse(jOk.at))).toBe(false);

      const failFile = join(recDir, "fail.json");
      const rFail = call(diverged, "master", "--json", "--record", failFile);
      expect(rFail.status, rFail.stderr).toBe(1);
      const jFail = JSON.parse(rFail.stdout);
      expect(jFail).toEqual(JSON.parse(readFileSync(failFile, "utf8")));
      expect(jFail).toMatchObject({
        schema: "ygl-g9-merge-check/1",
        gate: "G9",
        ok: false,
        ancestor: false,
        reason: "not-ancestor",
        commit: diverged,
        base_input: "master",
        base_source: "explicit",
        base_commit: master,
      });

      git("--git-dir=master.git", "update-ref", "-d", "refs/heads/master");
      const unavailFile = join(recDir, "unavail.json");
      const rUnavail = call(master, "--json", "--record", unavailFile);
      expect(rUnavail.status, rUnavail.stderr).toBe(1);
      const jUnavail = JSON.parse(rUnavail.stdout);
      expect(jUnavail).toEqual(JSON.parse(readFileSync(unavailFile, "utf8")));
      expect(jUnavail).toMatchObject({
        schema: "ygl-g9-merge-check/1",
        gate: "G9",
        ok: false,
        ancestor: false,
        reason: "github-master-unavailable",
        commit: master,
        base_input: "github-master",
        base_source: "github-master",
        base_commit: null,
      });

      // Atomic write leaves no stray .tmp files behind.
      expect(readdirSync(recDir).sort()).toEqual(["fail.json", "ok.json", "unavail.json"]);
    } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  });
});

describe("#96 G9 new topic against GitHub master", () => {
  const zero = "0".repeat(40);
  const github = "https://github.com/NelsonLongxiang/ygl-trees.git";

  it("uses GitHub master for a new branch, while preserving existing-ref, tag and deletion behavior", (ctx) => {
    const bash = spawnSync(BASH, ["--version"], { encoding: "utf8" });
    if (bash.error?.code === "ENOENT") { ctx.skip(`bash not resolvable (${BASH})`); return; }
    expect(bash.status).toBe(0);
    const root = mkdtempSync(join(tmpdir(), "ygl-g9-topic-"));
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "empty.gitconfig"),
      GIT_ALLOW_PROTOCOL: "file", YGL_SKIP_HOOKS: "1" };
    // Inherit no push/worktree context and allow only local file transport.
    for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) delete env[key];
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
    const hook = (local: string, remote: string, old = zero) => spawnSync(BASH, [join(REPO, ".githooks/pre-push"), "origin", "fixture"], {
      cwd: root, env, encoding: "utf8", timeout: 15_000, input: `refs/heads/topic ${local} ${remote} ${old}\n`,
    });
    const verify = (...args: string[]) => run([join(REPO, "scripts/merge-check.mjs"), ...args], { cwd: root, env });
    const expectRc = (r: ReturnType<typeof hook>, rc: number, diagnostic: RegExp) => {
      expect(r.error).toBeUndefined();
      expect(r.signal).toBeNull();
      const output = r.stdout + r.stderr;
      expect(r.status, output).toBe(rc);
      expect(output).toMatch(diagnostic);
    };
    try {
      git("init", "-q", "-b", "master");
      git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "first", "--allow-empty");
      const old = git("rev-parse", "HEAD");
      git("remote", "add", "origin", "https://gitee.com/fixture/mirror.git");
      git("update-ref", "refs/remotes/origin/master", old);
      git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "master advances", "--allow-empty");
      const master = git("rev-parse", "HEAD");
      git("init", "-q", "--bare", "master.git");
      git("push", "./master.git", "HEAD:refs/heads/master");
      git("config", `url.${join(root, "master.git").replace(/\\/g, "/")}.insteadOf`, github);
      git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "topic", "--allow-empty");
      const topic = git("rev-parse", "HEAD");
      mkdirSync(join(root, "scripts"));
      writeFileSync(join(root, "scripts/merge-check.mjs"), readFileSync(join(REPO, "scripts/merge-check.mjs")));

      expectRc(hook(old, "refs/heads/new-topic"), 1, /G9 NEW BRANCH.*GitHub master/);
      expectRc(hook(topic, "refs/heads/new-topic"), 0, /G9 ancestor guard already ran/);
      expectRc(verify(master), 0, new RegExp(`is an ancestor of ${master} `));
      expectRc(verify(topic), 1, /not on the trunk/);
      expectRc(verify(old, "origin/master"), 0, /origin\/master/);
      expectRc(hook(old, "refs/heads/existing", master), 1, /G9 NON-FAST-FORWARD/);
      expectRc(hook(topic, "refs/heads/existing", master), 0, /G9 ancestor guard already ran/);
      // If GitHub cannot provide a baseline, fail closed on creation only.
      git("--git-dir=master.git", "update-ref", "-d", "refs/heads/master");
      expectRc(hook(topic, "refs/heads/new-topic"), 1, /GitHub master unavailable/);
      expectRc(hook(zero, "refs/heads/existing", master), 0, /G9 ancestor guard already ran/);
      expectRc(hook(old, "refs/tags/new-tag"), 0, /G9 ancestor guard already ran/);
    } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  }, 60_000);

  it("enforces canonical GitHub master when updating existing refs/heads/master on a stale mirror", (ctx) => {
    const bash = spawnSync(BASH, ["--version"], { encoding: "utf8" });
    if (bash.error?.code === "ENOENT") { ctx.skip(`bash not resolvable (${BASH})`); return; }
    expect(bash.status).toBe(0);
    const root = mkdtempSync(join(tmpdir(), "ygl-g9-master-update-"));
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "empty.gitconfig"),
      GIT_ALLOW_PROTOCOL: "file", YGL_SKIP_HOOKS: "1" };
    for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) delete env[key];
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
    const hook = (local: string, remote: string, old: string) => spawnSync(BASH, [join(REPO, ".githooks/pre-push"), "origin", "fixture"], {
      cwd: root, env, encoding: "utf8", timeout: 15_000, input: `refs/heads/master ${local} ${remote} ${old}\n`,
    });
    const expectRc = (r: ReturnType<typeof hook>, rc: number, diagnostic: RegExp) => {
      expect(r.error).toBeUndefined();
      expect(r.signal).toBeNull();
      const output = r.stdout + r.stderr;
      expect(r.status, output).toBe(rc);
      expect(output).toMatch(diagnostic);
    };
    try {
      git("init", "-q", "-b", "master");
      git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "stale-mirror-tip", "--allow-empty");
      const staleMirrorTip = git("rev-parse", "HEAD");
      git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "github-master", "--allow-empty");
      const githubMaster = git("rev-parse", "HEAD");
      git("init", "-q", "--bare", "master.git");
      git("push", "./master.git", "HEAD:refs/heads/master");
      git("config", `url.${join(root, "master.git").replace(/\\/g, "/")}.insteadOf`, github);
      git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "ahead-of-github", "--allow-empty");
      const aheadOfGithub = git("rev-parse", "HEAD");
      git("checkout", "-q", "-b", "diverged-from-mirror", staleMirrorTip);
      git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "mirror-only", "--allow-empty");
      const divergedFromMirror = git("rev-parse", "HEAD");
      mkdirSync(join(root, "scripts"));
      writeFileSync(join(root, "scripts/merge-check.mjs"), readFileSync(join(REPO, "scripts/merge-check.mjs")));

      // Fast-forward over stale mirror tip, but missing canonical GitHub master → MUST be blocked even with YGL_SKIP_HOOKS=1.
      expectRc(hook(divergedFromMirror, "refs/heads/master", staleMirrorTip), 1, /G9 MASTER TRUNK.*GitHub master/);
      // Commits that descend from both stale mirror tip and canonical GitHub master pass.
      expectRc(hook(githubMaster, "refs/heads/master", staleMirrorTip), 0, /G9 ancestor guard already ran/);
      expectRc(hook(aheadOfGithub, "refs/heads/master", staleMirrorTip), 0, /G9 ancestor guard already ran/);
      // If GitHub master is unavailable, pushing to refs/heads/master fails closed, while non-master existing refs still check remote tip only.
      git("--git-dir=master.git", "update-ref", "-d", "refs/heads/master");
      expectRc(hook(aheadOfGithub, "refs/heads/master", staleMirrorTip), 1, /GitHub master unavailable/);
      expectRc(hook(aheadOfGithub, "refs/heads/existing-feature", staleMirrorTip), 0, /G9 ancestor guard already ran/);
    } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  }, 60_000);
});

describe("#96 G1/G7/G8 script surfaces", () => {
  it("gate scripts exist and pass bash -n / node --check", (ctx) => {
    for (const f of ["scripts/post-release-check.mjs", "scripts/merge-check.mjs", "scripts/commit-claims.mjs", "scripts/mutation-pins.mjs", "scripts/ratchet.mjs", "scripts/real-calls.mjs"]) {
      const r = run(["--check", join(REPO, f)]);
      expect(r.status, f).toBe(0);
    }
    const releaseDoc = readFileSync(join(REPO, "docs", "release.md"), "utf8");
    for (const token of [
      "G1", "scripts/offline-gate.sh",
      "G2", "G3",
      "G4", "scripts/commit-claims.mjs",
      "G5", "scripts/mutation-pins.mjs", "docs/reviews/mutation-pins.md",
      "G6", "scripts/ratchet.mjs",
      "G7", "scripts/pg-gate.sh",
      "G8", "scripts/post-release-check.mjs",
      "G9", "scripts/merge-check.mjs",
    ]) {
      expect(releaseDoc, `docs/release.md missing ${token}`).toContain(token);
    }
    for (const f of ["scripts/offline-gate.sh", "scripts/pg-gate.sh"]) {
      const r = spawnSync(BASH, ["-n", join(REPO, f)], { encoding: "utf8", timeout: 30_000 });
      if (r.error && r.error.code === "ENOENT") { ctx.skip(`bash not resolvable (${BASH}) — shebang check skipped with reason (#98)`); return; }
      expect(r.status, f).toBe(0);
    }
  });
  it("pre-push hook keeps G9 guard + skip semantics (source pin)", () => {
    const t = readFileSync(join(REPO, ".githooks", "pre-push"), "utf8");
    expect(t).toContain("merge-base --is-ancestor");
    expect(t).toContain("G9_NONFF");
    // G9 guard must run BEFORE the YGL_SKIP_HOOKS early-exit
    const skipExit = t.indexOf('if [ "${YGL_SKIP_HOOKS:-}" = "1" ]');
        const g9 = t.indexOf("G9_NONFF=0");
        expect(g9).toBeGreaterThanOrEqual(0);
        expect(skipExit).toBeGreaterThan(g9);
    expect(t).not.toMatch(/Gitee Go is unavailable/); // stale header removed
    // git ignores a hook without the exec bit on macOS/Linux (only Windows runs it regardless): track it as 100755.
    const staged = execSync("git ls-files -s .githooks/pre-push", { cwd: REPO, encoding: "utf8" });
    if (staged) expect(staged.split(/\s+/)[0]).toBe("100755");
  });
});

describe("#98 platform independence", () => {
  it("① scratch repo with NON-master default branch (main) stays deterministic for branch refs", () => {
    const root = mkdtempSync(join(tmpdir(), "ygl-98-"));
    const git = (c) => execSync("git " + c, { cwd: root, encoding: "utf8" });
    // 模拟 macOS：默认分支是 main——代码必须显式用 -b/refs 而非依赖宿主默认
    git("-c init.defaultBranch=main init -q"); git("config user.email t@t"); git("config user.name t");
    writeFileSync(join(root, "a"), "1"); git("add -A"); git('commit -q -m a');
    git("checkout -q -b orphan"); execSync("git commit -q --allow-empty -m o", { cwd: root, encoding: "utf8" });
    git("checkout -q main");
    const orphan = git("rev-parse orphan").trim();
    const bad = spawnSync(process.execPath, [join(REPO, "scripts", "merge-check.mjs"), orphan, "main"], { encoding: "utf8", timeout: 30_000, cwd: root });
    expect(bad.status).toBe(1); // 非 ancestor 仍判红——分支名无关
    const ok = spawnSync(process.execPath, [join(REPO, "scripts", "merge-check.mjs"), git("rev-parse main").trim(), "main"], { encoding: "utf8", timeout: 30_000, cwd: root });
    expect(ok.status).toBe(0);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  it("② BASH resolution never throws on any platform (win path / PATH bash / GIT_BASH)", () => {
    // 纯逻辑面：三种来源都产生非空字符串；spawn 失败路径由上一块的显式 skip 覆盖
    const fallback = process.platform === "win32" ? "C:\\Program Files\\Git\\bin\\bash.exe" : "bash";
    expect(typeof fallback).toBe("string");
    expect(fallback.length).toBeGreaterThan(3);
    if (process.env.GIT_BASH) expect(process.env.GIT_BASH.length).toBeGreaterThan(3); // 显式提供时必须有效
  });
  it("③ post-release-check.mjs sources carry the platform fork (win cmd /c vs direct spawn)", () => {
    const src = readFileSync(join(REPO, "scripts", "post-release-check.mjs"), "utf8");
    expect(src).toContain('process.platform === "win32"');
    expect(src).toContain('spawnSync("cmd", ["/c", cmd'); // win 分支存在
    expect(src).not.toContain('sh("cmd", ["/c", "npm"'); // 直调面不再全走 cmd（非 win 可执行）
  });
});

describe("#98/#96 复核补：G4 豁免面 + G9 删除放行", () => {
  it("G4 --allow exempts read-mentions (real range proves clean)", (ctx) => {
    needHistory(ctx, "G4 --allow exempts", "6e5d84e", "830db22");
    const bad = run(["scripts/commit-claims.mjs", "6e5d84e..830db22"]);
    expect(bad.status).toBe(1); // 未豁免时 2 例读引述红（钉住豁免必要性）
    const ok = run(["scripts/commit-claims.mjs", "6e5d84e..830db22", "--allow", "skills/ygl-trees-research,scripts/dual-backend-matrix.mjs"]);
    expect(ok.status).toBe(0);
    ranToEnd("G4 --allow exempts");
  });
  it("G9 hook passes branch-deletion pushes (local sha all zeros)", () => {
    const t = readFileSync(join(REPO, ".githooks", "pre-push"), "utf8");
    expect(t).toContain('"$_local_sha" = "0000000000000000000000000000000000000000"');
  });
});

describe("#98 二次复核（macOS）", () => {
  it("G11 volume-gate measures via fs (no GNU du) and refuses zero measurement", () => {
    const src = readFileSync(join(REPO, "scripts", "volume-gate.mjs"), "utf8");
    expect(src).not.toContain("du -b");
    expect(src).toContain("readdirSync");
    expect(src).toContain("refusing to judge");
    const r = spawnSync(process.execPath, [join(REPO, "scripts", "volume-gate.mjs"), "--json"], { encoding: "utf8", timeout: 60_000 });
    expect(r.status).toBe(0);
    const j = JSON.parse(String(r.stdout || "{}"));
    const docs = (j.report || []).find((x) => x.metric === "docs_active_bytes");
    expect(docs.value).toBeGreaterThan(0); // 真的量到了（macOS du 假 0 的镜像反例）
  });
  it("G8 post-release WORK dir is outside the repo and seeds a private package.json", () => {
    const src = readFileSync(join(REPO, "scripts", "post-release-check.mjs"), "utf8");
    expect(src).toContain("os.tmpdir()");
    expect(src).not.toMatch(/mkdtempSync\(join\(REPO, "tmp"/);
    expect(src).toContain("post-release-probe");
  });
  it("pre-push runs verify meta AFTER the test build (stale-bundle false red 断根)", () => {
    const t = readFileSync(join(REPO, ".githooks", "pre-push"), "utf8");
    const testIdx = t.indexOf("pnpm test");
    const metaIdx = t.indexOf("verify meta");
    expect(metaIdx).toBeGreaterThan(testIdx);
  });
});

describe("#96 G5 mutation-pins runner", () => {
  it("lists all 5 registered pins (pins 1-4) and verifies unique anchors on the real repo without modifying files", () => {
    const listed = run(["scripts/mutation-pins.mjs", "--list", "--json"]);
    expect(listed.status, listed.stderr).toBe(0);
    const listJson = JSON.parse(listed.stdout);
    expect(listJson.gate).toBe("G5");
    expect(listJson.pins.map((p: any) => p.id)).toEqual([
      "pin-1-92-meta-rereg",
      "pin-2-93-pg-stats",
      "pin-3-91-last-flag",
      "pin-4a-96-g3-bad-rc",
      "pin-4b-96-g3-is-example",
    ]);

    const anchors = run(["scripts/mutation-pins.mjs", "--check-anchors", "--json"]);
    expect(anchors.status, anchors.stdout + anchors.stderr).toBe(0);
    const anchorJson = JSON.parse(anchors.stdout);
    expect(anchorJson.schema).toBe("ygl.g5.mutation-pins.v1");
    expect(anchorJson.ok).toBe(true);
    expect(anchorJson.manifest_source).toBe("builtin");
    expect(anchorJson.head_sha).toMatch(/^[0-9a-f]{40}$/i);
    expect(anchorJson.pins_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(anchorJson.checks).toHaveLength(5);
    for (const c of anchorJson.checks) expect(c.ok).toBe(true);

    const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
    expect(pkg.scripts["gate:g5"]).toBe("node scripts/mutation-pins.mjs");
  });

  it("rejects unknown/duplicate/empty flags and invalid --record usage with rc2 without writing a receipt", () => {
    mkdirSync(join(REPO, "tmp"), { recursive: true });
    const root = mkdtempSync(join(REPO, "tmp/g5-cli-strict-"));
    try {
      const untouched = join(root, "never-written.json");
      const badCases: string[][] = [
        ["scripts/mutation-pins.mjs", "--bogus"],
        ["scripts/mutation-pins.mjs", "--pin", "pin-does-not-exist", "--record", untouched],
        ["scripts/mutation-pins.mjs", "--pin", "", "--record", untouched],
        ["scripts/mutation-pins.mjs", "--pin", " , ", "--record", untouched],
        ["scripts/mutation-pins.mjs", "--record"],
        ["scripts/mutation-pins.mjs", "--record", "   "],
        ["scripts/mutation-pins.mjs", "--record", "--json"],
        ["scripts/mutation-pins.mjs", "--record", "-x"],
        ["scripts/mutation-pins.mjs", "--check-anchors", "--record", untouched, "--record", join(root, "dup.json")],
        ["scripts/mutation-pins.mjs", "--list", "--record", untouched],
        ["scripts/mutation-pins.mjs", "--check-anchors", "--root", REPO, "--root", REPO],
        ["scripts/mutation-pins.mjs", "--check-anchors", "--manifest", untouched, "--manifest", untouched],
      ];
      for (const args of badCases) {
        const r = run(args);
        expect(r.status, args.join(" ")).toBe(2);
      }
      expect(existsSync(untouched)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("enforces killed/survived/baseline-failed/anchor-error/path-escape and byte-for-byte restore + rebuild in an isolated fixture", () => {
    mkdirSync(join(REPO, "tmp"), { recursive: true });
    const root = mkdtempSync(join(REPO, "tmp/g5-mutation-fixture-"));
    try {
      const targetRel = "src/rule.js";
      const targetAbs = join(root, targetRel);
      mkdirSync(join(root, "src"), { recursive: true });
      const original = "export const pick = (a) => a[a.length - 1];\nexport const dup = 1;\nexport const dup2 = 1;\n";
      writeFileSync(targetAbs, original, "utf8");

      const artifactAbs = join(root, "dist.txt");
      const rebuildScript = join(root, "rebuild.mjs");
      writeFileSync(rebuildScript, `import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
writeFileSync(${JSON.stringify(artifactAbs)}, readFileSync(${JSON.stringify(targetAbs)}, "utf8"));
appendFileSync(${JSON.stringify(join(root, "rebuild.log"))}, "rebuilt\\n");
`, "utf8");

      const testStrict = join(root, "test-strict.mjs");
      writeFileSync(testStrict, `import { readFileSync } from "node:fs";
const src = readFileSync(${JSON.stringify(artifactAbs)}, "utf8");
process.exit(src.includes("a[a.length - 1]") ? 0 : 1);
`, "utf8");

      const testWeak = join(root, "test-weak.mjs");
      writeFileSync(testWeak, "process.exit(0);\n", "utf8");

      const testBroken = join(root, "test-broken.mjs");
      writeFileSync(testBroken, "process.exit(1);\n", "utf8");

      // 1) KILLED + clean-tree pre-baseline rebuild, mutant rebuild, and post-restore rebuild
      const manifestKilled = join(root, "killed.json");
      writeFileSync(manifestKilled, JSON.stringify([{
        id: "fx-killed",
        file: targetRel,
        anchor: "a[a.length - 1]",
        replacement: "a[0]",
        rebuild: true,
        rebuildCmd: ["$NODE", rebuildScript],
        testCmd: ["$NODE", testStrict],
      }]));
      // Do NOT pre-seed artifactAbs: rebuild:true must build before baseline on a clean tree.
      const rKilled = run(["scripts/mutation-pins.mjs", "--root", root, "--manifest", manifestKilled, "--json"]);
      expect(rKilled.status, rKilled.stdout + rKilled.stderr).toBe(0);
      const jKilled = JSON.parse(rKilled.stdout);
      expect(jKilled).toMatchObject({ gate: "G5", ok: true, killed: 1, total: 1 });
      expect(jKilled.pins[0]).toMatchObject({ id: "fx-killed", status: "killed", baseline_rc: 0, mutant_rc: 1, restored: true });
      expect(readFileSync(targetAbs, "utf8")).toBe(original);
      expect(readFileSync(artifactAbs, "utf8")).toBe(original);
      // Pre-baseline rebuild + mutant rebuild + post-restore rebuild = 3 lines
      expect(readFileSync(join(root, "rebuild.log"), "utf8").trim().split("\n")).toHaveLength(3);

      // 2) SURVIVED fails closed (rc1) and restores original file
      const manifestSurvived = join(root, "survived.json");
      writeFileSync(manifestSurvived, JSON.stringify([{
        id: "fx-survived",
        file: targetRel,
        anchor: "a[a.length - 1]",
        replacement: "a[0]",
        testCmd: ["$NODE", testWeak],
      }]));
      const rSurvived = run(["scripts/mutation-pins.mjs", "--root", root, "--manifest", manifestSurvived, "--json"]);
      expect(rSurvived.status).toBe(1);
      const jSurvived = JSON.parse(rSurvived.stdout);
      expect(jSurvived.ok).toBe(false);
      expect(jSurvived.pins[0]).toMatchObject({ id: "fx-survived", status: "survived", baseline_rc: 0, mutant_rc: 0, restored: true });
      expect(readFileSync(targetAbs, "utf8")).toBe(original);

      // 3) BASELINE-FAILED fails closed (rc1) without mutating
      const manifestBaselineFail = join(root, "baseline-fail.json");
      writeFileSync(manifestBaselineFail, JSON.stringify([{
        id: "fx-baseline-fail",
        file: targetRel,
        anchor: "a[a.length - 1]",
        replacement: "a[0]",
        testCmd: ["$NODE", testBroken],
      }]));
      const rBase = run(["scripts/mutation-pins.mjs", "--root", root, "--manifest", manifestBaselineFail, "--json"]);
      expect(rBase.status).toBe(1);
      expect(JSON.parse(rBase.stdout).pins[0]).toMatchObject({ id: "fx-baseline-fail", status: "baseline-failed", baseline_rc: 1 });
      expect(readFileSync(targetAbs, "utf8")).toBe(original);

      // 4) Missing anchor, ambiguous anchor, no-op mutant, and path escape all fail closed
      const manifestBad = join(root, "bad-anchors.json");
      writeFileSync(manifestBad, JSON.stringify([
        { id: "fx-missing", file: targetRel, anchor: "NOT_PRESENT", replacement: "x", testCmd: ["$NODE", testWeak] },
        { id: "fx-ambiguous", file: targetRel, anchor: "= 1;", replacement: "= 2;", testCmd: ["$NODE", testWeak] },
        { id: "fx-noop", file: targetRel, anchor: "a[a.length - 1]", replacement: "a[a.length - 1]", testCmd: ["$NODE", testWeak] },
        { id: "fx-escape", file: "../outside.js", anchor: "a", replacement: "b", testCmd: ["$NODE", testWeak] },
      ]));
      const rBad = run(["scripts/mutation-pins.mjs", "--root", root, "--manifest", manifestBad, "--check-anchors", "--json"]);
      expect(rBad.status).toBe(1);
      const jBad = JSON.parse(rBad.stdout);
      expect(jBad.ok).toBe(false);
      expect(jBad.checks.map((c: any) => c.reason)).toEqual([
        "anchor not found",
        "anchor ambiguous (2 hits)",
        "replacement equals anchor (no-op mutant)",
        "file path escapes root",
      ]);
      expect(readFileSync(targetAbs, "utf8")).toBe(original);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("treats signal-terminated baseline or mutant test runs as runner-error, never killed", (ctx) => {
    if (process.platform === "win32") {
      ctx.skip("POSIX SIGINT signal propagation semantics differ on Windows");
      return;
    }
    mkdirSync(join(REPO, "tmp"), { recursive: true });
    const root = mkdtempSync(join(REPO, "tmp/g5-signal-fixture-"));
    try {
      const targetRel = "src/rule.js";
      const targetAbs = join(root, targetRel);
      mkdirSync(join(root, "src"), { recursive: true });
      const original = "export const pick = (a) => a[a.length - 1];\n";
      writeFileSync(targetAbs, original, "utf8");

      // Baseline exits 0; mutant run terminates itself via SIGINT (must NOT become KILLED).
      const testSigMutant = join(root, "test-sig-mutant.mjs");
      writeFileSync(testSigMutant, `import { readFileSync } from "node:fs";
const src = readFileSync(${JSON.stringify(targetAbs)}, "utf8");
if (src.includes("a[a.length - 1]")) process.exit(0);
process.kill(process.pid, "SIGINT");
`, "utf8");

      const manifestSigMutant = join(root, "sig-mutant.json");
      writeFileSync(manifestSigMutant, JSON.stringify([{
        id: "fx-sig-mutant",
        file: targetRel,
        anchor: "a[a.length - 1]",
        replacement: "a[0]",
        testCmd: ["$NODE", testSigMutant],
      }]));
      const rMut = run(["scripts/mutation-pins.mjs", "--root", root, "--manifest", manifestSigMutant, "--json"]);
      expect(rMut.status, rMut.stdout + rMut.stderr).toBe(1);
      const jMut = JSON.parse(rMut.stdout);
      expect(jMut.ok).toBe(false);
      expect(jMut.killed).toBe(0);
      expect(jMut.pins[0]).toMatchObject({
        id: "fx-sig-mutant",
        status: "runner-error",
        ok: false,
        phase: "mutant",
        signal: "SIGINT",
        restored: true,
      });
      expect(readFileSync(targetAbs, "utf8")).toBe(original);

      // Baseline terminated via SIGINT must also be runner-error (not baseline-failed or killed).
      const testSigBase = join(root, "test-sig-base.mjs");
      writeFileSync(testSigBase, 'process.kill(process.pid, "SIGINT");\n', "utf8");
      const manifestSigBase = join(root, "sig-base.json");
      writeFileSync(manifestSigBase, JSON.stringify([{
        id: "fx-sig-base",
        file: targetRel,
        anchor: "a[a.length - 1]",
        replacement: "a[0]",
        testCmd: ["$NODE", testSigBase],
      }]));
      const rBase = run(["scripts/mutation-pins.mjs", "--root", root, "--manifest", manifestSigBase, "--json"]);
      expect(rBase.status, rBase.stdout + rBase.stderr).toBe(1);
      const jBase = JSON.parse(rBase.stdout);
      expect(jBase.ok).toBe(false);
      expect(jBase.pins[0]).toMatchObject({
        id: "fx-sig-base",
        status: "runner-error",
        ok: false,
        phase: "baseline",
        signal: "SIGINT",
      });
      expect(readFileSync(targetAbs, "utf8")).toBe(original);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("rejects all-skipped hollow Vitest baselines (rc=0, numPassedTests=0) as baseline-failed", () => {
    mkdirSync(join(REPO, "tmp"), { recursive: true });
    const root = mkdtempSync(join(REPO, "tmp/g5-hollow-baseline-"));
    try {
      const targetRel = "src/rule.js";
      const targetAbs = join(root, targetRel);
      mkdirSync(join(root, "src"), { recursive: true });
      const original = "export const pick = (a) => a[a.length - 1];\n";
      writeFileSync(targetAbs, original, "utf8");

      const specRel = "hollow.spec.mjs";
      writeFileSync(join(root, specRel), `import { describe, it, expect } from "vitest";
describe.skip("all skipped like skipIf(!HAS_BIN)", () => {
  it("never executes", () => { expect(true).toBe(true); });
});
`, "utf8");

      const manifestHollow = join(root, "hollow.json");
      writeFileSync(manifestHollow, JSON.stringify([{
        id: "fx-hollow-baseline",
        file: targetRel,
        anchor: "a[a.length - 1]",
        replacement: "a[0]",
        testFile: specRel,
      }]));
      const r = run(["scripts/mutation-pins.mjs", "--root", root, "--manifest", manifestHollow, "--json"]);
      expect(r.status, r.stdout + r.stderr).toBe(1);
      const j = JSON.parse(r.stdout);
      expect(j.ok).toBe(false);
      expect(j.killed).toBe(0);
      expect(typeof j.vitest_entry).toBe("string");
      expect(j.vitest_entry).toMatch(/vitest\.mjs$/);
      expect(j.pins[0]).toMatchObject({
        id: "fx-hollow-baseline",
        status: "baseline-failed",
        ok: false,
        baseline_rc: 0,
        num_passed: 0,
        vitest_entry: j.vitest_entry,
      });
      expect(String(j.pins[0].reason)).toMatch(/0 passed tests/);
      expect(readFileSync(targetAbs, "utf8")).toBe(original);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 60_000);

  it("requires a failing Vitest test to credit a mutant kill", () => {
    mkdirSync(join(REPO, "tmp"), { recursive: true });
    const root = mkdtempSync(join(REPO, "tmp/g5-mutant-result-"));
    try {
      const original = "export const value = 1;\n";
      const target = join(root, "rule.mjs");
      writeFileSync(target, original);
      writeFileSync(join(root, "rule.spec.mjs"), "import { it, expect } from \"vitest\";\nimport { value } from \"./rule.mjs\";\nit(\"keeps the pinned value\", () => expect(value).toBe(1));\n");
      const manifest = join(root, "pins.json");
      const receipt = join(root, "receipt.json");
      const invoke = (replacement: string) => {
        writeFileSync(manifest, JSON.stringify([{
          id: "fx-mutant-result", file: "rule.mjs", anchor: "value = 1", replacement, testFile: "rule.spec.mjs",
        }]));
        const result = run(["scripts/mutation-pins.mjs", "--root", root, "--manifest", manifest, "--json", "--record", receipt]);
        expect(readFileSync(target, "utf8")).toBe(original);
        return result;
      };

      const collectionFailure = invoke("value = ");
      expect(collectionFailure.status, collectionFailure.stdout + collectionFailure.stderr).toBe(1);
      const failure = JSON.parse(collectionFailure.stdout);
      expect(failure).toMatchObject({ ok: false, killed: 0, pins: [{
        status: "runner-error", phase: "mutant", mutant_rc: 1, restored: true,
        error: expect.stringContaining("no failing tests"),
      }] });
      expect(JSON.parse(readFileSync(receipt, "utf8"))).toEqual(failure);

      const assertionFailure = invoke("value = 2");
      expect(assertionFailure.status, assertionFailure.stdout + assertionFailure.stderr).toBe(0);
      expect(JSON.parse(assertionFailure.stdout)).toMatchObject({ ok: true, killed: 1, pins: [{
        status: "killed", baseline_rc: 0, mutant_rc: 1, num_failed: 1, restored: true,
      }] });
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 60_000);

  it("restores mutated source and rebuilt artifact and reports runner-error (rc130) when process group receives SIGINT (Ctrl-C)", async (ctx) => {
    if (process.platform === "win32") {
      ctx.skip("POSIX process-group SIGINT semantics differ on Windows");
      return;
    }
    mkdirSync(join(REPO, "tmp"), { recursive: true });
    const root = mkdtempSync(join(REPO, "tmp/g5-pgid-sigint-"));
    try {
      const targetRel = "src/rule.js";
      const targetAbs = join(root, targetRel);
      const artifactAbs = join(root, "dist.txt");
      const markerAbs = join(root, "mutant-running.flag");
      mkdirSync(join(root, "src"), { recursive: true });
      const original = "export const value = 'ORIGINAL';\n";
      writeFileSync(targetAbs, original, "utf8");

      const rebuildScript = join(root, "rebuild.mjs");
      writeFileSync(rebuildScript, `import { readFileSync, writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(artifactAbs)}, readFileSync(${JSON.stringify(targetAbs)}, "utf8"));
`, "utf8");

      // Baseline exits 0 quickly; mutant run writes marker file and sleeps 5s so we can SIGINT the process group mid-flight.
      const slowTest = join(root, "test-slow.mjs");
      writeFileSync(slowTest, `import { readFileSync, writeFileSync } from "node:fs";
const src = readFileSync(${JSON.stringify(artifactAbs)}, "utf8");
if (src.includes("ORIGINAL")) process.exit(0);
writeFileSync(${JSON.stringify(markerAbs)}, "running", "utf8");
setTimeout(() => process.exit(1), 5000);
`, "utf8");

      const manifest = join(root, "pgid-sigint.json");
      writeFileSync(manifest, JSON.stringify([{
        id: "fx-pgid-sigint",
        file: targetRel,
        anchor: "ORIGINAL",
        replacement: "MUTANT",
        rebuild: true,
        rebuildCmd: ["$NODE", rebuildScript],
        testCmd: ["$NODE", slowTest],
      }]));

      // Spawn in its own process group (detached: true) to mirror terminal Ctrl-C (kill -INT -<pgid>).
      const child = spawn(NODE, [join(REPO, "scripts/mutation-pins.mjs"), "--root", root, "--manifest", manifest, "--json"], {
        cwd: REPO,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (d) => { stdout += d.toString("utf8"); });
      child.stderr?.on("data", (d) => { stderr += d.toString("utf8"); });

      // Wait until the mutant test is actively running (so targetAbs & artifactAbs are both mutated).
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        try {
          if (readFileSync(markerAbs, "utf8") === "running") break;
        } catch {}
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(readFileSync(targetAbs, "utf8")).toContain("MUTANT");
      expect(readFileSync(artifactAbs, "utf8")).toContain("MUTANT");

      // Send SIGINT to the entire process group (-child.pid), just like Ctrl-C in a foreground terminal.
      process.kill(-child.pid!, "SIGINT");

      const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
        child.on("close", (code, signal) => resolveExit({ code, signal }));
      });
      expect(exit.signal, stdout + stderr).toBeNull();
      expect(exit.code, stdout + stderr).toBe(130);
      expect(readFileSync(targetAbs, "utf8")).toBe(original);
      expect(readFileSync(artifactAbs, "utf8")).toBe(original);

      const report = JSON.parse(stdout);
      expect(report).toMatchObject({
        gate: "G5",
        ok: false,
        killed: 0,
        interrupted_signal: "SIGINT",
      });
      expect(report.pins[0]).toMatchObject({
        id: "fx-pgid-sigint",
        status: "runner-error",
        ok: false,
        signal: "SIGINT",
        restored: true,
      });
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 30_000);

  it("writes auditable atomic JSON receipts via --record on check-anchors, killed, survived, and fails closed on unwritable path", () => {
    mkdirSync(join(REPO, "tmp"), { recursive: true });
    const root = mkdtempSync(join(REPO, "tmp/g5-record-fixture-"));
    try {
      const targetRel = "src/rule.js";
      const targetAbs = join(root, targetRel);
      mkdirSync(join(root, "src"), { recursive: true });
      const original = "export const ok = (x) => x > 0;\n";
      writeFileSync(targetAbs, original, "utf8");

      const testStrict = join(root, "test-strict.mjs");
      writeFileSync(testStrict, `import { readFileSync } from "node:fs";
process.exit(readFileSync(${JSON.stringify(targetAbs)}, "utf8").includes("x > 0") ? 0 : 1);
`, "utf8");
      const testWeak = join(root, "test-weak.mjs");
      writeFileSync(testWeak, "process.exit(0);\n", "utf8");

      const manifestKill = join(root, "kill.json");
      writeFileSync(manifestKill, JSON.stringify([{
        id: "fx-rec-kill",
        file: targetRel,
        anchor: "x > 0",
        replacement: "x >= 0",
        testCmd: ["$NODE", testStrict],
      }]));

      // 1) --check-anchors --record (pass) creates nested parent dir
      const anchorRec = join(root, "receipts", "nested", "anchors.json");
      const rAnchor = run(["scripts/mutation-pins.mjs", "--root", root, "--manifest", manifestKill, "--check-anchors", "--json", "--record", anchorRec]);
      expect(rAnchor.status, rAnchor.stdout + rAnchor.stderr).toBe(0);
      const anchorDisk = JSON.parse(readFileSync(anchorRec, "utf8"));
      expect(anchorDisk).toEqual(JSON.parse(rAnchor.stdout));
      expect(anchorDisk).toMatchObject({
        schema: "ygl.g5.mutation-pins.v1",
        gate: "G5",
        mode: "check-anchors",
        ok: true,
        head_sha: null,
        manifest_source: manifestKill,
      });
      expect(anchorDisk.recorded_at).toBe(anchorDisk.at);
      expect(anchorDisk.pins_sha256).toMatch(/^[0-9a-f]{64}$/);

      // 2) run --record on KILLED (rc0)
      const killRec = join(root, "receipts", "killed.json");
      const rKill = run(["scripts/mutation-pins.mjs", "--root", root, "--manifest", manifestKill, "--json", "--record", killRec]);
      expect(rKill.status, rKill.stdout + rKill.stderr).toBe(0);
      const killDisk = JSON.parse(readFileSync(killRec, "utf8"));
      expect(killDisk).toEqual(JSON.parse(rKill.stdout));
      expect(killDisk).toMatchObject({
        schema: "ygl.g5.mutation-pins.v1",
        gate: "G5",
        mode: "run",
        ok: true,
        killed: 1,
        total: 1,
      });
      expect(killDisk.pins[0]).toMatchObject({ id: "fx-rec-kill", status: "killed", restored: true });

      // 3) run --record on SURVIVED (rc1) still persists truthful failure receipt
      const manifestSurv = join(root, "surv.json");
      writeFileSync(manifestSurv, JSON.stringify([{
        id: "fx-rec-surv",
        file: targetRel,
        anchor: "x > 0",
        replacement: "x >= 0",
        testCmd: ["$NODE", testWeak],
      }]));
      const survRec = join(root, "receipts", "survived.json");
      const rSurv = run(["scripts/mutation-pins.mjs", "--root", root, "--manifest", manifestSurv, "--json", "--record", survRec]);
      expect(rSurv.status).toBe(1);
      const survDisk = JSON.parse(readFileSync(survRec, "utf8"));
      expect(survDisk).toEqual(JSON.parse(rSurv.stdout));
      expect(survDisk).toMatchObject({ schema: "ygl.g5.mutation-pins.v1", gate: "G5", mode: "run", ok: false, killed: 0, total: 1 });
      expect(survDisk.pins[0]).toMatchObject({ id: "fx-rec-surv", status: "survived", restored: true });

      // 4) Unwritable --record path (existing directory) fails closed (rc1) and leaves no stray .tmp files
      const badDir = join(root, "occupied-dir");
      mkdirSync(badDir, { recursive: true });
      const rBad = run(["scripts/mutation-pins.mjs", "--root", root, "--manifest", manifestKill, "--check-anchors", "--json", "--record", badDir]);
      expect(rBad.status).toBe(1);
      const badJson = JSON.parse(rBad.stdout);
      expect(badJson.ok).toBe(false);
      expect(String(badJson.record_error || "")).toMatch(/EISDIR|directory|rename|EPERM|EACCES/i);
      const leftoverTmp = readdirSync(root).filter((f) => f.includes(".tmp-"));
      expect(leftoverTmp).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("executes built-in Pin 4a (bad-rc) and Pin 4b (isExample) against real-calls.mjs in an isolated copy → both KILLED + restored", () => {
    mkdirSync(join(REPO, "tmp"), { recursive: true });
    const root = mkdtempSync(join(REPO, "tmp/g5-pin4-isolated-"));
    try {
      mkdirSync(join(root, "scripts"), { recursive: true });
      mkdirSync(join(root, "docs", "reviews"), { recursive: true });
      mkdirSync(join(root, "packages", "ops", "tools", "tests"), { recursive: true });
      const realCallsSrc = readFileSync(join(REPO, "scripts", "real-calls.mjs"), "utf8");
      writeFileSync(join(root, "scripts", "real-calls.mjs"), realCallsSrc, "utf8");
      writeFileSync(join(root, "docs", "reviews", "real-calls.md"), readFileSync(join(REPO, "docs", "reviews", "real-calls.md"), "utf8"), "utf8");
      writeFileSync(
        join(root, "packages", "ops", "tools", "tests", "g3-real-calls.spec.ts"),
        readFileSync(join(REPO, "packages", "ops", "tools", "tests", "g3-real-calls.spec.ts"), "utf8"),
        "utf8",
      );
      writeFileSync(join(root, "vitest.config.mjs"), 'export default { test: { include: ["packages/**/*.spec.ts"] } };\n', "utf8");

      const rec = join(root, "pin4-receipt.json");
      const r = run([
        "scripts/mutation-pins.mjs",
        "--root", root,
        "--pin", "pin-4a-96-g3-bad-rc,pin-4b-96-g3-is-example",
        "--json",
        "--record", rec,
      ]);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      const j = JSON.parse(r.stdout);
      expect(j).toMatchObject({
        schema: "ygl.g5.mutation-pins.v1",
        gate: "G5",
        mode: "run",
        ok: true,
        killed: 2,
        total: 2,
        manifest_source: "builtin",
      });
      expect(j.pins.map((p: any) => ({ id: p.id, status: p.status, restored: p.restored }))).toEqual([
        { id: "pin-4a-96-g3-bad-rc", status: "killed", restored: true },
        { id: "pin-4b-96-g3-is-example", status: "killed", restored: true },
      ]);
      expect(JSON.parse(readFileSync(rec, "utf8"))).toEqual(j);
      expect(readFileSync(join(root, "scripts", "real-calls.mjs"), "utf8")).toBe(realCallsSrc);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 60_000);

  it("never leaves a stale ok:true receipt on disk when a subsequent run fails on read-only target or unwritable receipt dir", (ctx) => {
    if (process.platform === "win32" || (typeof process.geteuid === "function" && process.geteuid() === 0)) {
      ctx.skip("POSIX chmod EACCES semantics require non-root POSIX host");
      return;
    }
    mkdirSync(join(REPO, "tmp"), { recursive: true });
    const root = mkdtempSync(join(REPO, "tmp/g5-stale-receipt-"));
    const targetAbs = join(root, "src", "rule.js");
    const recDir = join(root, "receipts");
    try {
      mkdirSync(join(root, "src"), { recursive: true });
      mkdirSync(recDir, { recursive: true });
      const original = "export const ok = (x) => x > 0;\n";
      writeFileSync(targetAbs, original, "utf8");
      const rec = join(recDir, "g5.json");
      const midSnap = join(root, "mid-run-rec.json");
      const testStrict = join(root, "test-strict.mjs");
      writeFileSync(testStrict, `import { readFileSync, writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(midSnap)}, readFileSync(${JSON.stringify(rec)}, "utf8"));
process.exit(readFileSync(${JSON.stringify(targetAbs)}, "utf8").includes("x > 0") ? 0 : 1);
`, "utf8");
      const manifest = join(root, "pins.json");
      writeFileSync(manifest, JSON.stringify([{
        id: "fx-stale",
        file: "src/rule.js",
        anchor: "x > 0",
        replacement: "x >= 0",
        testCmd: ["$NODE", testStrict],
      }]));

      // Round 1 passes and writes ok:true
      const r1 = run(["scripts/mutation-pins.mjs", "--root", root, "--manifest", manifest, "--json", "--record", rec]);
      expect(r1.status, r1.stdout + r1.stderr).toBe(0);
      expect(JSON.parse(readFileSync(rec, "utf8")).ok).toBe(true);
      // Pre-run invalidation already wrote an ok:false in-progress receipt before testCmd ran
      expect(JSON.parse(readFileSync(midSnap, "utf8"))).toMatchObject({ ok: false, status: "in-progress" });

      // Round 2a: read-only target file causes EACCES during mutation write -> rc1 AND receipt on disk overwritten to ok:false
      chmodSync(targetAbs, 0o444);
      const r2a = run(["scripts/mutation-pins.mjs", "--root", root, "--manifest", manifest, "--json", "--record", rec]);
      chmodSync(targetAbs, 0o644);
      expect(r2a.status).toBe(1);
      expect(JSON.parse(readFileSync(midSnap, "utf8"))).toMatchObject({ ok: false, status: "in-progress" });
      const j2a = JSON.parse(r2a.stdout);
      expect(j2a.ok).toBe(false);
      expect(j2a.pins[0]).toMatchObject({ id: "fx-stale", status: "runner-error", phase: "mutate-write", restored: true });
      const disk2a = JSON.parse(readFileSync(rec, "utf8"));
      expect(disk2a).toEqual(j2a);
      expect(disk2a.ok).toBe(false);

      // Re-seed ok:true, then make receipt dir read-only (0555): atomic rename fails -> rc1 AND existing receipt invalidated to ok:false
      const rSeed = run(["scripts/mutation-pins.mjs", "--root", root, "--manifest", manifest, "--json", "--record", rec]);
      expect(rSeed.status).toBe(0);
      expect(JSON.parse(readFileSync(rec, "utf8")).ok).toBe(true);

      chmodSync(recDir, 0o555);
      const r2b = run(["scripts/mutation-pins.mjs", "--root", root, "--manifest", manifest, "--json", "--record", rec]);
      chmodSync(recDir, 0o755);
      expect(r2b.status).toBe(1);
      const j2b = JSON.parse(r2b.stdout);
      expect(j2b.ok).toBe(false);
      expect(String(j2b.record_error || "")).toMatch(/EACCES|EPERM/i);
      const disk2b = JSON.parse(readFileSync(rec, "utf8"));
      expect(disk2b.ok).toBe(false);
    } finally {
      try { chmodSync(targetAbs, 0o644); } catch {}
      try { chmodSync(recDir, 0o755); } catch {}
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("records worktree_dirty + files and refuses ok:true --record receipts when tracked files have uncommitted edits", () => {
    mkdirSync(join(REPO, "tmp"), { recursive: true });
    const root = mkdtempSync(join(REPO, "tmp/g5-dirty-git-"));
    const git = (c: string) => execSync("git " + c, { cwd: root, encoding: "utf8" });
    try {
      git("-c init.defaultBranch=master init -q");
      git("config user.email t@t");
      git("config user.name t");
      mkdirSync(join(root, "src"), { recursive: true });
      const targetAbs = join(root, "src", "rule.js");
      writeFileSync(targetAbs, "export const ok = (x) => x > 0;\n", "utf8");
      const testStrict = join(root, "test-strict.mjs");
      writeFileSync(testStrict, `import { readFileSync } from "node:fs";
process.exit(readFileSync(${JSON.stringify(targetAbs)}, "utf8").includes("x > 0") ? 0 : 1);
`, "utf8");
      const manifest = join(root, "pins.json");
      writeFileSync(manifest, JSON.stringify([{
        id: "fx-dirty",
        file: "src/rule.js",
        anchor: "x > 0",
        replacement: "x >= 0",
        testCmd: ["$NODE", testStrict],
      }]));
      git("add -A");
      git('commit -q -m "base"');
      const headSha = git("rev-parse HEAD").trim();

      const rec = join(root, "outside-receipt.json");
      // 1) Clean committed worktree -> --record certifies ok:true with worktree_dirty:false
      const rClean = run(["scripts/mutation-pins.mjs", "--root", root, "--manifest", manifest, "--json", "--record", rec]);
      expect(rClean.status, rClean.stdout + rClean.stderr).toBe(0);
      const jClean = JSON.parse(rClean.stdout);
      expect(jClean).toMatchObject({
        ok: true,
        head_sha: headSha,
        worktree_dirty: false,
        worktree_dirty_files: [],
        killed: 1,
        total: 1,
      });
      expect(JSON.parse(readFileSync(rec, "utf8"))).toEqual(jClean);

      // 2) Uncommitted edit to tracked file -> --record refuses ok:true (rc1) and records dirty files
      writeFileSync(targetAbs, "// uncommitted edit\nexport const ok = (x) => x > 0;\n", "utf8");
      const rDirty = run(["scripts/mutation-pins.mjs", "--root", root, "--manifest", manifest, "--json", "--record", rec]);
      expect(rDirty.status).toBe(1);
      const jDirty = JSON.parse(rDirty.stdout);
      expect(jDirty).toMatchObject({
        ok: false,
        dirty_worktree_refused: true,
        head_sha: headSha,
        worktree_dirty: true,
        worktree_dirty_files: ["src/rule.js"],
        killed: 1,
        total: 1,
      });
      expect(JSON.parse(readFileSync(rec, "utf8"))).toEqual(jDirty);

      // 3) --check-anchors --record on dirty worktree also refuses ok:true
      const rDirtyAnchor = run(["scripts/mutation-pins.mjs", "--root", root, "--manifest", manifest, "--check-anchors", "--json", "--record", rec]);
      expect(rDirtyAnchor.status).toBe(1);
      expect(JSON.parse(rDirtyAnchor.stdout)).toMatchObject({
        ok: false,
        dirty_worktree_refused: true,
        worktree_dirty: true,
        worktree_dirty_files: ["src/rule.js"],
      });

      // 4) Plain run without --record still reports worktree_dirty truthfully without blocking local dev runs
      const rNoRec = run(["scripts/mutation-pins.mjs", "--root", root, "--manifest", manifest, "--json"]);
      expect(rNoRec.status, rNoRec.stdout + rNoRec.stderr).toBe(0);
      expect(JSON.parse(rNoRec.stdout)).toMatchObject({
        ok: true,
        head_sha: headSha,
        worktree_dirty: true,
        worktree_dirty_files: ["src/rule.js"],
      });
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("refuses --record with rc2 when it collides with any pin target file, testFile, or manifest", () => {
    mkdirSync(join(REPO, "tmp"), { recursive: true });
    const root = mkdtempSync(join(REPO, "tmp/g5-record-collision-"));
    try {
      mkdirSync(join(root, "src"), { recursive: true });
      const targetAbs = join(root, "src", "rule.js");
      const testAbs = join(root, "src", "rule.spec.ts");
      const targetOrig = "export const ok = (x) => x > 0;\n";
      const testOrig = "export const stub = true;\n";
      writeFileSync(targetAbs, targetOrig, "utf8");
      writeFileSync(testAbs, testOrig, "utf8");
      const manifest = join(root, "pins.json");
      const manifestOrig = JSON.stringify([{
        id: "fx-col",
        file: "src/rule.js",
        testFile: "src/rule.spec.ts",
        anchor: "x > 0",
        replacement: "x >= 0",
      }]);
      writeFileSync(manifest, manifestOrig, "utf8");

      const badRecs = [targetAbs, testAbs, manifest];
      if (process.platform === "darwin" || process.platform === "win32") {
        badRecs.push(join(root, "src", "RULE.js"));
      }
      for (const badRec of badRecs) {
        const r = run(["scripts/mutation-pins.mjs", "--root", root, "--manifest", manifest, "--check-anchors", "--record", badRec]);
        expect(r.status, badRec).toBe(2);
      }
      expect(readFileSync(targetAbs, "utf8")).toBe(targetOrig);
      expect(readFileSync(testAbs, "utf8")).toBe(testOrig);
      expect(readFileSync(manifest, "utf8")).toBe(manifestOrig);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("invalidates a prior ok:true receipt with fatal-error ok:false when a pinned target is unreadable (chmod 000) or a directory (EISDIR)", () => {
    mkdirSync(join(REPO, "tmp"), { recursive: true });
    const root = mkdtempSync(join(REPO, "tmp/g5-unreadable-target-"));
    const targetAbs = join(root, "src", "rule.js");
    try {
      mkdirSync(join(root, "src"), { recursive: true });
      writeFileSync(targetAbs, "export const ok = (x) => x > 0;\n", "utf8");
      const testStrict = join(root, "test-strict.mjs");
      writeFileSync(testStrict, `import { readFileSync } from "node:fs";
process.exit(readFileSync(${JSON.stringify(targetAbs)}, "utf8").includes("x > 0") ? 0 : 1);
`, "utf8");
      const manifestOk = join(root, "ok.json");
      writeFileSync(manifestOk, JSON.stringify([{
        id: "fx-unreadable",
        file: "src/rule.js",
        anchor: "x > 0",
        replacement: "x >= 0",
        testCmd: ["$NODE", testStrict],
      }]));
      const rec = join(root, "receipt.json");

      // Seed an ok:true receipt
      expect(run(["scripts/mutation-pins.mjs", "--root", root, "--manifest", manifestOk, "--json", "--record", rec]).status).toBe(0);
      expect(JSON.parse(readFileSync(rec, "utf8")).ok).toBe(true);

      // Case 1: pinned path is a directory (EISDIR during anchorChecks) -> rc1 and receipt overwritten to fatal-error ok:false
      mkdirSync(join(root, "src", "as-dir"), { recursive: true });
      const manifestDir = join(root, "dir.json");
      writeFileSync(manifestDir, JSON.stringify([{
        id: "fx-dir",
        file: "src/as-dir",
        anchor: "x > 0",
        replacement: "x >= 0",
        testCmd: ["$NODE", testStrict],
      }]));
      const rDir = run(["scripts/mutation-pins.mjs", "--root", root, "--manifest", manifestDir, "--json", "--record", rec]);
      expect(rDir.status).toBe(1);
      const diskDir = JSON.parse(readFileSync(rec, "utf8"));
      expect(diskDir).toMatchObject({ ok: false, status: "fatal-error" });
      expect(String(diskDir.error || "")).toMatch(/EISDIR/i);

      // Case 2 (non-root POSIX): chmod 000 target file (EACCES during anchorChecks) -> rc1 and receipt overwritten to fatal-error ok:false
      if (process.platform !== "win32" && !(typeof process.geteuid === "function" && process.geteuid() === 0)) {
        expect(run(["scripts/mutation-pins.mjs", "--root", root, "--manifest", manifestOk, "--json", "--record", rec]).status).toBe(0);
        expect(JSON.parse(readFileSync(rec, "utf8")).ok).toBe(true);
        chmodSync(targetAbs, 0o000);
        try {
          const rNoRead = run(["scripts/mutation-pins.mjs", "--root", root, "--manifest", manifestOk, "--json", "--record", rec]);
          expect(rNoRead.status).toBe(1);
          const diskNoRead = JSON.parse(readFileSync(rec, "utf8"));
          expect(diskNoRead).toMatchObject({ ok: false, status: "fatal-error" });
          expect(String(diskNoRead.error || "")).toMatch(/EACCES|EPERM/i);
        } finally {
          try { chmodSync(targetAbs, 0o644); } catch {}
        }
      }
    } finally {
      try { chmodSync(targetAbs, 0o644); } catch {}
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("#96 G5 --verify validates clean run receipts against --head and rejects check-anchors, subset, dirty, stale-head, unkilled, and forged receipts", () => {
    mkdirSync(join(REPO, "tmp"), { recursive: true });
    const root = mkdtempSync(join(REPO, "tmp/g5-verify-"));
    const outDir = mkdtempSync(join(REPO, "tmp/g5-verify-out-"));
    try {
      const git = (args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
      git(["init", "-b", "main"]);
      git(["config", "user.email", "t@t"]);
      git(["config", "user.name", "t"]);
      writeFileSync(join(root, "a.js"), "export const A = 1;\n");
      writeFileSync(join(root, "b.js"), "export const B = 2;\n");
      writeFileSync(join(root, "check-a.mjs"), 'import { readFileSync } from "node:fs"; if (!readFileSync("a.js","utf8").includes("A = 1")) process.exit(1);\n');
      writeFileSync(join(root, "check-b.mjs"), 'import { readFileSync } from "node:fs"; if (!readFileSync("b.js","utf8").includes("B = 2")) process.exit(1);\n');
      git(["add", "."]);
      git(["commit", "-m", "init"]);
      const c1 = git(["rev-parse", "HEAD"]);

      const manifest = join(outDir, "pins.json");
      writeFileSync(manifest, JSON.stringify({
        pins: [
          { id: "p1", issue: "#96", file: "a.js", anchor: "A = 1", replacement: "A = 9", testCmd: ["$NODE", "check-a.mjs"] },
          { id: "p2", issue: "#96", file: "b.js", anchor: "B = 2", replacement: "B = 9", testCmd: ["$NODE", "check-b.mjs"] },
        ],
      }, null, 2));

      const goodRec = join(outDir, "good.json");
      const recRun = run(["scripts/mutation-pins.mjs", "--root", root, "--manifest", manifest, "--record", goodRec, "--json"]);
      expect(recRun.status, recRun.stdout + recRun.stderr).toBe(0);

      // 1) Genuine clean full-set run receipt passes --verify against matching --head.
      const vOk = run(["scripts/mutation-pins.mjs", "--verify", goodRec, "--head", "HEAD", "--root", root, "--manifest", manifest, "--json"]);
      expect(vOk.status, vOk.stdout + vOk.stderr).toBe(0);
      expect(JSON.parse(vOk.stdout)).toMatchObject({
        schema: "ygl.g5.mutation-pins.v1",
        gate: "G5",
        mode: "verify",
        ok: true,
        head_sha: c1,
        expected_head: c1,
        pins_verified: 2,
        findings: [],
      });

      // 2) --check-anchors receipt is refused (bad-mode).
      const anchorRec = join(outDir, "anchors.json");
      expect(run(["scripts/mutation-pins.mjs", "--check-anchors", "--root", root, "--manifest", manifest, "--record", anchorRec, "--json"]).status).toBe(0);
      const vAnchor = run(["scripts/mutation-pins.mjs", "--verify", anchorRec, "--head", c1, "--root", root, "--manifest", manifest, "--json"]);
      expect(vAnchor.status).toBe(1);
      expect(JSON.parse(vAnchor.stdout).findings.map((f: any) => f.kind)).toContain("bad-mode");

      // 3) Subset --pin receipt is refused (pins-digest-mismatch + missing-pin).
      const subsetRec = join(outDir, "subset.json");
      expect(run(["scripts/mutation-pins.mjs", "--pin", "p1", "--root", root, "--manifest", manifest, "--record", subsetRec, "--json"]).status).toBe(0);
      const vSubset = run(["scripts/mutation-pins.mjs", "--verify", subsetRec, "--head", c1, "--root", root, "--manifest", manifest, "--json"]);
      expect(vSubset.status).toBe(1);
      const subKinds = JSON.parse(vSubset.stdout).findings.map((f: any) => f.kind);
      expect(subKinds).toContain("pins-digest-mismatch");
      expect(subKinds).toContain("missing-pin");

      // 4) Advancing HEAD makes earlier receipt stale (head-mismatch).
      writeFileSync(join(root, "extra.txt"), "move head\n");
      git(["add", "extra.txt"]);
      git(["commit", "-m", "advance"]);
      const vStale = run(["scripts/mutation-pins.mjs", "--verify", goodRec, "--head", "HEAD", "--root", root, "--manifest", manifest, "--json"]);
      expect(vStale.status).toBe(1);
      expect(JSON.parse(vStale.stdout).findings.map((f: any) => f.kind)).toContain("head-mismatch");

      // 5) Tampered receipts fail closed on every invariant.
      const base = JSON.parse(readFileSync(goodRec, "utf8"));
      const verifyMutated = (name: string, mut: (d: any) => void) => {
        const copy = JSON.parse(JSON.stringify(base));
        mut(copy);
        const p = join(outDir, `${name}.json`);
        writeFileSync(p, JSON.stringify(copy, null, 2));
        const r = run(["scripts/mutation-pins.mjs", "--verify", p, "--head", c1, "--root", root, "--manifest", manifest, "--json"]);
        expect(r.status, `${name}: ${r.stdout} ${r.stderr}`).toBe(1);
        return JSON.parse(r.stdout).findings.map((f: any) => f.kind);
      };
      expect(verifyMutated("bad-schema", (d) => { d.schema = "wrong/1"; })).toContain("bad-schema");
      expect(verifyMutated("bad-ts", (d) => { d.recorded_at = "1"; })).toContain("bad-recorded-at");
      expect(verifyMutated("bad-ts-feb30", (d) => { d.recorded_at = "2026-02-30T00:00:00Z"; })).toContain("bad-recorded-at");
      expect(verifyMutated("bad-ts-nonleap", (d) => { d.recorded_at = "2026-02-29T00:00:00Z"; })).toContain("bad-recorded-at");
      expect(verifyMutated("bad-ts-apr31", (d) => { d.recorded_at = "2026-04-31T00:00:00Z"; })).toContain("bad-recorded-at");
      expect(verifyMutated("bad-ts-month13", (d) => { d.recorded_at = "2026-13-01T00:00:00Z"; })).toContain("bad-recorded-at");
      expect(verifyMutated("bad-ts-hour24", (d) => { d.recorded_at = "2026-05-10T24:00:00Z"; })).toContain("bad-recorded-at");
      expect(verifyMutated("bad-ts-tz25", (d) => { d.recorded_at = "2026-05-10T12:00:00+25:00"; })).toContain("bad-recorded-at");
      // Positive calendar check: valid leap-day timestamp passes.
      {
        const leapCopy = JSON.parse(JSON.stringify(base));
        leapCopy.recorded_at = "2024-02-29T23:59:59+08:00";
        const leapPath = join(outDir, "leap-ok.json");
        writeFileSync(leapPath, JSON.stringify(leapCopy, null, 2));
        const rLeap = run(["scripts/mutation-pins.mjs", "--verify", leapPath, "--head", c1, "--root", root, "--manifest", manifest, "--json"]);
        expect(rLeap.status, rLeap.stdout + rLeap.stderr).toBe(0);
        expect(JSON.parse(rLeap.stdout).ok).toBe(true);
      }
      // Only change the pins field of a genuine full-set run receipt. The
      // array-shape rejection must stand on its own, with all other fields valid.
      expect(verifyMutated("missing-pins", (d) => { delete d.pins; })).toEqual(["bad-pins"]);
      for (const [name, pins] of [["null", null], ["object", {}], ["string", "pins"], ["number", 2], ["boolean", true]] as const) {
        expect(verifyMutated(`bad-pins-${name}`, (d) => { d.pins = pins; })).toEqual(["bad-pins"]);
      }
      expect(verifyMutated("not-ok", (d) => { d.ok = false; })).toContain("not-ok");
      expect(verifyMutated("dirty", (d) => { d.worktree_dirty = true; })).toContain("dirty-worktree");
      expect(verifyMutated("dirty-null", (d) => { d.worktree_dirty = null; })).toContain("dirty-worktree");
      expect(verifyMutated("survived", (d) => { d.pins[0].status = "survived"; })).toContain("pin-not-killed");
      expect(verifyMutated("unrestored", (d) => { d.pins[1].restored = false; })).toContain("pin-not-killed");
      expect(verifyMutated("count-mismatch", (d) => { d.killed = 1; })).toContain("count-mismatch");
      const dupExtraKinds = verifyMutated("dup-extra", (d) => {
        d.pins.push({ ...d.pins[0] }, { id: "ghost", ok: true, status: "killed", restored: true });
      });
      expect(dupExtraKinds).toContain("duplicate-pin");
      expect(dupExtraKinds).toContain("unexpected-pin");

      // 6) Invalid --verify CLI usage/paths/refs exit rc2; in --json mode stdout is a single {"error":"..."} and stderr is empty.
      const badJson = join(outDir, "bad.json");
      writeFileSync(badJson, "{not json");
      const arrJson = join(outDir, "arr.json");
      writeFileSync(arrJson, "[]");
      for (const badArgs of [
        ["scripts/mutation-pins.mjs", "--head", "HEAD"],
        ["scripts/mutation-pins.mjs", "--verify"],
        ["scripts/mutation-pins.mjs", "--verify", "   "],
        ["scripts/mutation-pins.mjs", "--verify", goodRec, "--verify", goodRec],
        ["scripts/mutation-pins.mjs", "--verify", goodRec, "--head", c1, "--head", c1],
        ["scripts/mutation-pins.mjs", "--verify", goodRec, "--record", join(outDir, "nope.json")],
        ["scripts/mutation-pins.mjs", "--verify", goodRec, "--list"],
        ["scripts/mutation-pins.mjs", "--verify", goodRec, "--check-anchors"],
        ["scripts/mutation-pins.mjs", "--verify", goodRec, "--pin", "p1"],
        ["scripts/mutation-pins.mjs", "--verify", outDir],
        ["scripts/mutation-pins.mjs", "--verify", join(outDir, "missing.json")],
        ["scripts/mutation-pins.mjs", "--verify", badJson],
        ["scripts/mutation-pins.mjs", "--verify", arrJson],
        ["scripts/mutation-pins.mjs", "--verify", goodRec, "--head", "no-such-ref", "--root", root],
        ["scripts/mutation-pins.mjs", "--list", "--check-anchors"],
      ]) {
        const r = run(badArgs);
        expect(r.status, badArgs.join(" ") + "\n" + r.stderr).toBe(2);
        expect(r.stdout, badArgs.join(" ")).toBe("");
        expect(r.stderr, badArgs.join(" ")).toContain("usage:");
      }
      for (const badJsonArgs of [
        ["scripts/mutation-pins.mjs", "--verify", "--json"],
        ["scripts/mutation-pins.mjs", "--json", "--verify"],
        ["scripts/mutation-pins.mjs", "--verify", join(outDir, "missing.json"), "--json"],
        ["scripts/mutation-pins.mjs", "--verify", outDir, "--json"],
        ["scripts/mutation-pins.mjs", "--verify", badJson, "--json"],
        ["scripts/mutation-pins.mjs", "--verify", arrJson, "--json"],
        ["scripts/mutation-pins.mjs", "--verify", goodRec, "--head", "no-such-ref", "--root", root, "--json"],
        ["scripts/mutation-pins.mjs", "--head", "HEAD", "--json"],
        ["scripts/mutation-pins.mjs", "--unknown-flag", "--json"],
        ["scripts/mutation-pins.mjs", "--json", "--json"],
      ]) {
        const r = run(badJsonArgs);
        expect(r.status, badJsonArgs.join(" ") + "\n" + r.stdout + "\n" + r.stderr).toBe(2);
        expect(r.stderr, badJsonArgs.join(" ")).toBe("");
        const parsed = JSON.parse(r.stdout);
        expect(Object.keys(parsed), badJsonArgs.join(" ")).toEqual(["error"]);
        expect(typeof parsed.error, badJsonArgs.join(" ")).toBe("string");
        expect(parsed.error, badJsonArgs.join(" ")).toContain("mutation-pins:");
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      rmSync(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

// #96 元测试：钉住上面四条「依赖历史提交对象」的用例在环境正常时**确实跑了**。
// 为什么需要（PR #451 复核 446ce672 判词非阻断建议第 1 条）：复核把 needHistory 改成恒 skip
// （missing.length || true）后，4 条目标用例被静默吞掉、套件仍全绿，无人抓。根因是测试无法
// 自证「自己没有过度 skip」——skip 条件一旦放宽，唯一表现就是「少跑了」，而少跑不会失败。
// 本用例把这条自证补上：环境正常（完整历史）时，那四条必须没有跳过；只有环境确实不满足时才允许跳过。
describe("#96 skip-guard: 依赖历史对象的四条用例在完整克隆下必须真跑", () => {
  it("完整历史下四条都不许被 skip（环境不满足时本用例自身 skip）", (ctx) => {
    // #96 修正（D）：前提走独立探针，不经过被守护的 hasObject()/historyAvailable()
    if (!fullHistoryByIndependentProbe()) {
      ctx.skip("shallow clone: 无完整历史，本条自证无从成立（git fetch --unshallow 后即跑）");
      return;
    }
    // 四条用例都在本文件内、按声明顺序先于本条执行完毕，故登记表应恰好收齐四项。
    expect(
      historyDecisions,
      "本条要和同文件里的四条 #96 用例一起跑（只挑本条 -t 'skip-guard' 会假红：登记表为空）。用 pnpm vitest run packages/ops/tools/tests/gates.spec.ts 全文件跑。",
    ).toHaveLength(4);
    // 两条都要满足：不许因环境跳过（抓「无条件 skip」类变异），
    // 且必须跑到用例最后（抓「条件被改歪、用例走了错路径」类变异）。
    const skipped = historyDecisions.filter((d) => d.skipped).map((d) => d.name);
    expect(
      skipped,
      `完整历史下这些用例被跳过了，说明 skip 条件被放宽（放回去的变异：missing.length || true）：${skipped.join(", ")}`,
    ).toEqual([]);
    const notRun = historyDecisions.filter((d) => !d.completed).map((d) => d.name);
    expect(
      notRun,
      `完整历史下这些用例没跑到最后一条断言（走了错路径或中途失败）：${notRun.join(", ")}`,
    ).toEqual([]);
  });
});
