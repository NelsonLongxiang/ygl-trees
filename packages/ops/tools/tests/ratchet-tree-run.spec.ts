/**
 * #518 S15 / Q4: the ratchet's fourth axis measures a fixed 4-layer x 64-leaf tree run.
 *
 * The gate mechanism (tolerance, retry, sampling discipline, per-platform baseline, an
 * unmeasurable axis with a baseline) is pinned with a fake CLI in an isolated fixture so that
 * unit tests never depend on this machine's speed. The real axis only has to show it can be
 * measured.
 */
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, parse, resolve } from "node:path";

const ROOT = resolve(__dirname, "../../../..");
const SCRIPT = join(ROOT, "scripts/ratchet.mjs");

const FAKE_CLI = `const fs = require("node:fs");
const args = process.argv.slice(2);
const log = process.env.YGL_FAKE_LOG;
const readLog = () => { try { return fs.readFileSync(log, "utf8").trim().split("\\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const key = args.filter((a) => a !== "--json").join(" ");
const priorTreeRuns = readLog().filter((e) => e.args[0] === "verify" && e.args[1] === "tree" && e.args[2] === "run").length;
fs.appendFileSync(log, JSON.stringify({ args, cwd: process.cwd(), home: process.env.YGL_HOME, tmp: [process.env.TMPDIR, process.env.TEMP, process.env.TMP] }) + "\\n");
let plan = {};
try { plan = JSON.parse(fs.readFileSync(process.env.YGL_FAKE_PLAN, "utf8")); } catch {}
if (key === "--version") { console.log(plan.version ?? "0.0.1"); process.exit(0); }
if (key === "db init") { console.log(JSON.stringify({ ok: true })); process.exit(0); }
if (key.startsWith("project new")) { console.log(JSON.stringify({ ok: true })); process.exit(0); }
if (key.startsWith("verify submit")) { console.log(JSON.stringify({ material_id: "mat_spec_ratchet" })); process.exit(0); }
if (key.startsWith("verify tree prepare")) { console.log(JSON.stringify({ tree_spec_id: "tree_spec_1" })); process.exit(0); }
if (key.startsWith("verify tree run")) {
  const sleeps = plan.treeSleeps ?? [];
  const sleep = typeof sleeps[priorTreeRuns] === "number" ? sleeps[priorTreeRuns] : (plan.treeSleep ?? 0);
  if (sleep > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, sleep);
  console.log(JSON.stringify({ verdict: "PASS" }));
  process.exit(0);
}
console.log(JSON.stringify({ error: "unexpected fake CLI args: " + key }));
process.exit(2);
`;

interface Fixture {
  root: string;
  log: string;
  home?: string;
}

/** Copy the real ratchet script into a temp root with a fake CLI, as the G6 attribution tests do. */
function makeFixture(tree?: Record<string, unknown>, plan: Record<string, unknown> = {}): Fixture {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const root = mkdtempSync(join(ROOT, "tmp/ratchet-tree-axis-"));
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "dist/bundle"), { recursive: true });
  mkdirSync(join(root, "dist/apps/web/dist"), { recursive: true });
  writeFileSync(join(root, "scripts/ratchet.mjs"), readFileSync(SCRIPT));
  writeFileSync(join(root, "dist/bundle/bin.cjs"), FAKE_CLI);
  writeFileSync(join(root, "dist/apps/web/dist/index.html"), "x");
  const metrics: Record<string, unknown> = {
    bundle_bytes: { value: Buffer.byteLength(FAKE_CLI) },
    web_dist_bytes: { value: 1 },
    cold_start_ms: { value: 100000 },
    ...(tree ? { tree_run_ms: tree } : {}),
  };
  writeFileSync(join(root, "ratchet-baseline.json"), JSON.stringify({ version: 1, _note: "fixture note", metrics }));
  const log = join(root, "fake-calls.log");
  writeFileSync(join(root, "fake-plan.json"), JSON.stringify(plan));
  writeFileSync(log, "");
  return { root, log };
}

function runRatchet(f: Fixture, args: string[] = ["--json"], nodeArgs: string[] = []) {
  const r = spawnSync(process.execPath, [...nodeArgs, join(f.root, "scripts/ratchet.mjs"), ...args], {
    cwd: f.root,
    encoding: "utf8",
    timeout: 300_000,
    env: { ...process.env, YGL_FAKE_LOG: f.log, YGL_FAKE_PLAN: join(f.root, "fake-plan.json") },
  });
  const body = r.stdout.trim() ? JSON.parse(r.stdout) : null;
  return { r, body };
}

function treeRow(body: any) {
  return body.report.find((m: any) => m.metric === "tree_run_ms");
}

function calls(f: Fixture) {
  return readFileSync(f.log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

function treeRuns(f: Fixture) {
  return calls(f).filter((e) => e.args[0] === "verify" && e.args[1] === "tree" && e.args[2] === "run");
}

describe("Q4 ratchet fourth axis", () => {
  it("reports tree_run_ms as a positive duration without disturbing the existing axes", () => {
    // This is the real axis against the real bundle: only that it measures a value, never a
    // speed verdict — a slow machine must not fail the unit test.
    const r = spawnSync(process.execPath, [SCRIPT, "--json"], {
      cwd: ROOT, encoding: "utf8", timeout: 300_000,
    });
    expect(r.error, r.stderr).toBeUndefined();
    expect(r.stdout.trim().startsWith("{"), `status=${r.status} signal=${r.signal} stdout=${JSON.stringify(r.stdout.slice(0, 300))} stderr=${JSON.stringify(r.stderr.slice(0, 1000))} env=${JSON.stringify({ VITEST: process.env.VITEST, NODE_OPTIONS: process.env.NODE_OPTIONS, NODE_ENV: process.env.NODE_ENV })}`).toBe(true);
    expect([0, 1], r.stderr).toContain(r.status);
    const report = JSON.parse(r.stdout).report as Array<{ metric: string; value: number; status: string }>;
    const keys = report.map((row) => row.metric);
    expect(keys).toEqual(["bundle_bytes", "web_dist_bytes", "cold_start_ms", "tree_run_ms"]);
    expect(report.find((row) => row.metric === "tree_run_ms")!.value).toBeGreaterThan(0);
    for (const key of ["bundle_bytes", "web_dist_bytes", "cold_start_ms"]) {
      expect(report.find((x) => x.metric === key)!.value).toBeGreaterThan(0);
    }
  }, 300_000);

  it("warms twice, takes the minimum of seven samples, and measures in the isolated home", () => {
    const f = makeFixture({ value: 300, by_platform: { linux: { value: 300 } } }, {
      treeSleep: 0,
    });
    try {
      // Control the clock in the ratchet process only. The fake CLI still runs and records
      // every invocation, but process scheduling cannot push the measured minimum over 390ms.
      // Cold start has seven timed samples, followed by two timed tree warmups and seven
      // tree samples. The warmups are deliberately faster than the measured minimum.
      const clock = join(f.root, "sample-clock.cjs");
      writeFileSync(clock, `
const durations = [10, 10, 10, 10, 10, 10, 10, 1, 2, 500, 500, 20, 500, 500, 500, 500];
let sample = 0;
let start = true;
let now = 0n;
process.hrtime.bigint = () => {
  if (!start) {
    if (sample >= durations.length) throw new Error("unexpected extra timed sample");
    now += BigInt(durations[sample++]) * 1000000n;
  }
  start = !start;
  return now;
};
process.on("exit", () => {
  if (!start || sample !== durations.length) process.exitCode = 1;
});
`);
      const { r, body } = runRatchet(f, ["--json"], ["--require", clock]);
      expect(r.status, r.stderr).toBe(0);
      const row = treeRow(body);
      expect(row).toMatchObject({ base: 300, tolerance: 90, retried: false, value: 20, status: "tightened" });
      expect(row.method).toBe("fixed-tree-warm2-min7-retry-once");
      expect(row.tolerance_rel).toBe(0.3);
      expect(row.platform).toBe(process.platform);
      expect(row.base_source).toBe(process.platform);
      const runs = treeRuns(f);
      expect(runs).toHaveLength(9); // 2 warmups + 7 samples; no retry on held
      // Every tree-fixture CLI call runs from the neutral root, never from inside the repo/home,
      // and writes its scratch (ygl-verify-snapshots) inside the isolated home: TMPDIR/TEMP/TMP
      // all point there, so nothing lands in the enclosing checkout whichever user runs the test.
      const fixtureCalls = calls(f).filter((e) => e.args[0] !== "--version");
      expect(fixtureCalls.length).toBeGreaterThan(0);
      for (const c of fixtureCalls) {
        expect(c.cwd).not.toBe(c.home);
        expect(c.cwd).toBe(parse(f.root).root);
        expect(c.tmp).toEqual([join(c.home, "scratch"), join(c.home, "scratch"), join(c.home, "scratch")]);
      }
    } finally {
      rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 300_000);

  it("fails rc=1 when the measured value exceeds the 30% tolerance", () => {
    const f = makeFixture({ value: 100, by_platform: { linux: { value: 100 } } }, { treeSleep: 150 });
    try {
      const { r, body } = runRatchet(f, ["--platform", "linux", "--json"]);
      expect(r.status, r.stderr).toBe(1);
      expect(body.ok).toBe(false);
      const row = treeRow(body);
      expect(row).toMatchObject({ status: "regressed", base: 100, tolerance: 30, retried: true });
      expect(row.value).toBeGreaterThan(130);
      expect(row.platform).toBe("linux");
      expect(row.base_source).toBe("linux");
    } finally {
      rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 300_000);

  it("retries once after a delay and holds when the retry is fast", () => {
    // warmups 0,0; first measurement slow; retry (2 warmups + 7 samples) fast.
    const sleeps = [0, 0, ...Array(7).fill(300), 0, 0, ...Array(7).fill(0)];
    const f = makeFixture({ value: 200, by_platform: { linux: { value: 200 } } }, { treeSleeps: sleeps });
    try {
      const { r, body } = runRatchet(f);
      expect(r.status, r.stderr).toBe(0);
      const row = treeRow(body);
      expect(row).toMatchObject({ status: "tightened", retried: true, base: 200, tolerance: 60 });
      expect(row.value).toBeLessThan(200);
      expect(treeRuns(f)).toHaveLength(18); // 9 for the first measurement + 9 for the retry
    } finally {
      rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 300_000);

  it("uses and writes only the host platform baseline, leaving other platforms untouched", () => {
    const f = makeFixture(
      { value: 100000, by_platform: { linux: { value: 1 }, darwin: { value: 9999 } } },
      { treeSleep: 0 },
    );
    try {
      const read = runRatchet(f, ["--platform", "linux", "--json"]);
      expect(read.r.status, read.r.stderr).toBe(1);
      expect(treeRow(read.body)).toMatchObject({ status: "regressed", platform: "linux", base_source: "linux", base: 1 });
      const reason = "统筹裁定(12-19): #518 Q4 初始基线";
      const write = runRatchet(f, ["--platform", process.platform, "--write", "--reason", reason, "--metric", "tree_run_ms", "--json"]);
      expect(write.r.status, write.r.stderr).toBe(0);
      const baseline = JSON.parse(readFileSync(join(f.root, "ratchet-baseline.json"), "utf8"));
      expect(baseline._attribution).toBe(reason);
      expect(baseline.metrics.tree_run_ms.by_platform.darwin.value).toBe(9999);
      expect(baseline.metrics.tree_run_ms.by_platform[process.platform].value).toBeGreaterThan(0);
      expect(baseline.metrics.tree_run_ms.method).toBe("fixed-tree-warm2-min7-retry-once");
    } finally {
      rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 300_000);

  it("seeds an unmeasurable axis only when there is no baseline, and fails when there is one", () => {
    const noBaseline = makeFixture(undefined, { version: "fixture-version" });
    try {
      const { r, body } = runRatchet(noBaseline);
      expect(r.status, r.stderr).toBe(0);
      expect(treeRow(body)).toMatchObject({ status: "seeded", value: null, reason: "cli-unavailable", base: null });
    } finally {
      rmSync(noBaseline.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
    const withBaseline = makeFixture({ value: 1000, by_platform: { linux: { value: 1000 } } }, { version: "fixture-version" });
    try {
      const { r, body } = runRatchet(withBaseline);
      expect(r.status, r.stderr).toBe(1);
      expect(body.ok).toBe(false);
      expect(treeRow(body)).toMatchObject({ status: "unavailable", value: null, base: 1000, reason: "cli-unavailable" });
      // The human-readable line names the reason instead of printing a bare null, and marks it failed.
      const text = spawnSync(process.execPath, [join(withBaseline.root, "scripts/ratchet.mjs")], {
        cwd: withBaseline.root, encoding: "utf8", timeout: 300_000,
        env: { ...process.env, YGL_FAKE_LOG: withBaseline.log, YGL_FAKE_PLAN: join(withBaseline.root, "fake-plan.json") },
      });
      expect(text.status, text.stderr).toBe(1);
      const line = text.stdout.split("\n").find((l) => l.includes("tree run")) ?? "";
      expect(line).toMatch(/^\s*✗ /);
      expect(line).toContain("unmeasurable (cli-unavailable)");
      expect(line).not.toMatch(/\bnull\b/);
    } finally {
      rmSync(withBaseline.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 300_000);

  it("rejects a ruling date that is not a real calendar day before touching the baseline", () => {
    const f = makeFixture({ value: 1, by_platform: { linux: { value: 1 } } }, { treeSleep: 0 });
    try {
      const before = readFileSync(join(f.root, "ratchet-baseline.json"), "utf8");
      for (const reason of ["统筹裁定(99-99): x", "统筹裁定(13-01): x", "统筹裁定(12-32): x", "统筹裁定(0-1): x", "统筹裁定(12-0): x"]) {
        const r = spawnSync(process.execPath, [join(f.root, "scripts/ratchet.mjs"), "--write", "--reason", reason, "--metric", "tree_run_ms", "--json"], {
          cwd: f.root, encoding: "utf8", timeout: 300_000,
          env: { ...process.env, YGL_FAKE_LOG: f.log, YGL_FAKE_PLAN: join(f.root, "fake-plan.json") },
        });
        expect(r.status, reason + "\n" + r.stderr).toBe(2);
        expect(r.stderr).toMatch(/--reason.*<ruling id>: <attribution>/);
      }
      expect(readFileSync(join(f.root, "ratchet-baseline.json"), "utf8")).toBe(before);
      expect(calls(f)).toHaveLength(0); // refused before any measurement ran
    } finally {
      rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 300_000);
});
