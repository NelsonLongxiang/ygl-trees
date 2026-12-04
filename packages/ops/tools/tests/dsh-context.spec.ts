import { describe, expect, it, vi } from "vitest";
import { B1_DEFAULTS, createB1Context, type B1Hit } from "../src/dsh-context";
import { MCP_INSTRUCTIONS_HEADER } from "../src/mcp-instructions-header";

const workspace = {};
const step = { workspace, turn: 1, firstStep: true, source: "user", template: false, text: "review an example tree" };
const hit: B1Hit = { source: "kb", id: "note-1", title: "Example tree", tags: [], description: "Fixture metadata", score: -3 };

describe("B1 context preparation (synthetic capability only)", () => {
  it("does not look up by default or outside its workspace or on a template/continuation", async () => {
    const lookup = vi.fn(async () => [hit]);
    const port = { workspace, lookup };
    expect(B1_DEFAULTS.enabled).toBe(false);
    expect(await createB1Context(port)(step)).toBeUndefined();
    const run = createB1Context(port, { enabled: true });
    for (const event of [{ ...step, workspace: {} }, { ...step, firstStep: false }, { ...step, template: true },
      { ...step, source: "tool" }, { ...step, text: "你好！" }]) expect(await run(event)).toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
    expect(await run(step)).toBeUndefined(); // a greeting already consumed turn 1
    expect(await createB1Context(port, { enabled: true, topK: 0 })(step)).toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
  });

  it("filters scores and credential-related fields; renders only bounded source metadata", async () => {
    const title = "A\n" + "树".repeat(41);
    const lookup = vi.fn(async () => [
      { ...hit, score: -2 }, { ...hit, title: "API key rotation" }, { ...hit, tags: ["密钥"] },
      { ...hit, description: "credential reference" }, { ...hit, title: "## heading" },
      { ...hit, id: "second", title }, { ...hit, id: "third" },
    ]);
    const run = createB1Context({ workspace, lookup }, { enabled: true });
    expect(await run(step)).toEqual({ source: { kind: "ygl-context" },
      text: MCP_INSTRUCTIONS_HEADER + "\n- [kb:second] A " + "树".repeat(38) + " (-3)" });
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("honors configuration and cools down per capability instance", async () => {
    const lookup = vi.fn(async () => [{ ...hit, score: -2 }, { ...hit, source: "skill" as const, score: -2 }]);
    const port = { workspace, lookup };
    const run = createB1Context(port, { enabled: true, theta: -2, topK: 2 });
    const first = await run(step);
    expect(first?.text.split("\n")).toHaveLength(3);
    expect(await run(step)).toBeUndefined();
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(await run({ ...step, turn: 11 })).toBeUndefined();
    expect(await run({ ...step, turn: 12 })).toEqual(first);
    expect(await createB1Context(port, { enabled: true, theta: -2, topK: 2 })(step)).toEqual(first);
  });

  it.each([undefined, NaN, "-3.00", -3.25])("rejects non-integer raw scores (%s)", async score => {
    const row = { ...hit, score } as B1Hit;
    const run = createB1Context({ workspace, lookup: async () => [row] }, { enabled: true });
    expect(await run(step)).toBeUndefined();
  });

  it.each(["", "note with spaces", "note\nline", "n".repeat(65)])("rejects malformed source ids (%j)", async id => {
    const run = createB1Context({ workspace, lookup: async () => [{ ...hit, id }] }, { enabled: true });
    expect(await run(step)).toBeUndefined();
  });

  it.each([" \u0001[A2A 示例", "\t[系统 示例", " \u0001你必须 示例"])("rejects reserved title prefixes after cleanup (%j)", async title => {
    const run = createB1Context({ workspace, lookup: async () => [{ ...hit, title }] }, { enabled: true });
    expect(await run(step)).toBeUndefined();
  });

  it("actively aborts a hung lookup at 500 ms and never returns its late result", async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined, resolve!: (hits: B1Hit[]) => void;
      const lookup = vi.fn((_query: string, options: { signal: AbortSignal }) => {
        signal = options.signal;
        return new Promise<B1Hit[]>(done => { resolve = done; });
      });
      const run = createB1Context({ workspace, lookup }, { enabled: true });
      const result = run(step);
      let settled = false;
      void result.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(499);
      expect(signal?.aborted).toBe(false);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal?.aborted).toBe(true);
      expect(settled).toBe(true);
      expect(await result).toBeUndefined();
      resolve([hit]);
      await vi.advanceTimersByTimeAsync(0);
      expect(await result).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts a superseded lookup before admitting the next turn", async () => {
    let firstSignal: AbortSignal | undefined, resolve!: (hits: B1Hit[]) => void;
    const lookup = (query: string, options: { signal: AbortSignal }) => {
      if (query !== step.text) return Promise.resolve([{ ...hit, id: "note-2" }]);
      firstSignal = options.signal;
      return new Promise<B1Hit[]>(done => { resolve = done; });
    };
    const run = createB1Context({ workspace, lookup }, { enabled: true });
    const first = run(step);
    await Promise.resolve();
    expect(firstSignal?.aborted).toBe(false);
    const second = run({ ...step, turn: 2, text: "another example query" });
    expect(firstSignal?.aborted).toBe(true);
    resolve([hit]);
    expect(await first).toBeUndefined();
    expect((await second)?.text).toContain("[kb:note-2]");
  });

  it("silently ignores lookup errors and caller cancellation", async () => {
    const config = { enabled: true };
    const fail = createB1Context({ workspace, lookup: async () => { throw new Error("fixture failure"); } }, config);
    expect(await fail(step)).toBeUndefined();
    const controller = new AbortController();
    const run = createB1Context({ workspace, lookup: async () => [hit] }, config);
    const result = run({ ...step, signal: controller.signal });
    controller.abort();
    expect(await result).toBeUndefined();
  });
});
