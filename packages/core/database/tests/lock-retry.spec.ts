import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";

// 0.94 lock-family hardening (task 68d051ae71): the app-level .ygllock is
// checked BEFORE the SQLite handle exists, so busy_timeout could not cover
// open-stage contention. The constructor now bounded-waits (default 8s,
// YGL_LOCK_RETRY_MS) instead of failing instantly.

const REPO = resolve(__dirname, "../../../..");
const DB_DIST = join(REPO, "dist/packages/core/database/src/db.js");
const HOME = mkdtempSync(join(tmpdir(), "lock-retry-"));

// Holder child: constructs DB (takes the lock), holds `ms`, closes (releases).
function holderScript(file: string, ms: number): string {
  return `
    const { DB } = require(${JSON.stringify(DB_DIST)});
    const db = new DB(${JSON.stringify(file)}, { lock: true });
    setTimeout(() => { db.close(); process.exit(0); }, ${ms});
  `;
}

async function waitForLockDir(lockDir: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!existsSync(lockDir) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  if (!existsSync(lockDir)) throw new Error("holder child never took the lock");
}

// #307: a fixed wall-clock upper bound measures the machine, not the product. The
// bounded wait in db.ts is a loop that calls Atomics.wait(…, 250) while
// Date.now() < deadline (deadline = now + YGL_LOCK_RETRY_MS, default 8000), and the
// #303 admission gate waits in Atomics.wait(…, 25) slices. So the quantity the
// PRODUCT requests is the sum of the timeouts it passes. Observe that (still
// performing the real wait) and assert on it: scheduling slowness cannot change
// it, while a fallback to the 8000 ms default window is still caught.
function observeRequestedWait() {
  const real = Atomics.wait as unknown as (...args: unknown[]) => unknown;
  const requested: number[] = [];
  const spy = vi.spyOn(Atomics, "wait").mockImplementation(((typedArray: any, index: number, value: number, timeout?: number) => {
    if (timeout !== undefined) requested.push(timeout);
    return real.call(Atomics, typedArray, index, value, timeout);
  }) as any);
  return { requested, total: () => requested.reduce((a, b) => a + b, 0), restore: () => spy.mockRestore() };
}

describe("db open lock retry (0.94, 68d051ae71)", () => {
  const file = join(HOME, "ygl-trees.db");
  const lockDir = `${file}.ygllock`;

  beforeAll(() => {
    const { DB } = require(DB_DIST) as typeof import("../../src/db");
    const db = new DB(file, { lock: true });
    db.close();
  });

  afterAll(() => {
    try { rmSync(HOME, { recursive: true, force: true }); } catch { /* EPERM on Windows */ }
  });

  it("transient holder (1.2s): open waits and proceeds", async () => {
    const child = spawn(process.execPath, ["-e", holderScript(file, 1200)], { stdio: "ignore" });
    await waitForLockDir(lockDir);
    const { DB } = require(DB_DIST) as typeof import("../../src/db");
    const t0 = Date.now();
    let db: any = null;
    try {
      expect(() => { db = new DB(file, { lock: true }); }).not.toThrow();
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeGreaterThanOrEqual(800); // actually waited for the holder
      expect(db.get<{ user_version: number }>("PRAGMA user_version").user_version).toBeGreaterThan(0);
    } finally {
      if (db) db.close();
      child.kill();
      if (child.exitCode === null) await new Promise((r) => child.once("exit", r));
    }
  }, 20_000);

  it("stubborn holder + short window (YGL_LOCK_RETRY_MS=400): informative throw", async () => {
    const child = spawn(process.execPath, ["-e", holderScript(file, 8000)], { stdio: "ignore" });
    await waitForLockDir(lockDir);
    const { DB } = require(DB_DIST) as typeof import("../../src/db");
    const prev = process.env.YGL_LOCK_RETRY_MS;
    process.env.YGL_LOCK_RETRY_MS = "400";
    const wait = observeRequestedWait();
    try {
      expect(() => new DB(file, { lock: true })).toThrow(/database is locked by another process.*waited 400ms/s);
      // The wait loop (db.ts, `while (Date.now() < deadline) Atomics.wait(…, 250)`,
      // deadline = now + retryMs) starts a 250 ms slice only while the window is open.
      // A 400 ms window therefore consists of one or two 250 ms slices — and a slow
      // machine can turn the first slice's 250 ms into more than 400 ms of wall time,
      // so a requested total above 400 ms is NOT guaranteed under 2-worker load (the
      // old `wait.total() > 400` flaked with `expected 250 to be greater than 400`).
      // Assert the shape the product actually requests, still catching a fallback to
      // the 8000 ms default (that window would request ~32 slices, not one or two):
      const slices = wait.requested.filter((ms) => ms === 250);
      expect(slices.length).toBeGreaterThanOrEqual(1);
      expect(slices.length).toBeLessThanOrEqual(2); // 400 / 250 rounded up
      expect(Math.max(...wait.requested)).toBeLessThanOrEqual(250);
    } finally {
      wait.restore();
      if (prev === undefined) delete process.env.YGL_LOCK_RETRY_MS; else process.env.YGL_LOCK_RETRY_MS = prev;
      child.kill();
      if (child.exitCode === null) await new Promise((r) => child.once("exit", r));
      try { rmSync(lockDir, { recursive: true, force: true }); } catch { /* */ }
    }
  }, 20_000);

  it("dead holder (stale pid): stolen immediately, no wait", () => {
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(lockDir, "pid"), "999999999"); // no such process
    const { DB } = require(DB_DIST) as typeof import("../../src/db");
    const wait = observeRequestedWait();
    let db: any = null;
    try {
      expect(() => { db = new DB(file, { lock: true }); }).not.toThrow();
      // #307: a stale pid is stolen without waiting, so the product requests no sleep at all.
      expect(wait.requested).toEqual([]);
    } finally { wait.restore(); }
    db.close();
  }, 15_000);

  it("YGL_LOCK_RETRY_MS=0 disables the wait (back-compat escape hatch)", () => {
    mkdirSync(lockDir, { recursive: true });
    // a live foreign pid: this worker's parent is alive for the test duration
    writeFileSync(join(lockDir, "pid"), String(process.ppid));
    const { DB } = require(DB_DIST) as typeof import("../../src/db");
    const prev = process.env.YGL_LOCK_RETRY_MS;
    process.env.YGL_LOCK_RETRY_MS = "0";
    const wait = observeRequestedWait();
    try {
      expect(() => new DB(file, { lock: true })).toThrow(/database is locked/);
      // #307: YGL_LOCK_RETRY_MS=0 means no bounded wait, so the product requests no sleep.
      expect(wait.requested).toEqual([]);
    } finally {
      wait.restore();
      if (prev === undefined) delete process.env.YGL_LOCK_RETRY_MS; else process.env.YGL_LOCK_RETRY_MS = prev;
      rmSync(lockDir, { recursive: true, force: true });
    }
  }, 15_000);
});
