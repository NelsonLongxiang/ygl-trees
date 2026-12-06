/**
 * GitHub issue #6 ②: `job tick` / `job run` used to hold the process-level
 * write lock while execSync-ing each due job (up to 600s), queueing every other
 * CLI invocation behind them. They now boot lock-free like `webui serve`; the
 * fs tick.lock keeps concurrent ticks apart and SQLite WAL serializes writes.
 *
 * Regression shape: start a slow job run, then run a normal CLI command while
 * it is still executing; the command must answer promptly instead of waiting on
 * the runner's lock.
 *
 * #307 (Windows wall-clock bounds): the former `elapsed < 8000` bound measured
 * the machine, not the product — a host that merely boots the CLI slowly failed
 * it. It is replaced by two checks that are red against a lock-holding runner
 * and indifferent to host speed:
 *   1. the runner is not the live holder of the process-level write lock while
 *      a job executes — the invariant of the fix;
 *   2. an ordinary command exits 0 while the job is still running. Against a
 *      lock-holding runner it waits out YGL_LOCK_RETRY_MS (8s by default) and
 *      exits 1, so the 8000ms fallback still fails here.
 * Two preconditions had to be restored first; without them this file could not
 * go red at all (verified by reverting the fix in the bundle: still green):
 *   - vitest.config.ts sets YGL_TEST=1 suite-wide and boot takes the lock only
 *     when `YGL_TEST !== "1" && YGL_SERVE !== "1"` (apps/cli/src/profile-boot.ts),
 *     so inherited children all booted lock-free. These children lock like real
 *     CLI invocations.
 *   - `job add` stores its command verbatim and the runner execSync()s it, so an
 *     unquoted `node -e setTimeout(()=>{}, …)` was a shell syntax error (POSIX)
 *     or a `>` redirect (cmd.exe): the "slow" job died at once.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { resolve } from "node:path";

const REPO = resolve(__dirname, "../../../..");
const BIN = resolve(REPO, "dist/bundle/bin.cjs");
// Long enough to outlive the default lock retry window (YGL_LOCK_RETRY_MS,
// 8000 ms) with 22 s of boot slack for the waiting command: under a lock
// regression the command must exhaust that window and fail (rc=1), not merely
// wait for the job to end and succeed.
const JOB_MS = 30_000;
const JOB_STARTED = "SLOW_JOB_STARTED_MARKER";
const JOB_STOP = "SLOW_JOB_STOP_MARKER";
let SANDBOX = "", HOME = "";

function cliEnv() {
  return {
    ...process.env, YGL_HOME: HOME, YGL_EVAL_OFFLINE: "1", YGL_NO_UPDATE_CHECK: "1",
    YGL_DB_URL: "", YGL_PG_URL: "", YGL_TEST: "0", YGL_SERVE: "",
  };
}
function run(args: string[]) {
  const r = spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", timeout: 60_000, env: cliEnv() });
  return { rc: r.status ?? -1, stdout: r.stdout || "", stderr: r.stderr || "" };
}
/** pid inside the process-level lock dir, or null when there is no readable holder. */
function lockHolderPid(): string | null {
  try { return readFileSync(resolve(HOME, "ygl-trees.db.ygllock", "pid"), "utf8").trim(); } catch { return null; }
}

/** Registers the slow job and starts a runner; resolves once the job is running. */
async function startSlowJob() {
  const marker = resolve(SANDBOX, "job-started");
  const stopMarker = resolve(SANDBOX, "job-stop");
  const scriptFile = resolve(SANDBOX, "slow-job.cjs");
  // #336: keep the full JOB_MS (30 s) window while the test runs, but let stop()
  // signal the grandchild to exit cleanly. Previously `child.kill()` killed only
  // the runner while the execSync grandchild stayed alive for 30 s holding stderr
  // open, making `await once(child, "close")` stall ~61 s across the two tests.
  writeFileSync(
    scriptFile,
    [
      "const fs = require('node:fs');",
      `const started = process.env[${JSON.stringify(JOB_STARTED)}];`,
      `const stop = process.env[${JSON.stringify(JOB_STOP)}];`,
      `const deadline = Date.now() + ${JOB_MS};`,
      "fs.writeFileSync(started, '');",
      "const timer = setInterval(() => {",
      "  if ((stop && fs.existsSync(stop)) || Date.now() >= deadline) {",
      "    clearInterval(timer);",
      "    process.exit(0);",
      "  }",
      "}, 25);",
      "",
    ].join("\n"),
    "utf8",
  );
  // Quote both paths: `job add` stores its command verbatim and the runner
  // execSync()s it through the platform shell.
  const added = run(["job", "add", "slow", "--manual", "--", '"' + process.execPath + '"', '"' + scriptFile + '"']);
  expect(added.rc, added.stderr).toBe(0);
  const list = JSON.parse(run(["job", "list", "--json"]).stdout) as Array<{ id: string; title: string }>;
  const slow = list.find((j) => j.title === "slow");
  expect(slow).toBeTruthy();
  const child = spawn(process.execPath, [BIN, "job", "run", slow!.id], {
    env: { ...cliEnv(), [JOB_STARTED]: marker, [JOB_STOP]: stopMarker },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr!.on("data", (d: Buffer) => { stderr += d; });
  const closed = once(child, "close");
  const stop = async () => {
    try { writeFileSync(stopMarker, ""); } catch { /* sandbox may already be gone */ }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        closed,
        new Promise<void>((resolveWait) => {
          timer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              try { child.kill(); } catch { /* ignore */ }
            }
            resolveWait();
          }, 5_000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    await closed;
  };
  // Wait for a state, not for a duration: the job writes the marker once it is
  // running, i.e. the runner is inside execSync. A fixed grace period can
  // expire before the runner has booted on a loaded host; a runner that never
  // gets there is stopped by this test's own timeout.
  for (; !existsSync(marker); ) {
    if (child.exitCode !== null) {
      await stop();
      throw new Error("job run exited rc=" + child.exitCode + " before the job started: " + stderr);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  return { child, stop };
}

beforeEach(() => {
  mkdirSync(resolve(REPO, "tmp"), { recursive: true });
  SANDBOX = mkdtempSync(resolve(REPO, "tmp/ygl-joblock-"));
  HOME = resolve(SANDBOX, "home");
  mkdirSync(HOME);
  const init = run(["db", "init"]);
  expect(init.rc, init.stderr).toBe(0);
});
afterEach(() => rmSync(SANDBOX, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

describe("job run/tick 不再长持写锁（GitHub issue #6 ②）", () => {
  it("the runner is not the live holder of the write lock while a job executes", async () => {
    const { child, stop } = await startSlowJob();
    try {
      // The runner boots lock-free; its own writes only pass through the short
      // admission gate (`<db>.ygllock.recovery`), never this dir. A residual
      // dir left by a dead process is not a holder, hence the pid comparison.
      expect(lockHolderPid(), "runner holds the process-level write lock during a job").not.toBe(String(child.pid));
    } finally { await stop(); }
  }, 60_000);

  it("a slow job run does not block ordinary CLI commands", async () => {
    const { stop } = await startSlowJob();
    try {
      // rc=0 is the discriminator. Before the fix the command waited out
      // YGL_LOCK_RETRY_MS (8 s) and exited 1 ("database is locked by another
      // process"), so the 8000 ms fallback still fails here — without a
      // wall-clock bound that a slow host could trip.
      const stats = run(["db", "stats"]);
      expect(stats.rc, stats.stderr).toBe(0);
    } finally { await stop(); }
  }, 60_000);
});
