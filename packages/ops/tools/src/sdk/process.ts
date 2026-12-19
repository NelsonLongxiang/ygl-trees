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
      child = spawn(executable, [...argv], { cwd, env, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      observation.spawn_error = true;
      resolve({ observation });
      return;
    }
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    let forceTimer: ReturnType<typeof setTimeout> | undefined;
    const terminate = () => {
      try { child.kill(); } catch { /* close remains authoritative */ }
      if (!forceTimer) forceTimer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* already closed */ } }, 1000);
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
    child.once("close", (rc, exitSignal) => {
      clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      signal?.removeEventListener("abort", cancel);
      observation.rc = rc;
      observation.signal = exitSignal;
      const decode = (buffers: Buffer[], state: StreamObservation): string | undefined => {
        if (!state.complete) return undefined;
        try {
          const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(buffers));
          state.decode = "ok";
          return text;
        } catch { state.decode = "invalid"; return undefined; }
      };
      const text = decode(stdout, observation.stdout);
      decode(stderr, observation.stderr);
      let json: unknown;
      if (text !== undefined) {
        try { json = JSON.parse(text); observation.parse = "ok"; }
        catch { observation.parse = "invalid"; }
      }
      resolve({ observation, json });
    });
  });
}
