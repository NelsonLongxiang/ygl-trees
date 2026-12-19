import { spawn } from "node:child_process";
import { TextDecoder } from "node:util";

export interface StreamObservation {
  bytes: number;
  complete: boolean;
  truncated: boolean;
  decode: "ok" | "invalid" | "not_attempted";
}
export interface ProcessObservation {
  launched: boolean;
  rc: number | null;
  signal: string | null;
  timed_out: boolean;
  cancelled: boolean;
  spawn_error: boolean;
  stdout: StreamObservation;
  stderr: StreamObservation;
  parse: "ok" | "invalid" | "not_attempted";
}
export interface ProcessLimits {
  timeoutMs: number;
  stdoutBytes: number;
  stderrBytes: number;
}
export interface ProcessResult {
  observation: ProcessObservation;
  json?: unknown;
}

/** Observe one child until close, including after termination is requested. Raw diagnostic bytes stay local. */
export async function observeProcess(executable: string, argv: readonly string[], cwd: string,
  env: Record<string, string | undefined>, limits: ProcessLimits, signal?: AbortSignal): Promise<ProcessResult> {
  const stream = (): StreamObservation => ({ bytes: 0, complete: false, truncated: false, decode: "not_attempted" });
  const observation: ProcessObservation = { launched: false, rc: null, signal: null, timed_out: false,
    cancelled: false, spawn_error: false, stdout: stream(), stderr: stream(), parse: "not_attempted" };
  if (signal?.aborted) { observation.cancelled = true; return { observation }; }
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(executable, [...argv], { cwd, env, shell: false, detached: process.platform !== "win32", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      observation.spawn_error = true;
      resolve({ observation });
      return;
    }
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    let forceTimer: ReturnType<typeof setTimeout> | undefined;
    let settling = false;
    const killGroup = (signal: NodeJS.Signals) => {
      try {
        if (process.platform === "win32") child.kill(signal);
        else process.kill(-child.pid!, signal);
      } catch { /* the group may already be gone; the bound below still applies */ }
    };
    const terminate = () => {
      if (settling) return;
      settling = true;
      try { killGroup("SIGTERM"); } catch { /* the group may already be gone */ }
      if (!forceTimer) forceTimer = setTimeout(() => { try { killGroup("SIGKILL"); } catch { /* already gone */ } }, 1000);
    };
    const capture = (chunk: Buffer, state: StreamObservation, buffers: Buffer[], max: number) => {
      const previous = state.bytes;
      state.bytes += chunk.length;
      if (state.truncated) return;
      if (state.bytes > max) {
        state.truncated = true;
        if (previous < max) buffers.push(chunk.subarray(0, max - previous));
        terminate();
      } else buffers.push(chunk);
    };
    const cancel = () => { observation.cancelled = true; terminate(); };
    const timer = setTimeout(() => { observation.timed_out = true; terminate(); }, limits.timeoutMs);
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    child.once("spawn", () => { observation.launched = true; });
    child.on("error", () => { observation.spawn_error = true; });
    child.stdout!.on("data", (data: Buffer) => capture(data, observation.stdout, stdout, limits.stdoutBytes));
    child.stderr!.on("data", (data: Buffer) => capture(data, observation.stderr, stderr, limits.stderrBytes));
    child.stdout!.once("end", () => { observation.stdout.complete = !observation.stdout.truncated; });
    child.stderr!.once("end", () => { observation.stderr.complete = !observation.stderr.truncated; });
    child.stdout!.on("error", () => { observation.stdout.complete = false; });
    child.stderr!.on("error", () => { observation.stderr.complete = false; });
    // A direct child can exit while a descendant keeps the pipes open: settle on the
    // exit/termination fact, release the pipes and kill the remaining process group.
    let settled = false;
    const settle = (rc: number | null, exitSignal: NodeJS.Signals | null, decode: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      signal?.removeEventListener("abort", cancel);
      observation.rc = rc;
      observation.signal = exitSignal;
      for (const stream of [child.stdout!, child.stderr!]) stream.destroy();
      // Interrupted output is never decoded, whichever of exit/close arrives first.
      if (!decode || observation.timed_out || observation.cancelled) { resolve({ observation }); return; }
      const decodeStream = (buffers: Buffer[], state: StreamObservation): string | undefined => {
        if (!state.complete) return undefined;
        try {
          const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(buffers));
          state.decode = "ok";
          return text;
        } catch { state.decode = "invalid"; return undefined; }
      };
      const text = decodeStream(stdout, observation.stdout);
      decodeStream(stderr, observation.stderr);
      let json: unknown;
      if (text !== undefined) {
        try { json = JSON.parse(text); observation.parse = "ok"; }
        catch { observation.parse = "invalid"; }
      }
      resolve({ observation, json });
    };
    child.once("close", (rc, exitSignal) => settle(rc, exitSignal, true));
    child.once("exit", (rc, exitSignal) => {
      if (!observation.timed_out && !observation.cancelled) return;
      if (child.exitCode === null && child.signalCode === null) killGroup("SIGKILL");
      settle(rc, exitSignal, false);
    });
  });
}
