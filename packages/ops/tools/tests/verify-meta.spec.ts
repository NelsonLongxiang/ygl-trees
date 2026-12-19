/**
 * `verify meta` v1 (charter §4.1, 0.111.0): verifier-repo admission rules
 * R1 AGENTS.md, R2 verify/meta.json ↔ spec files, R3 no stray executables.
 * rc mirrors the report verdict (0 PASS / 1 FAIL / 2 usage).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { initFixtureRepo } from "../../../../tests/support/verification-fixtures";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(__dirname, "../../../..");
const BIN = resolve(REPO, "dist/bundle/bin.cjs");
const HAS_BIN = spawnSync(process.execPath, [BIN, "--version"], { encoding: "utf8" }).status === 0;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

let HOME = "";
let base = "";

function jrun(args: string[]) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    encoding: "utf8",
    env: { ...process.env, YGL_HOME: HOME },
  });
  let j: any = null;
  try {
    j = JSON.parse((r.stdout || "").trim());
  } catch {
    j = null;
  }
  return { rc: r.status ?? -1, j, raw: (r.stdout || "") + (r.stderr || "") };
}

function repoFixture(name: string, agents = true): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  initFixtureRepo(dir);
  if (agents) writeFileSync(join(dir, "AGENTS.md"), "# fixture\n", "utf8");
  return dir;
}

describe.skipIf(!HAS_BIN)("verify meta R1-R3 (0.111.0)", () => {
  beforeAll(() => {
    HOME = mkdtempSync(join(tmpdir(), "ygl-meta-home-"));
    jrun(["db", "init"]);
    base = mkdtempSync(join(tmpdir(), "ygl-meta-repos-"));
  });

  afterAll(() => {
    rmSync(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("PASS: AGENTS.md present, empty but valid meta index, no stray scripts", () => {
    const dir = repoFixture("good");
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "verify"), { recursive: true });
    writeFileSync(join(dir, "verify", "meta.json"), JSON.stringify({ meta_index_version: 1, specs: [] }), "utf8");
    writeFileSync(join(dir, "scripts", "release.sh"), "#!/bin/sh\n", "utf8"); // intentional home, not loose
    const r = jrun(["verify", "meta", dir, "--json"]);
    expect(r.rc).toBe(0);
    expect(r.j.verdict).toBe("PASS");
    expect(r.j.meta_version).toBe("1.4");
    // a v1 index keeps the v1 report shape: R1–R3 only, registrations not read
    expect(r.j.meta_index_version).toBe(1);
    expect(r.j.rules.map((x: any) => x.id)).toEqual(["R1", "R2", "R3"]);
    expect(r.j.rules.every((x: any) => x.verdict === "PASS")).toBe(true);
  });

  // ── meta_index_version 2 (charter v1.1 §4.4 registrations, v1.2 R5a; #27 plan T7a)
  const v2 = (extra: Record<string, unknown> = {}) => JSON.stringify({ meta_index_version: 2, specs: [], orchestration: [], tooling: [], ...extra });
  const rule = (r: any, id: string) => r.j.rules.find((x: any) => x.id === id);

  it("v2: explicit empty registrations judge PASS and add R5a to the report", () => {
    const dir = repoFixture("v2-empty");
    mkdirSync(join(dir, "verify"), { recursive: true });
    writeFileSync(join(dir, "verify", "meta.json"), v2(), "utf8");
    const r = jrun(["verify", "meta", dir, "--json"]);
    expect(r.rc).toBe(0);
    expect(r.j.verdict).toBe("PASS");
    expect(r.j.meta_index_version).toBe(2);
    expect(r.j.rules.map((x: any) => x.id)).toEqual(["R1", "R2", "R3", "R5a"]);
    expect(rule(r, "R5a").evidence).toMatchObject({ entries: 0 });
    expect(String(rule(r, "R5a").evidence.clock)).toMatch(/not compared/);
  });

  it("v2 source_roots: declared product root exempts .ts; a root-level .ts still needs registration", () => {
    const dir = repoFixture("v2-roots");
    mkdirSync(join(dir, "verify"), { recursive: true });
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "app.ts"), "export const x = 1;\n", "utf8");
    writeFileSync(join(dir, "vitest.config.ts"), "export default {};\n", "utf8");
    writeFileSync(join(dir, "verify", "meta.json"), v2({ source_roots: ["src"] }), "utf8");
    // src/app.ts is exempt by declaration; vitest.config.ts is root-level → scanned
    let r = jrun(["verify", "meta", dir, "--json"]);
    expect(r.rc).toBe(1);
    expect(JSON.stringify(rule(r, "R3").evidence)).toMatch(/vitest\.config\.ts/);
    expect(JSON.stringify(rule(r, "R3").evidence)).not.toMatch(/src\/app\.ts/);
    writeFileSync(join(dir, "verify", "meta.json"), v2({ source_roots: ["src"], tooling: [{ path: "vitest.config.ts", sha256: sha("export default {};\n"), role: "test" }] }), "utf8");
    r = jrun(["verify", "meta", dir, "--json"]);
    expect(r.rc).toBe(0);
    expect(r.j.verdict).toBe("PASS");
  });

  it("v2 source_roots: '.', '..' or absolute entries are R2 shape failures", () => {
    const dir = repoFixture("v2-roots-bad");
    mkdirSync(join(dir, "verify"), { recursive: true });
    for (const bad of [".", "../x", "/abs", "src/"]) {
      writeFileSync(join(dir, "verify", "meta.json"), v2({ source_roots: [bad] }), "utf8");
      const r = jrun(["verify", "meta", dir, "--json"]);
      expect(r.rc, bad).toBe(1);
      expect(rule(r, "R2").verdict, bad).toBe("FAIL");
      expect(JSON.stringify(rule(r, "R2").evidence), bad).toMatch(/source_roots/);
    }
  });

  it("v2 reregistrations[]: audit entries are shape-checked at admission (R2)", () => {
    const dir = repoFixture("v2-rereg");
    mkdirSync(join(dir, "verify"), { recursive: true });
    mkdirSync(join(dir, "scripts"), { recursive: true });
    const BODY = "#!/bin/sh\necho x\n";
    writeFileSync(join(dir, "scripts", "x.sh"), BODY, "utf8");
    const body = sha(BODY);
    const bad = v2({ tooling: [{ path: "scripts/x.sh", sha256: body, role: "build" }], reregistrations: [{ path: "scripts/x.sh" }] });
    writeFileSync(join(dir, "verify", "meta.json"), bad, "utf8");
    let r = jrun(["verify", "meta", dir, "--json"]);
    expect(r.rc).toBe(1);
    expect(rule(r, "R2").verdict).toBe("FAIL");
    expect(JSON.stringify(rule(r, "R2").evidence)).toMatch(/reregistrations/);

    const good = v2({
      tooling: [{ path: "scripts/x.sh", sha256: body, role: "build" }],
      reregistrations: [{ path: "scripts/x.sh", old_sha256: "0".repeat(64), new_sha256: body, reason: "byte change", at: "2026-10-22T00:00:00.000Z" }],
    });
    writeFileSync(join(dir, "verify", "meta.json"), good, "utf8");
    r = jrun(["verify", "meta", dir, "--json"]);
    expect(r.rc).toBe(0);
    expect(r.j.verdict).toBe("PASS");
  });

  it("v2 .ts closure: without source_roots every tracked .ts is an unregistered executable", () => {
    const dir = repoFixture("v2-ts-strict");
    mkdirSync(join(dir, "verify"), { recursive: true });
    mkdirSync(join(dir, "lib"), { recursive: true });
    writeFileSync(join(dir, "lib", "run.ts"), "console.log(1);\n", "utf8");
    writeFileSync(join(dir, "verify", "meta.json"), v2(), "utf8");
    const r = jrun(["verify", "meta", dir, "--json"]);
    expect(r.rc).toBe(1);
    expect(JSON.stringify(rule(r, "R3").evidence)).toMatch(/lib\/run\.ts/);
  });

  it("v2 R3: a root script is admissible only when registered in tooling[] with a matching sha256", () => {
    const dir = repoFixture("v2-tooling");
    mkdirSync(join(dir, "verify"), { recursive: true });
    const body = "#!/usr/bin/env node\nconsole.log('build');\n";
    writeFileSync(join(dir, "build.mjs"), body, "utf8");
    // unregistered → stray (same as v1)
    writeFileSync(join(dir, "verify", "meta.json"), v2(), "utf8");
    expect(rule(jrun(["verify", "meta", dir, "--json"]), "R3").verdict).toBe("FAIL");
    // registered with the right sha → admissible
    writeFileSync(join(dir, "verify", "meta.json"), v2({ tooling: [{ path: "build.mjs", sha256: sha(body), role: "build" }] }), "utf8");
    const ok = jrun(["verify", "meta", dir, "--json"]);
    expect(ok.rc).toBe(0);
    expect(rule(ok, "R3")).toMatchObject({ verdict: "PASS", evidence: { registered: { orchestration: 0, tooling: 1 } } });
    // registered but the file changed → not admissible, named
    writeFileSync(join(dir, "verify", "meta.json"), v2({ tooling: [{ path: "build.mjs", sha256: sha("other"), role: "build" }] }), "utf8");
    const drift = rule(jrun(["verify", "meta", dir, "--json"]), "R3");
    expect(drift.verdict).toBe("FAIL");
    expect(drift.evidence.problems.join(" ")).toMatch(/registered tooling sha256 mismatch: build\.mjs/);
    // registration shape is R2's: unknown role / bad sha hex / duplicate path
    writeFileSync(join(dir, "verify", "meta.json"), v2({ tooling: [{ path: "build.mjs", sha256: sha(body), role: "orchestrate" }] }), "utf8");
    const badRole = rule(jrun(["verify", "meta", dir, "--json"]), "R2");
    expect(badRole.verdict).toBe("FAIL");
    expect(badRole.evidence.problems.join(" ")).toMatch(/role "orchestrate" not in build\|test\|release\|gate/);
    writeFileSync(join(dir, "verify", "meta.json"), v2({ tooling: [{ path: "build.mjs", sha256: "abc", role: "build" }, { path: "build.mjs", sha256: sha(body), role: "gate" }] }), "utf8");
    const dup = rule(jrun(["verify", "meta", dir, "--json"]), "R2");
    expect(dup.evidence.problems.join(" ")).toMatch(/sha256 must be 64 lowercase hex/);
    expect(dup.evidence.problems.join(" ")).toMatch(/registered twice/);
    // v2 also scans .py (charter R3 list); v1 keeps its original scan set
    writeFileSync(join(dir, "verify", "meta.json"), v2({ tooling: [{ path: "build.mjs", sha256: sha(body), role: "build" }] }), "utf8");
    writeFileSync(join(dir, "probe.py"), "print(1)\n", "utf8");
    expect(rule(jrun(["verify", "meta", dir, "--json"]), "R3").evidence.problems.join(" ")).toMatch(/loose script at repo root: probe\.py/);
  });

  it("v2 R3 (#22, reviewer P2): a scripts/ file is no longer exempt by directory name — registration is the only exemption", () => {
    const dir = repoFixture("v2-scripts-dir");
    mkdirSync(join(dir, "verify", "specs"), { recursive: true });
    mkdirSync(join(dir, "scripts"), { recursive: true });
    const specRel = "verify/specs/s1.json";
    const specBody = '{"spec_id":"spec_meta_3"}\n';
    writeFileSync(join(dir, specRel), specBody, "utf8");
    const runner = "#!/usr/bin/env node\nimport { spawnSync } from 'node:child_process';\nspawnSync('ygl-trees', ['verify', 'run', 'spec_x', '--db', 'snap.sqlite']);\n";
    writeFileSync(join(dir, "scripts", "run.mjs"), runner, "utf8");
    const specs = [{ file: specRel, sha256: sha(specBody) }];
    // unregistered → stray, even under scripts/ (v1 would have waved it through by directory)
    writeFileSync(join(dir, "verify", "meta.json"), v2({ specs }), "utf8");
    const stray = jrun(["verify", "meta", dir, "--json"]);
    expect(stray.rc).toBe(1);
    expect(rule(stray, "R3").evidence.problems.join(" ")).toMatch(/unregistered executable: scripts\/run\.mjs/);
    // registered as tooling → still refused: it drives verification in a repo that lists specs
    writeFileSync(join(dir, "verify", "meta.json"), v2({ specs, tooling: [{ path: "scripts/run.mjs", sha256: sha(runner), role: "test" }] }), "utf8");
    const drives = rule(jrun(["verify", "meta", dir, "--json"]), "R3");
    expect(drives.verdict).toBe("FAIL");
    expect(drives.evidence.problems.join(" ")).toMatch(/tooling must not drive verification.*scripts\/run\.mjs/);
    expect(drives.evidence.problems.join(" ")).not.toMatch(/unregistered executable/); // judged once, not twice
    // #22: a v1 index turns the tooling scan OFF — admission is unproven, not
    // proven. R3 is NEEDS-MATERIAL naming the v1 gap (never a silent PASS).
    writeFileSync(join(dir, "verify", "meta.json"), JSON.stringify({ meta_index_version: 1, specs }), "utf8");
    const v1r3 = rule(jrun(["verify", "meta", dir, "--json"]), "R3");
    expect(v1r3.verdict).toBe("NEEDS-MATERIAL");
    expect(String(v1r3.evidence.reason)).toMatch(/v1 index: tooling dirs not checked/);
  });

  it("v2 R3: the argv-array idiom ygl([\"verify\", \"run\", …]) counts as driving verification", () => {
    const dir = repoFixture("v2-argv-form");
    mkdirSync(join(dir, "verify", "specs"), { recursive: true });
    const specRel = "verify/specs/s1.json";
    const specBody = '{"spec_id":"spec_meta_4"}\n';
    writeFileSync(join(dir, specRel), specBody, "utf8");
    const body = 'import { ygl } from "./lib/common.mjs";\nconst r = ygl(["verify", "run", specId, "--db", file]);\n';
    writeFileSync(join(dir, "judge.mjs"), body, "utf8");
    writeFileSync(join(dir, "verify", "meta.json"), v2({ specs: [{ file: specRel, sha256: sha(specBody) }], tooling: [{ path: "judge.mjs", sha256: sha(body), role: "gate" }] }), "utf8");
    const r3 = rule(jrun(["verify", "meta", dir, "--json"]), "R3");
    expect(r3.verdict).toBe("FAIL");
    expect(r3.evidence.problems.join(" ")).toMatch(/tooling must not drive verification.*judge\.mjs/);
  });

  it("v2 R3 in a git checkout: gitignored build output is out of scope, an untracked script is in", () => {
    const dir = repoFixture("v2-git");
    spawnSync("git", ["init", "-q"], { cwd: dir });
    mkdirSync(join(dir, "verify"), { recursive: true });
    mkdirSync(join(dir, "dist"), { recursive: true });
    mkdirSync(join(dir, "tmp"), { recursive: true });
    writeFileSync(join(dir, ".gitignore"), "dist/\ntmp/\n", "utf8");
    writeFileSync(join(dir, "dist", "bin.cjs"), "module.exports = 1;\n", "utf8"); // ignored → never a candidate
    writeFileSync(join(dir, "tmp", "scratch.sh"), "#!/bin/sh\n", "utf8"); // tmp/ exempt and gitignored
    const hack = "#!/bin/sh\necho hack\n";
    writeFileSync(join(dir, "hack.sh"), hack, "utf8"); // untracked, not ignored → a stray
    writeFileSync(join(dir, "verify", "meta.json"), v2(), "utf8");
    const r = jrun(["verify", "meta", dir, "--json"]);
    const problems = rule(r, "R3").evidence.problems.join(" ");
    expect(problems).toMatch(/loose script at repo root: hack\.sh/);
    expect(problems).not.toMatch(/dist\/bin\.cjs/);
    expect(problems).not.toMatch(/tmp\/scratch\.sh/);
    writeFileSync(join(dir, "verify", "meta.json"), v2({ tooling: [{ path: "hack.sh", sha256: sha(hack), role: "build" }] }), "utf8");
    const ok = jrun(["verify", "meta", dir, "--json"]);
    expect(ok.rc).toBe(0);
    expect(rule(ok, "R3")).toMatchObject({ verdict: "PASS", evidence: { registered: { tooling: 1 } } });
  });

  it("v2 R3: tooling must not drive verification in a repo that lists specs", () => {
    const dir = repoFixture("v2-tooling-drives");
    mkdirSync(join(dir, "verify", "specs"), { recursive: true });
    const specRel = "verify/specs/s1.json";
    const specBody = '{"spec_id":"spec_meta_2"}\n';
    writeFileSync(join(dir, specRel), specBody, "utf8");
    const gate = "#!/bin/sh\nygl-trees verify run spec_x --db snap.sqlite\n";
    writeFileSync(join(dir, "gate.sh"), gate, "utf8");
    const index = (specs: unknown[]) => v2({ specs, tooling: [{ path: "gate.sh", sha256: sha(gate), role: "gate" }] });
    // no specs listed → a tooling script may call verify (e.g. a product's own smoke test)
    writeFileSync(join(dir, specRel), specBody, "utf8");
    rmSync(join(dir, "verify", "specs"), { recursive: true, force: true });
    writeFileSync(join(dir, "verify", "meta.json"), index([]), "utf8");
    expect(rule(jrun(["verify", "meta", dir, "--json"]), "R3").verdict).toBe("PASS");
    // specs listed → the same script must be orchestration (with a sunset), not tooling
    mkdirSync(join(dir, "verify", "specs"), { recursive: true });
    writeFileSync(join(dir, specRel), specBody, "utf8");
    writeFileSync(join(dir, "verify", "meta.json"), index([{ file: specRel, sha256: sha(specBody) }]), "utf8");
    const r3 = rule(jrun(["verify", "meta", dir, "--json"]), "R3");
    expect(r3.verdict).toBe("FAIL");
    expect(r3.evidence.problems.join(" ")).toMatch(/tooling must not drive verification.*gate\.sh/);
  });

  it("v2 R5a: declared orchestration must sit under verify/orchestration/ with sha, §4.7 replaced_by and a full semver sunset — no clock", () => {
    const dir = repoFixture("v2-orchestration");
    mkdirSync(join(dir, "verify", "orchestration"), { recursive: true });
    const body = "export const run = () => 0;\n";
    writeFileSync(join(dir, "verify", "orchestration", "run.mjs"), body, "utf8");
    const entry = (over: Record<string, unknown> = {}) => ({ path: "verify/orchestration/run.mjs", sha256: sha(body), role: "invoke", replaced_by: "verify tree run", sunset: "0.120.0", ...over });
    const judge = (e: Record<string, unknown>) => {
      writeFileSync(join(dir, "verify", "meta.json"), v2({ orchestration: [e] }), "utf8");
      return jrun(["verify", "meta", dir, "--json"]);
    };
    // valid entry: R3 exempts the file by registration, R5a PASS, and a far
    // sunset on an old engine is NOT compared (R5b is audit-side)
    const ok = judge(entry());
    expect(ok.rc).toBe(0);
    expect(rule(ok, "R3").verdict).toBe("PASS");
    expect(rule(ok, "R5a")).toMatchObject({ verdict: "PASS", evidence: { entries: 1 } });
    const past = judge(entry({ sunset: "0.1.0" }));
    expect(rule(past, "R5a").verdict).toBe("PASS"); // static rule: no clock comparison
    // each R5a defect is named
    expect(rule(judge(entry({ replaced_by: "verify tree-run" })), "R5a").evidence.problems.join(" ")).toMatch(/replaced_by "verify tree-run" is not a §4\.7 primitive/);
    expect(rule(judge(entry({ sunset: "0.120" })), "R5a").evidence.problems.join(" ")).toMatch(/sunset must be a full MAJOR\.MINOR\.PATCH/);
    expect(rule(judge(entry({ sha256: sha("drift") })), "R5a").evidence.problems.join(" ")).toMatch(/orchestration sha256 mismatch/);
    // outside verify/orchestration/: R5a names the location AND R3 still sees a stray file
    writeFileSync(join(dir, "run.mjs"), body, "utf8");
    const outside = judge(entry({ path: "run.mjs" }));
    expect(rule(outside, "R5a").evidence.problems.join(" ")).toMatch(/must be under verify\/orchestration\//);
    expect(rule(outside, "R3").evidence.problems.join(" ")).toMatch(/verify\/orchestration\/run\.mjs/);
    rmSync(join(dir, "run.mjs"));
    // a v1 index never reads registrations: the same file is stray under v1
    writeFileSync(join(dir, "verify", "meta.json"), JSON.stringify({ meta_index_version: 1, specs: [], orchestration: [entry()] }), "utf8");
    const v1 = jrun(["verify", "meta", dir, "--json"]);
    expect(v1.j.rules.map((x: any) => x.id)).toEqual(["R1", "R2", "R3"]);
    expect(rule(v1, "R3").evidence.problems.join(" ")).toMatch(/stray executable outside tooling dirs: verify\/orchestration\/run\.mjs/);
  });

  it("FAIL R1: missing AGENTS.md at repo root", () => {
    const dir = repoFixture("no-agents", false);
    const r = jrun(["verify", "meta", dir, "--json"]);
    expect(r.rc).toBe(1);
    expect(r.j.verdict).toBe("FAIL");
    expect(r.j.rules.find((x: any) => x.id === "R1").verdict).toBe("FAIL");
  });

  it("FAIL R3: stray root script / docs executable / unignored tmp", () => {
    const stray = repoFixture("stray-root");
    writeFileSync(join(stray, "run.sh"), "#!/bin/sh\n", "utf8");
    expect(jrun(["verify", "meta", stray, "--json"]).j.rules.find((x: any) => x.id === "R3").verdict).toBe("FAIL");

    const docsExec = repoFixture("docs-exec");
    mkdirSync(join(docsExec, "docs"), { recursive: true });
    writeFileSync(join(docsExec, "docs", "probe.mjs"), "export {}\n", "utf8");
    expect(jrun(["verify", "meta", docsExec, "--json"]).j.rules.find((x: any) => x.id === "R3").verdict).toBe("FAIL");

    const unignoredTmp = repoFixture("tmp-unignored");
    mkdirSync(join(unignoredTmp, "tmp"), { recursive: true });
    expect(jrun(["verify", "meta", unignoredTmp, "--json"]).j.rules.find((x: any) => x.id === "R3").verdict).toBe("FAIL");
    writeFileSync(join(unignoredTmp, ".gitignore"), "tmp/\n", "utf8");
    expect(jrun(["verify", "meta", unignoredTmp, "--json"]).j.rules.find((x: any) => x.id === "R3").verdict).toBe("PASS");
  });

  it("#22 zero-scan is NEEDS-MATERIAL, not PASS (no index domain)", () => {
    const dir = repoFixture("no-index-domain");
    const r = jrun(["verify", "meta", dir, "--json"]);
    expect(r.rc).toBe(1);
    expect(r.j.verdict).toBe("NEEDS-MATERIAL");
    const r2 = r.j.rules.find((x: any) => x.id === "R2");
    expect(r2.verdict).toBe("NEEDS-MATERIAL");
    expect(r2.evidence.skipped).toBe(true);
  });

  it("#22 R3 scans the whole tree (lib/probe.mjs rejected; tooling dirs allowed)", () => {
    const dir = repoFixture("stray-lib");
    mkdirSync(join(dir, "verify"), { recursive: true });
    writeFileSync(join(dir, "verify", "meta.json"), JSON.stringify({ meta_index_version: 1, specs: [] }), "utf8");
    mkdirSync(join(dir, "lib"), { recursive: true });
    writeFileSync(join(dir, "lib", "probe.mjs"), "export {}\n", "utf8");
    const r3 = jrun(["verify", "meta", dir, "--json"]).j.rules.find((x: any) => x.id === "R3");
    expect(r3.verdict).toBe("FAIL");
    expect(JSON.stringify(r3.evidence)).toMatch(/stray executable outside tooling dirs: lib\/probe\.mjs/);
  });

  it("#25c: a subdir of a verifier repo resolves to the repo root (walk-up)", () => {
    const dir = repoFixture("walkup-repo");
    mkdirSync(join(dir, "verify"), { recursive: true });
    writeFileSync(join(dir, "verify", "meta.json"), JSON.stringify({ meta_index_version: 1, specs: [] }), "utf8");
    mkdirSync(join(dir, "deep", "nested"), { recursive: true });
    const r = jrun(["verify", "meta", join(dir, "deep", "nested"), "--json"]);
    expect(r.rc).toBe(0);
    expect(r.j.verdict).toBe("PASS");
    // #26: the CLI reports the real path (macOS tmpdir is /var → /private/var)
    expect(r.j.repo).toBe(realpathSync(dir));
  });

  it("R2: index ↔ spec files consistency (both directions + sha)", () => {
    const dir = repoFixture("indexed");
    mkdirSync(join(dir, "verify", "specs"), { recursive: true });
    const specRel = "verify/specs/s1.json";
    const specBody = '{"spec_id":"spec_meta_1"}\n';
    writeFileSync(join(dir, specRel), specBody, "utf8");
    writeFileSync(join(dir, "verify", "meta.json"), JSON.stringify({ meta_index_version: 1, specs: [{ file: specRel, sha256: sha(specBody) }] }), "utf8");
    const ok = jrun(["verify", "meta", dir, "--json"]);
    expect(ok.j.rules.find((x: any) => x.id === "R2")).toMatchObject({ verdict: "PASS", evidence: { listed: 1 } });

    writeFileSync(join(dir, "verify", "meta.json"), JSON.stringify({ meta_index_version: 1, specs: [{ file: specRel, sha256: sha("other") }] }), "utf8");
    expect(jrun(["verify", "meta", dir, "--json"]).j.rules.find((x: any) => x.id === "R2").verdict).toBe("FAIL");

    writeFileSync(join(dir, "verify", "meta.json"), JSON.stringify({ meta_index_version: 1, specs: [] }), "utf8");
    expect(jrun(["verify", "meta", dir, "--json"]).j.rules.find((x: any) => x.id === "R2").evidence.problems.join(" ")).toMatch(/unlisted spec file/);

    // 3 is known since R6 landed; 4 is the unknown-by-name case
    writeFileSync(join(dir, "verify", "meta.json"), JSON.stringify({ meta_index_version: 4, specs: [] }), "utf8");
    const badVer = jrun(["verify", "meta", dir, "--json"]).j.rules.find((x: any) => x.id === "R2");
    expect(badVer.verdict).toBe("FAIL");
    expect(String(badVer.evidence.reason)).toMatch(/unknown meta_index_version 4 \(supported: 1, 2, 3\)/);

    // K3 复审微项：unknown index version 99 is rejected by name (never silently
    // mis-read) and names the whole supported set.
    writeFileSync(join(dir, "verify", "meta.json"), JSON.stringify({ meta_index_version: 99, specs: [] }), "utf8");
    const v99 = jrun(["verify", "meta", dir, "--json"]).j.rules.find((x: any) => x.id === "R2");
    expect(v99.verdict).toBe("FAIL");
    expect(String(v99.evidence.reason)).toMatch(/unknown meta_index_version 99 \(supported: 1, 2, 3\)/);

    const noIndex = repoFixture("specs-no-index");
    mkdirSync(join(noIndex, "verify", "specs"), { recursive: true });
    writeFileSync(join(noIndex, "verify", "specs", "s1.json"), "{}\n", "utf8");
    expect(jrun(["verify", "meta", noIndex, "--json"]).j.rules.find((x: any) => x.id === "R2").verdict).toBe("FAIL");
  });
});

// ── R6 (META_VERSION 1.3; v3 index + explicit kind) ─────────────────────────
describe.skipIf(!HAS_BIN)("verify meta R6 Cordis framework compliance", () => {
  let H = "";
  let B = "";
  beforeAll(() => {
    H = mkdtempSync(join(tmpdir(), "ygl-meta-r6-home-"));
    const r = spawnSync(process.execPath, [BIN, "db", "init"], { encoding: "utf8", env: { ...process.env, YGL_HOME: H } });
    expect(r.status).toBe(0);
    B = mkdtempSync(join(tmpdir(), "ygl-meta-r6-repos-"));
  });
  afterAll(() => {
    rmSync(H, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    rmSync(B, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  function metaRun(dir: string) {
    const r = spawnSync(process.execPath, [BIN, "verify", "meta", dir, "--json"], { encoding: "utf8", env: { ...process.env, YGL_HOME: H } });
    return { rc: r.status ?? -1, j: JSON.parse((r.stdout || "").trim()) };
  }
  const rule = (r: any, id: string) => r.j.rules.find((x: any) => x.id === id);
  function engineRepo(name: string, mutate?: (dir: string) => void): string {
    const dir = join(B, name);
    mkdirSync(join(dir, "verify"), { recursive: true });
    mkdirSync(join(dir, "vendor", "p"), { recursive: true });
    mkdirSync(join(dir, "packages", "core", "database", "src"), { recursive: true });
    mkdirSync(join(dir, "packages", "ops", "tools", "src"), { recursive: true });
    writeFileSync(join(dir, "AGENTS.md"), "# e\n", "utf8");
    writeFileSync(join(dir, "packages", "core", "database", "src", "plugin.ts"), "export {}\n", "utf8");
    writeFileSync(join(dir, "packages", "ops", "tools", "src", "plugin.ts"), "export {}\n", "utf8");
    writeFileSync(join(dir, "vendor", "upstream.json"), JSON.stringify({ "@deepseek-ai/cordis": "4.0.5" }), "utf8");
    writeFileSync(join(dir, "vendor", "p", "package.json"), JSON.stringify({ name: "@deepseek-ai/cordis", version: "4.0.5-alpha.2", dependencies: { "@deepseek-ai/cosmokit": "workspace:~" } }), "utf8");
    writeFileSync(join(dir, "ygl.bundle.json"), JSON.stringify({ plugins: ["database", "ops", "research", "timer"] }), "utf8");
    writeFileSync(join(dir, "verify", "meta.json"), JSON.stringify({ meta_index_version: 3, kind: "engine", specs: [], orchestration: [], tooling: [], source_roots: ["packages"] }), "utf8");
    mutate?.(dir);
    return dir;
  }
  function consumerRepo(name: string, pin = "0.110.0", mutate?: (dir: string) => void): string {
    const dir = join(B, name);
    mkdirSync(join(dir, "verify"), { recursive: true });
    writeFileSync(join(dir, "AGENTS.md"), "# c\n", "utf8");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fleet", dependencies: { "ygl-trees": pin } }), "utf8");
    writeFileSync(join(dir, "verify", "meta.json"), JSON.stringify({ meta_index_version: 3, kind: "consumer", specs: [], orchestration: [], tooling: [] }), "utf8");
    mutate?.(dir);
    return dir;
  }

  it("R6 engine: vendor workspace deps + bundle order + anchors + upstream/fork version => PASS", () => {
    const r = metaRun(engineRepo("r6-engine-ok"));
    expect(r.j.meta_version).toBe("1.4");
    expect(rule(r, "R6")).toMatchObject({ id: "R6", verdict: "PASS", evidence: { kind: "engine" } });
    expect(r.j.rules.map((x: any) => x.id)).toEqual(["R1", "R2", "R3", "R5a", "R6"]);
  });

  // #518 S4: a repo may opt into the tree contract ledger check. It is off unless
  // the index asks for it, so fleet repos and older engine indexes are unaffected.
  function ledgerRepo(name: string): string {
    const dir = engineRepo(name);
    const indexPath = join(dir, "verify", "meta.json");
    const index = JSON.parse(readFileSync(indexPath, "utf8"));
    writeFileSync(indexPath, JSON.stringify({ ...index, tree_contract_ledger_required: true }));
    // The contract files are fixed; the mapped test files are whatever the manifest
    // lists. Hardcoding them here let this fixture go stale when #518 S17 added a
    // mapping: the "in sync" repo then missed a mapped file and failed R2.
    const manifest = JSON.parse(readFileSync(join(REPO, "docs/reviews/tree-contract-matrix.json"), "utf8"));
    const mapped = [...new Set<string>(manifest.rows.flatMap((row: any) => (row.tests ?? []).map((t: any) => t.file)))].sort();
    for (const rel of [
      "docs/reviews/tree-contract-matrix.json",
      "docs/reviews/tree-contract-matrix.md",
      "docs/reviews/verify-tree-run-contract-v1.2.md",
      "docs/validator-charter.md",
      "packages/ops/tools/README.md",
      "skills/ygl-trees-verify/SKILL.md",
      ...mapped,
    ]) {
      mkdirSync(join(dir, rel, ".."), { recursive: true });
      cpSync(join(REPO, rel), join(dir, rel));
    }
    return dir;
  }

  it("tree contract ledger: opt-in is off by default and passes when the ledger is in sync", () => {
    // No opt-in key: the ledger files are not even present and R2 still passes.
    expect(rule(metaRun(engineRepo("tree-ledger-off")), "R2").verdict).toBe("PASS");
    expect(rule(metaRun(ledgerRepo("tree-ledger-synced")), "R2").verdict).toBe("PASS");
  });

  it("tree contract ledger: a byte changed in the contract, manifest, a mapped test or the report turns R2 red", () => {
    const dir = ledgerRepo("tree-ledger-drift");
    for (const rel of [
      "docs/reviews/tree-contract-matrix.json",
      "docs/reviews/verify-tree-run-contract-v1.2.md",
      "packages/ops/tools/README.md",
      "packages/ops/tools/tests/verify-tree.spec.ts",
      "docs/reviews/tree-contract-matrix.md",
    ]) {
      const full = join(dir, rel);
      const original = readFileSync(full);
      writeFileSync(full, Buffer.concat([original, Buffer.from("\n")]));
      const r = metaRun(dir);
      expect(r.rc, rel).toBe(1);
      expect(r.j.verdict, rel).toBe("FAIL");
      expect(JSON.stringify(rule(r, "R2").evidence), rel).toContain("tree contract ledger");
      writeFileSync(full, original);
    }
    expect(metaRun(dir).rc).toBe(0);
  });

  it("tree contract ledger: a hand-written green row without tests, or a stale report, is named", () => {
    const manifest = "docs/reviews/tree-contract-matrix.json";
    const report = "docs/reviews/tree-contract-matrix.md";
    // A row that claims delivery but maps to no test must be refused by name.
    const noTests = ledgerRepo("tree-ledger-no-tests");
    const parsed = JSON.parse(readFileSync(join(noTests, manifest), "utf8"));
    const row = parsed.rows.find((r: any) => r.id === "Q4");
    delete row.planned;
    writeFileSync(join(noTests, manifest), JSON.stringify(parsed));
    let r = metaRun(noTests);
    expect(r.rc).toBe(1);
    expect(JSON.stringify(rule(r, "R2").evidence)).toContain("Q4: missing tests");
    // A report edited by hand no longer equals what the manifest renders.
    const handEdited = ledgerRepo("tree-ledger-hand-edited");
    writeFileSync(join(handEdited, report), readFileSync(join(handEdited, report), "utf8").replace(/\*\*planned\*\*/, "**green**"));
    r = metaRun(handEdited);
    expect(r.rc).toBe(1);
    expect(JSON.stringify(rule(r, "R2").evidence)).toContain("stale or modified");
  });

  it("R6 engine negatives: bundle order, incoherent range, no anchor, bad version, missing anchor file, missing upstream", () => {
    let dir = engineRepo("r6-engine-bundle", (d) => writeFileSync(join(d, "ygl.bundle.json"), JSON.stringify({ plugins: ["database", "ops", "timer", "research"] }), "utf8"));
    expect(JSON.stringify(rule(metaRun(dir), "R6").evidence)).toMatch(/plugins must be exactly/);
    // vendor 退役形负例①：range 与上游基线不相干（cosmokit 基线 1.8.6，range ~2.0.0）
    dir = engineRepo("r6-engine-dep", (d) => {
      writeFileSync(join(d, "vendor", "upstream.json"), JSON.stringify({ "@deepseek-ai/cordis": "4.0.5", "@deepseek-ai/cosmokit": "1.8.6" }), "utf8");
      writeFileSync(join(d, "vendor", "p", "package.json"), JSON.stringify({ name: "@deepseek-ai/cordis", version: "4.0.5", dependencies: { "@deepseek-ai/cosmokit": "~2.0.0" } }), "utf8");
    });
    expect(JSON.stringify(rule(metaRun(dir), "R6").evidence)).toMatch(/is not coherent with 1\.8\.6/);
    // 负例②：无相干锚（既不在库也无上游基线）
    dir = engineRepo("r6-engine-ghost", (d) => writeFileSync(join(d, "vendor", "p", "package.json"), JSON.stringify({ name: "@deepseek-ai/cordis", version: "4.0.5", dependencies: { "@deepseek-ai/ghost": "~9.9.9" } }), "utf8"));
    expect(JSON.stringify(rule(metaRun(dir), "R6").evidence)).toMatch(/has no coherence anchor/);
    // 负例③：版本既非上游精确对齐也非 base+fork 后缀
    dir = engineRepo("r6-engine-version", (d) => writeFileSync(join(d, "vendor", "p", "package.json"), JSON.stringify({ name: "@deepseek-ai/cordis", version: "4.0.4" }), "utf8"));
    expect(JSON.stringify(rule(metaRun(dir), "R6").evidence)).toMatch(/must be upstream 4\.0\.5 \(aligned\)/);
    dir = engineRepo("r6-engine-anchor", (d) => rmSync(join(d, "packages", "ops", "tools", "src", "plugin.ts")));
    expect(JSON.stringify(rule(metaRun(dir), "R6").evidence)).toMatch(/Cordis service anchor missing/);
    dir = engineRepo("r6-engine-upstream", (d) => rmSync(join(d, "vendor", "upstream.json")));
    expect(JSON.stringify(rule(metaRun(dir), "R6").evidence)).toMatch(/vendor\/upstream\.json missing/);
  });

  it("R6 engine retirement shape: versions aligned to upstream + coherent npm ranges => PASS（vendor 退役终态）", () => {
    const dir = engineRepo("r6-engine-retired", (d) => {
      writeFileSync(join(d, "vendor", "upstream.json"), JSON.stringify({ "@deepseek-ai/cordis": "4.0.5", "@deepseek-ai/cosmokit": "1.8.6", "@deepseek-ai/cordis-plugin-loader": "1.0.6" }), "utf8");
      writeFileSync(join(d, "vendor", "p", "package.json"), JSON.stringify({ name: "@deepseek-ai/cordis", version: "4.0.5", dependencies: { "@deepseek-ai/cosmokit": "~1.8.6" }, peerDependencies: { "@deepseek-ai/cordis-plugin-loader": "~1.0.6" } }), "utf8");
    });
    const r = metaRun(dir);
    expect(rule(r, "R6")).toMatchObject({ verdict: "PASS", evidence: { kind: "engine" } });
  });

  it("R6 consumer: pin >= contract floor => PASS; below floor => FAIL with named floor", () => {
    const ok = metaRun(consumerRepo("r6-consumer-ok", "0.110.0"));
    expect(rule(ok, "R6")).toMatchObject({ verdict: "PASS", evidence: { kind: "consumer", engine_pin: "0.110.0", engine_floor: "0.107.0" } });
    const low = metaRun(consumerRepo("r6-consumer-low", "0.106.0"));
    expect(rule(low, "R6").verdict).toBe("FAIL");
    expect(JSON.stringify(rule(low, "R6").evidence)).toMatch(/below contract 1\.2 floor 0\.107\.0/);
  });

  it("R6 consumer negatives: vendored engine and orchestration driving verify verbs", () => {
    const vendored = metaRun(consumerRepo("r6-consumer-vendor", "0.110.0", (d) => {
      mkdirSync(join(d, "vendor", "cordis"), { recursive: true });
      writeFileSync(join(d, "vendor", "cordis", "package.json"), JSON.stringify({ name: "ygl-trees", version: "0.1.0" }), "utf8");
    }));
    expect(JSON.stringify(rule(vendored, "R6").evidence)).toMatch(/must not vendor\/fork the engine/);
    const orch = metaRun(consumerRepo("r6-consumer-orch", "0.110.0", (d) => {
      mkdirSync(join(d, "verify", "orchestration"), { recursive: true });
      const rel = "verify/orchestration/run.mjs";
      const body = "// ygl-trees verify run spec\n";
      writeFileSync(join(d, rel), body, "utf8");
      writeFileSync(join(d, "verify", "meta.json"), JSON.stringify({ meta_index_version: 3, kind: "consumer", specs: [], orchestration: [{ path: rel, sha256: sha(body), role: "invoke", replaced_by: "verify tree run", sunset: "2027.1.1" }], tooling: [] }), "utf8");
    }));
    expect(JSON.stringify(rule(orch, "R6").evidence)).toMatch(/must not drive verification/);
    expect(rule(orch, "R5a").verdict).toBe("PASS");
  });

  it("v3 without kind: R2 FAIL by name (no directory heuristic); v2 keeps R1-R3+R5a shape", () => {
    const dir = join(B, "r6-nokind");
    mkdirSync(join(dir, "verify"), { recursive: true });
    writeFileSync(join(dir, "AGENTS.md"), "# x\n", "utf8");
    writeFileSync(join(dir, "verify", "meta.json"), JSON.stringify({ meta_index_version: 3, specs: [] }), "utf8");
    const r = metaRun(dir);
    expect(rule(r, "R2").verdict).toBe("FAIL");
    expect(String((rule(r, "R2").evidence.problems ?? [])[0] ?? rule(r, "R2").evidence.reason)).toMatch(/requires kind/);
    expect(rule(r, "R6")).toBeUndefined();

    const v2dir = join(B, "r6-v2");
    mkdirSync(join(v2dir, "verify"), { recursive: true });
    writeFileSync(join(v2dir, "AGENTS.md"), "# v2\n", "utf8");
    writeFileSync(join(v2dir, "verify", "meta.json"), JSON.stringify({ meta_index_version: 2, specs: [], orchestration: [], tooling: [] }), "utf8");
    const v2r = metaRun(v2dir);
    expect(v2r.j.rules.map((x: any) => x.id)).toEqual(["R1", "R2", "R3", "R5a"]);
    expect(v2r.j.meta_version).toBe("1.4");
  });
});
