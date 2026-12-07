/** #120 / #336: install the shipped demo and drive the real plugin dispatcher with a true process-tree deadline. */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "../../../core/database/src/types";

const ROOT = resolve(__dirname, "../../../.."), BIN = join(ROOT, "dist/bundle/bin.cjs");
const STEP_TIMEOUT_MS = 60_000;
let home = "";

function killTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore", timeout: 10_000 });
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch { /* process tree already gone */ }
}

/** #336: true process-tree deadline (unlike spawnSync, kills cmd/pnpm grandchildren so pipes never stall 306 s). */
async function runCli(args: string[], timeoutMs = STEP_TIMEOUT_MS): Promise<{ rc: number | null; out: string; text: string; elapsed_ms: number }> {
  const env = {
    ...process.env,
    YGL_HOME: home,
    YGL_DB_URL: "",
    YGL_SESSION: "plugin-args",
    YGL_NO_UPDATE_CHECK: "1",
    YGL_PLUGIN_PM_TIMEOUT_MS: "45000",
  };
  const stage = args.slice(0, 2).join(" ");
  const started = Date.now();
  const res = await new Promise<{
    rc: number | null;
    signal: NodeJS.Signals | null;
    timedOut: boolean;
    spawnErr?: NodeJS.ErrnoException;
    out: string;
    stderr: string;
    elapsed_ms: number;
  }>((resolveRun) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd: ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    let stdout = "", stderr = "", timedOut = false, settled = false;
    let spawnErr: NodeJS.ErrnoException | undefined;
    child.stdout?.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
    child.stderr?.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
    const finish = (rc: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveRun({ rc, signal, timedOut, spawnErr, out: stdout, stderr, elapsed_ms: Date.now() - started });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
      child.stdout?.destroy();
      child.stderr?.destroy();
      finish(null, "SIGKILL");
    }, timeoutMs);
    child.on("error", (err: NodeJS.ErrnoException) => {
      spawnErr = err;
      finish(null, null);
    });
    child.on("close", (code, signal) => finish(code, signal));
  });
  const errCode = res.timedOut ? "ETIMEDOUT" : (res.spawnErr?.code ?? "none");
  const diagnostic = `plugin-args ${stage}: elapsed_ms=${res.elapsed_ms} status=${res.rc} signal=${res.signal ?? "none"} error=${errCode}`;
  expect(res.timedOut, diagnostic).toBe(false);
  expect(res.spawnErr, diagnostic).toBeUndefined();
  expect(res.signal, diagnostic).toBeNull();
  return { rc: res.rc, out: res.out, text: diagnostic + "\n" + res.out + res.stderr, elapsed_ms: res.elapsed_ms };
}

async function greet(args: string[]) {
  const r = await runCli(["demo", "greet", ...args, "--json"]);
  expect(r.rc, r.text).toBe(0);
  return JSON.parse(r.out);
}

describe("plugin args current implementation (unstable details)", () => {
  beforeAll(async () => {
    mkdirSync(join(ROOT, "tmp"), { recursive: true });
    home = mkdtempSync(join(ROOT, "tmp/plugin-args-"));
    for (const args of [["db", "init", "--json"], ["plugin", "install", join(ROOT, "examples/plugin-demo"), "--json"]]) {
      const r = await runCli(args);
      expect(r.rc, r.text).toBe(0);
    }
  }, 120_000);
  afterAll(() => {
    if (home) rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  it("reads --name from args.flags through actual CLI installation", async () => {
    expect(await greet(["--name", "Ada"])).toEqual({ plugin: "ygl-plugin-demo", greeting: "Hello, Ada", name: "Ada" });
  });
  it("accepts inline flags and ordinary repeated flag takes its last value", async () => {
    expect(await greet(["--name=Grace"])).toMatchObject({ name: "Grace" });
    expect(await greet(["--name", "Ada", "--name", "Grace"])).toMatchObject({ name: "Grace" });
  });
  it("rest excludes action and positional name is a fallback, with flag precedence", async () => {
    expect(await greet(["Ada"])).toMatchObject({ name: "Ada" });
    expect(await greet(["Ada", "--name=Grace"])).toMatchObject({ name: "Grace" });
    expect(await greet([])).toMatchObject({ name: "world" });
  });
  it("bare or empty --name is rejected rather than rendered as true", async () => {
    for (const args of [["--name"], ["--name="]]) {
      const r = await runCli(["demo", "greet", ...args, "--json"]);
      expect(r.rc, r.text).toBe(2);
      expect(JSON.parse(r.out).error).toContain("--name");
    }
  });
  it("-- ends flag parsing and the remaining option-looking token is positional", async () => {
    const r = await runCli(["demo", "greet", "--json", "--", "--literal"]);
    expect(r.rc, r.text).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ name: "--literal" });
  });
  it("records fixed boolean names, inline strings and current repeatable keys without freezing them", () => {
    expect(parse(["demo", "greet", "Ada", "--name=Grace", "--json"])).toEqual({ _: ["demo", "greet", "Ada"], flags: { name: "Grace", json: true } });
    expect(parse(["demo", "greet", "--toggle", "value", "--json=false"])).toEqual({ _: ["demo", "greet"], flags: { toggle: "value", json: "false" } });
    expect(parse(["demo", "greet", "--toggle", "--json"])).toEqual({ _: ["demo", "greet"], flags: { toggle: true, json: true } });
    expect(parse(["demo", "greet", "--attach=a", "--attach=b", "--db=a.db", "--db=b.db"])).toEqual({ _: ["demo", "greet"], flags: { attach: ["a", "b"], db: ["a.db", "b.db"] } });
  });
});
