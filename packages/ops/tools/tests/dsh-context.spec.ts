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

  it("silently ignores lookup errors, aborts and late results", async () => {
    const config = { enabled: true };
    const fail = createB1Context({ workspace, lookup: async () => { throw new Error("fixture failure"); } }, config);
    expect(await fail(step)).toBeUndefined();
    const controller = new AbortController();
    const lookup = vi.fn(async () => new Promise<B1Hit[]>(resolve => setTimeout(() => resolve([hit]), 550)));
    const run = createB1Context({ workspace, lookup }, config);
    expect(await run(step)).toBeUndefined();
    const abandoned = run({ ...step, turn: 2, signal: controller.signal });
    controller.abort();
    expect(await abandoned).toBeUndefined();
  });
});
