import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DB, acquireLockAdmission } from "../../../core/database/src/db";

const repo = resolve(__dirname, "../../../.."), bin = join(repo, "dist/bundle/bin.cjs");
let home: string, file: string, gate: string, deadPid: string;
beforeEach(() => {
  mkdirSync(join(repo, "tmp"), { recursive: true });
  home = mkdtempSync(join(repo, "tmp/admission-recovery-"));
  file = join(home, "ygl-trees.db"); gate = file + ".ygllock.recovery";
  const db = new DB(file, { managed: true }); db.closeStrict();
  const child = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8", timeout: 10000 });
  expect(child.error).toBeUndefined(); expect(child.signal).toBeNull(); expect(child.status).toBe(0); deadPid = child.stdout;
});
afterEach(() => { if (home) rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
function seed(pid?: string) {
  mkdirSync(gate); writeFileSync(join(gate, "owner"), "abandoned-token");
  writeFileSync(join(gate, "task"), "project sync test");
  if (pid !== undefined) writeFileSync(join(gate, "pid"), pid);
}
function cli(args: string[]) {
  const result = spawnSync(process.execPath, [bin, ...args, "--home", home, "--json"], {
    cwd: repo, encoding: "utf8", timeout: 20000,
    env: { ...process.env, YGL_TEST: "0", YGL_SERVE: "", YGL_LOCK_RETRY_MS: "0", YGL_HOME: home, YGL_DB_URL: "", YGL_PG_URL: "", YGL_NO_UPDATE_CHECK: "1", YGL_EVAL_OFFLINE: "1" },
  });
  expect(result.error).toBeUndefined(); expect(result.signal).toBeNull();
  return { rc: result.status, value: JSON.parse(result.stdout), text: result.stderr };
}
// Async event-loop stdin barrier so deadlines interrupt blocked reads on both Windows and POSIX.
// Barrier failures write structured diagnostics to stderr and exit 97 without escaping into product catches.
const asyncStdinReaderScript = [
  "const timeoutMs = Math.max(1, Number(process.argv[1] || 15000));",
  "const mode = String(process.argv[2] || \"native\");",
  "let settled = false, retries = 0;",
  "function fail(code, message) {",
  "  if (settled) return; settled = true; clearTimeout(timer);",
  "  process.stderr.write(\"barrier-error:\" + JSON.stringify({ code, message }) + \"\\n\");",
  "  process.exit(97);",
  "}",
  "const timer = setTimeout(() => fail(\"ETIMEDOUT\", \"barrier deadline exceeded\"), timeoutMs);",
  "function attach() {",
  "  if (settled) return;",
  "  if (mode === \"eagain\" && retries++ < 2) {",
  "    process.stderr.write(\"barrier-retry:EAGAIN\\n\");",
  "    setTimeout(attach, 10);",
  "    return;",
  "  }",
  "  if (mode === \"eof\") { fail(\"EOF\", \"barrier closed or invalid release\"); return; }",
  "  if (mode === \"read-error\") { fail(\"EIO\", \"injected barrier read failure\"); return; }",
  "  process.stdin.on(\"error\", error => {",
  "    if (error && error.code === \"EAGAIN\") { process.stderr.write(\"barrier-retry:EAGAIN\\n\"); setTimeout(() => { if (!settled) process.stdin.resume(); }, 10); return; }",
  "    fail((error && error.code) || \"EIO\", (error && error.message) || \"barrier read failed\");",
  "  });",
  "  process.stdin.on(\"data\", chunk => {",
  "    if (!chunk || chunk.length === 0 || settled) return;",
  "    settled = true; clearTimeout(timer);",
  "    if (chunk[0] === 120) { process.exit(0); return; }",
  "    process.stderr.write(\"barrier-error:\" + JSON.stringify({ code: \"EOF\", message: \"barrier closed or invalid release\" }) + \"\\n\");",
  "    process.exit(97);",
  "  });",
  "  process.stdin.on(\"end\", () => fail(\"EOF\", \"barrier closed or invalid release\"));",
  "  process.stdin.resume();",
  "}",
  "attach();",
].join("\n");

const stdinBarrier = [
  "const __barrierChildProcess = require(\"node:child_process\");",
  "const __barrierReaderScript = " + JSON.stringify(asyncStdinReaderScript) + ";",
  "function waitForStdin(timeoutMs = 15000, mode = \"native\") {",
  "  try {",
  "    const res = __barrierChildProcess.spawnSync(process.execPath, [\"-e\", __barrierReaderScript, String(timeoutMs), String(mode)], {",
  "      stdio: [\"inherit\", \"pipe\", \"pipe\"], encoding: \"utf8\", timeout: Math.max(1000, Number(timeoutMs) + 5000),",
  "    });",
  "    const rawErr = typeof res.stderr === \"string\" ? res.stderr : \"\";",
  "    for (const line of rawErr.split(/\\r?\\n/)) {",
  "      if (line.startsWith(\"barrier-retry:\")) fs.writeSync(2, line + \"\\n\");",
  "    }",
  "    if (res.status === 0 && !res.error && !res.signal) return;",
  "    const errLine = rawErr.split(/\\r?\\n/).find(line => line.startsWith(\"barrier-error:\"));",
  "    if (errLine) {",
  "      const parsed = JSON.parse(errLine.slice(\"barrier-error:\".length));",
  "      throw Object.assign(Error(parsed.message || \"barrier failed\"), { code: parsed.code || \"EIO\" });",
  "    }",
  "    if (res.error && res.error.code === \"ETIMEDOUT\") throw Object.assign(Error(\"barrier deadline exceeded\"), { code: \"ETIMEDOUT\" });",
  "    throw Object.assign(Error((res.error && res.error.message) || (\"barrier exited \" + res.status + \"/\" + res.signal)), { code: (res.error && res.error.code) || \"EIO\" });",
  "  } catch (error) {",
  "    fs.writeSync(2, \"barrier-fatal:\" + JSON.stringify({ code: error.code || \"EIO\", message: error.message }) + \"\\n\");",
  "    process.exit(97);",
  "  }",
  "}",
].join("\n");

type BarrierExit = { code: number | null; signal: NodeJS.Signals | null };
function startBarrierChild(
  argv: string[],
  options: {
    readyPattern: RegExp;
    readyTimeoutMs?: number;
    closeTimeoutMs?: number;
    env?: NodeJS.ProcessEnv;
  },
) {
  const readyTimeoutMs = options.readyTimeoutMs ?? 15000;
  const closeTimeoutMs = options.closeTimeoutMs ?? 15000;
  const child = spawn(process.execPath, argv, { cwd: repo, stdio: ["pipe", "pipe", "pipe"], env: options.env });
  let stdout = "", stderr = "", closedAt: BarrierExit | undefined;
  let readyMs = 0, closeMs = 0;
  child.stdout.on("data", data => { stdout += String(data); });
  child.stderr.on("data", data => { stderr += String(data); });
  const closed = new Promise<BarrierExit>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => { closedAt = { code, signal }; resolve(closedAt); });
  });
  const waitReady = (): Promise<void> => {
    if (options.readyPattern.test(stdout)) return Promise.resolve();
    const start = Date.now();
    return new Promise<void>((resolve, reject) => {
      let done = false;
      const finish = (err?: Error) => {
        if (done) return;
        done = true; clearTimeout(timer);
        child.stdout.off("data", onData); child.off("error", onError); child.off("close", onClose);
        readyMs = Date.now() - start;
        if (err) reject(err); else resolve();
      };
      const onData = () => { if (options.readyPattern.test(stdout)) finish(); };
      const onError = (err: Error) => finish(new Error(`barrier stage "ready" spawn error after ${Date.now() - start}ms: ${err.message}; stdout=${stdout}; stderr=${stderr}`));
      const onClose = (code: number | null, signal: NodeJS.Signals | null) => finish(
        new Error(`barrier stage "ready" exited early (code=${code}, signal=${signal}) after ${Date.now() - start}ms; stdout=${stdout}; stderr=${stderr}`),
      );
      const timer = setTimeout(
        () => finish(new Error(`barrier stage "ready" timed out after ${Date.now() - start}ms (limit ${readyTimeoutMs}ms); stdout=${stdout}; stderr=${stderr}`)),
        readyTimeoutMs,
      );
      child.stdout.on("data", onData);
      child.once("error", onError);
      child.once("close", onClose);
    });
  };
  const releaseAndClose = async (payload = "x"): Promise<BarrierExit & { stdout: string; stderr: string; readyMs: number; closeMs: number }> => {
    const start = Date.now();
    try { child.stdin.end(payload); } catch { /* stdin may already be closed */ }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        closed,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`barrier stage "release-close" timed out after ${Date.now() - start}ms (limit ${closeTimeoutMs}ms); stdout=${stdout}; stderr=${stderr}`)),
            closeTimeoutMs,
          );
        }),
      ]);
      closeMs = Date.now() - start;
      return { ...result, stdout, stderr, readyMs, closeMs };
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  const cleanup = async (): Promise<void> => {
    try { child.stdin.end(); } catch { /* ignore */ }
    if (closedAt !== undefined) return;
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill(); } catch { /* ignore */ }
    }
    let escalate: ReturnType<typeof setTimeout> | undefined;
    let giveUp: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        closed.catch(() => undefined),
        new Promise<void>(resolve => {
          escalate = setTimeout(() => {
            if (closedAt === undefined && child.exitCode === null && child.signalCode === null) {
              try { child.kill("SIGKILL"); } catch { /* ignore */ }
            }
          }, 2000);
          giveUp = setTimeout(resolve, 5000);
        }),
      ]);
    } finally {
      if (escalate) clearTimeout(escalate);
      if (giveUp) clearTimeout(giveUp);
    }
  };
  return {
    child,
    get stdout() { return stdout; },
    get stderr() { return stderr; },
    get readyMs() { return readyMs; },
    get closeMs() { return closeMs; },
    waitReady,
    releaseAndClose,
    closed,
    cleanup,
  };
}

describe("admission gate crash recovery", () => {
  it("human doctor fix cannot delete a live application lock installed by an ordinary writer", async () => {
    const lock = file + ".ygllock", doctorFile = join(repo, "dist/packages/ops/tools/src/doctor.js");
    const seedLock = () => { mkdirSync(lock); writeFileSync(join(lock, "owner"), "dead-lock"); writeFileSync(join(lock, "pid"), deadPid); };
    // Resolve the actual outer read instead of counting unrelated diagnostic reads.
    const script = [
      stdinBarrier,
      "const fs = require(\"node:fs\"), assert = require(\"node:assert/strict\");",
      "const [file, home, deadPid, doctorFile, coreFile, mode] = process.argv.slice(1);",
      "const core = require(coreFile), doctor = require(doctorFile);",
      "const read = fs.readFileSync, normalize = value => String(value).split(String.fromCharCode(92)).join(\"/\");",
      "const lines = read(doctorFile, \"utf8\").split(/\\r?\\n/);",
      "const sites = lines.flatMap((line, index) => /^\\s*holder = fs\\.readFileSync\\(pidFile, \"utf8\"\\)\\.trim\\(\\);$/.test(line) ? [index] : []);",
      "assert.equal(sites.length, 1, \"outer holder read must be unique\");",
      "const site = sites[0], frame = normalize(doctorFile) + \":\" + (site + 1) + \":\";",
      "assert.match(lines.slice(site + 1, site + 8).join(\"\\n\"), /const admission = gate\\(dbPath, \"doctor --fix\"\\)/, \"outer holder read must precede admission\");",
      "const db = new core.DB(file, { lock: false, managed: true });",
      "let paused = false;",
      "const acquire = core.acquireLockAdmission;",
      "core.acquireLockAdmission = function(target, task) {",
      "  if (target === file && task === \"doctor --fix\") {",
      "    assert.equal(paused, true, \"admission reached without outer-holder barrier\");",
      "    fs.writeSync(1, \"admission-after-barrier\\n\");",
      "  }",
      "  return acquire.apply(this, arguments);",
      "};",
      "fs.readFileSync = function(name, ...args) {",
      "  const value = read.call(this, name, ...args);",
      "  if (!paused && normalize(name) === normalize(file) + \".ygllock/pid\" && String(value).trim() === deadPid && normalize(new Error().stack).includes(frame)) {",
      "    paused = true;",
      "    fs.writeSync(1, \"outer-holder:\" + JSON.stringify({ pid: String(value).trim(), line: site + 1 }) + \"\\n\");",
      "    waitForStdin(15000, mode);",
      "    fs.writeSync(1, \"outer-resumed:\" + JSON.stringify({ holder: String(value).trim(), valid: /^[1-9][0-9]*$/.test(String(value).trim()), alive: core.pidAlive(String(value).trim()) }) + \"\\n\");",
      "  }",
      "  return value;",
      "};",
      "try {",
      "  const rc = doctor.run({ db, home, ctx: { json: false, color: false, quiet: false }, args: { flags: { fix: true }, _: [] }, store: {} }, \"\", [], { flags: { fix: true }, _: [] });",
      "  assert.equal(typeof rc, \"number\", \"unexpected async doctor\");",
      "} finally { db.closeStrict(); }",
    ].join("\n");
    const argv = (mode: string) => ["-e", script, file, home, deadPid, doctorFile, join(repo, "dist/packages/core/database/src/db.js"), mode];
    for (const mode of ["native", "eagain"]) {
      seedLock();
      const barrier = startBarrierChild(argv(mode), {
        readyPattern: /outer-holder:[^\n]+\n/,
        env: { ...process.env, YGL_LOCK_RETRY_MS: "0", YGL_NO_UPDATE_CHECK: "1" },
      });
      let writer: DB | undefined;
      try {
        await barrier.waitReady();
        const marker = JSON.parse(barrier.stdout.match(/outer-holder:([^\n]+)\n/)![1]);
        expect(marker.pid).toBe(deadPid); expect(marker.line).toBeGreaterThan(0);
        writer = new DB(file, { lock: true, managed: true });
        const owner = readFileSync(join(lock, "owner"), "utf8");
        const result = await barrier.releaseAndClose("x");
        expect(result.signal, result.stderr).toBeNull(); expect(result.code, result.stdout + result.stderr).toBe(0);
        if (mode === "eagain") expect(result.stderr.match(/barrier-retry:EAGAIN/g)).toHaveLength(2);
        expect(JSON.parse(result.stdout.match(/outer-resumed:([^\n]+)\n/)![1])).toEqual({ holder: deadPid, valid: true, alive: false });
        expect(result.stdout).toContain("admission-after-barrier\n");
        expect(readFileSync(join(lock, "owner"), "utf8")).toBe(owner);
        expect(readFileSync(join(lock, "pid"), "utf8")).toBe(String(process.pid));
      } finally {
        try { await barrier.cleanup(); } finally { writer?.closeStrict(); }
      }
    }
    for (const [mode, code] of [["eof", "EOF"], ["read-error", "EIO"]]) {
      seedLock();
      try {
        const child = spawnSync(process.execPath, argv(mode), { cwd: repo, encoding: "utf8", timeout: 15000, input: "x" });
        expect(child.error).toBeUndefined(); expect(child.signal).toBeNull(); expect(child.status, child.stdout + child.stderr).toBe(97);
        expect(child.stderr).toContain('barrier-fatal:{"code":"' + code + '"');
        expect(child.stdout).toContain("outer-holder:"); expect(child.stdout).not.toContain("admission-after-barrier");
        expect(readFileSync(join(lock, "owner"), "utf8")).toBe("dead-lock");
      } finally { rmSync(lock, { recursive: true, force: true }); }
    }
  });

  it("a late concurrent reclaimer cannot move a newer live gate", async () => {
    seed(deadPid);
    const script = [
      'const fs=require("node:fs"),{clearDeadAdmission}=require('+JSON.stringify(join(repo,"dist/packages/core/database/src/db.js"))+');',
      'const file=process.argv[1],gate=file+".ygllock.recovery",rename=fs.renameSync;',
      stdinBarrier,
      "fs.renameSync=function(from,to){if(from===gate){fs.writeSync(1,\"paused\\n\");waitForStdin(15000,\"native\");}return rename.apply(this,arguments);};",
      'try{const cleared=clearDeadAdmission(file);process.stdout.write(JSON.stringify({cleared})+"\\n");}catch(error){process.stderr.write(String(error));process.exitCode=1;}',
    ].join("\n");
    const barrier = startBarrierChild(["-e", script, file], { readyPattern: /paused\n/ });
    let current: ReturnType<typeof acquireLockAdmission> | undefined;
    try {
      await barrier.waitReady();
      current = acquireLockAdmission(file);
      expect(readFileSync(join(gate, "owner"), "utf8")).toBe(current.token);
      const result = await barrier.releaseAndClose("x");
      expect(result.signal, result.stderr).toBeNull(); expect(result.code, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout.slice(result.stdout.indexOf("\n") + 1).trim()).cleared).toBe(false);
      expect(readFileSync(join(gate, "owner"), "utf8")).toBe(current.token);
      expect(readFileSync(join(gate, "pid"), "utf8")).toBe(String(process.pid));
    } finally {
      try { await barrier.cleanup(); } finally { current?.release(); }
    }
  });

  it("records pid and task so a crashed holder can be distinguished from an unknown one", () => {
    const lock = acquireLockAdmission(file);
    try { expect(readFileSync(join(gate, "pid"), "utf8")).toBe(String(process.pid)); expect(readFileSync(join(gate, "task"), "utf8")).not.toBe(""); }
    finally { lock.release(); }
  });
  it("recovers an admission gate left by a real process exit", () => {
    const script = 'const {acquireLockAdmission}=require('+JSON.stringify(join(repo,"dist/packages/core/database/src/db.js"))+');acquireLockAdmission(process.argv[1],"resume-exit-test");process.exit(37);';
    const child = spawnSync(process.execPath,["-e",script,file],{cwd:repo,encoding:"utf8",timeout:15000});
    expect(child.error).toBeUndefined();expect(child.signal).toBeNull();expect(child.status,child.stderr).toBe(37);
    expect(readFileSync(join(gate,"task"),"utf8")).toBe("resume-exit-test");
    expect(cli(["project","list"]).rc).toBe(0);expect(existsSync(gate)).toBe(false);
  });
  it("lets ordinary CLI open reclaim a gate whose holder has exited", () => {
    seed(deadPid); const result = cli(["project", "list"]);
    expect(result.rc, result.text).toBe(0); expect(Array.isArray(result.value)).toBe(true); expect(existsSync(gate)).toBe(false);
  });
  it.each(["live", "unknown"])("ordinary open refuses a %s gate without altering it", mode => {
    seed(mode === "live" ? String(process.pid) : undefined);
    const result = cli(["project", "list"]); expect(result.rc).toBe(1); expect(result.value.error).toMatch(/admission|recovery|locked/);
    expect(readFileSync(join(gate, "owner"), "utf8")).toBe("abandoned-token"); expect(existsSync(gate)).toBe(true);
  });
  it("db unlock names and clears the dead admission gate instead of reporting no lock", () => {
    seed(deadPid); const result = cli(["db", "unlock"]);
    expect(result.rc, result.text).toBe(0); expect(result.value.cleared).toBe(true); expect(result.value.lock).toBe(gate); expect(existsSync(gate)).toBe(false);
  });
  it.each(["live", "unknown"])("db unlock refuses a %s admission owner even with force", mode => {
    seed(mode === "live" ? String(process.pid) : undefined); const result = cli(["db", "unlock", "--force"]);
    expect(result.rc).toBe(1); expect(existsSync(gate)).toBe(true); expect(readFileSync(join(gate, "owner"), "utf8")).toBe("abandoned-token");
  });
  it("doctor reports a dead admission gate and doctor fix clears it", () => {
    seed(deadPid); const first = cli(["doctor"]);
    expect(first.rc, first.text).toBe(0); expect(first.value.find((row: any) => row.name === "admission_gate")).toMatchObject({ status: "warn" });
    expect(existsSync(gate)).toBe(true);
    const fixed = cli(["doctor", "--fix"]); expect(fixed.rc, fixed.text).toBe(0); expect(existsSync(gate)).toBe(false);
  });
  it.each(["live", "unknown"])("doctor fix cannot clear a %s gate", mode => {
    seed(mode === "live" ? String(process.pid) : undefined); const result = cli(["doctor", "--fix"]);
    expect(result.rc).toBe(1); expect(Array.isArray(result.value)).toBe(true); expect(result.value.find((row: any) => row.name === "admission_gate")).toMatchObject({ status: "fail" }); expect(existsSync(gate)).toBe(true);
  });

  describe("barrier handshake diagnostics (#336)", () => {
    const simpleBarrierChild = (childTimeoutMs: number, hangAfterResumeMs = 0) => [
      "const fs = require(\"node:fs\");",
      stdinBarrier,
      "fs.writeSync(1, \"paused\\n\");",
      `waitForStdin(${childTimeoutMs}, "native");`,
      hangAfterResumeMs > 0
        ? `fs.writeSync(1, "resumed\\n"); setTimeout(() => process.exit(0), ${hangAfterResumeMs});`
        : "fs.writeSync(1, \"resumed\\n\");",
    ].join("\n");

    it("normal release resumes the child and records stage timings", async () => {
      const barrier = startBarrierChild(["-e", simpleBarrierChild(5000)], { readyPattern: /paused\n/, readyTimeoutMs: 5000, closeTimeoutMs: 5000 });
      try {
        await barrier.waitReady();
        const result = await barrier.releaseAndClose("x");
        expect(result.signal, result.stderr).toBeNull();
        expect(result.code, result.stderr).toBe(0);
        expect(result.stdout).toContain("resumed\n");
        expect(result.readyMs).toBeGreaterThanOrEqual(0);
        expect(result.closeMs).toBeGreaterThanOrEqual(0);
      } finally {
        await barrier.cleanup();
      }
    });

    it("deadline interrupts blocked stdin before a late or missing release", async () => {
      const barrier = startBarrierChild(["-e", simpleBarrierChild(250)], { readyPattern: /paused\n/, readyTimeoutMs: 5000, closeTimeoutMs: 5000 });
      let lateRelease: ReturnType<typeof setTimeout> | undefined;
      try {
        await barrier.waitReady();
        const t0 = Date.now();
        lateRelease = setTimeout(() => { try { barrier.child.stdin.end("x"); } catch { /* ignore */ } }, 1200);
        const exit = await barrier.closed;
        const elapsed = Date.now() - t0;
        expect(exit.signal).toBeNull();
        expect(exit.code).toBe(97);
        expect(elapsed).toBeLessThan(1100);
        expect(barrier.stderr).toContain('barrier-fatal:{"code":"ETIMEDOUT"');
        expect(barrier.stdout).not.toContain("resumed\n");
      } finally {
        if (lateRelease) clearTimeout(lateRelease);
        await barrier.cleanup();
      }
    });

    it("parent release-close timeout names the stage, kills only its child, and releases its held gate", async () => {
      const barrier = startBarrierChild(["-e", simpleBarrierChild(5000, 10000)], { readyPattern: /paused\n/, readyTimeoutMs: 5000, closeTimeoutMs: 250 });
      let current: ReturnType<typeof acquireLockAdmission> | undefined;
      try {
        await barrier.waitReady();
        current = acquireLockAdmission(file);
        expect(existsSync(gate)).toBe(true);
        await expect(barrier.releaseAndClose("x")).rejects.toThrow(/barrier stage "release-close" timed out/);
      } finally {
        try { await barrier.cleanup(); } finally { current?.release(); }
      }
      expect(existsSync(gate)).toBe(false);
    });

    it("early child exit fails immediately in the ready stage with exit metadata", async () => {
      const barrier = startBarrierChild(["-e", "process.stderr.write('boom\\n'); process.exit(42);"], { readyPattern: /paused\n/, readyTimeoutMs: 15000 });
      const t0 = Date.now();
      try {
        await expect(barrier.waitReady()).rejects.toThrow(/barrier stage "ready" exited early \(code=42, signal=null\)/);
        expect(Date.now() - t0).toBeLessThan(5000);
      } finally {
        await barrier.cleanup();
      }
    });
  });
});
