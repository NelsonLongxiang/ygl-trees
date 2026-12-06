import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DB } from "../../../core/database/src/db";
import { ngram } from "../../../core/text/src/text";
import {
  apply,
  assertSupportedDshVersion,
  B1_DEFAULTS,
  B1_READ_LIMITS,
  createB1Context,
  createB1ReadOnlyPort,
  DSH_SUPPORTED_VERSIONS,
  DSH_VERSION_MATRIX,
  hashB1Query,
  name as PLUGIN_NAME,
  type B1AuditRecord,
  type B1Hit,
  type DshPreStepDecision,
  type DshPreStepHost,
  type DshPreStepPayload,
} from "../src/dsh-context";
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

function createMockDshHost() {
  const listeners: Array<{
    fn: (payload: DshPreStepPayload, next: () => Promise<DshPreStepDecision>) => Promise<DshPreStepDecision>;
    options?: { prepend?: boolean };
  }> = [];
  const host: DshPreStepHost = {
    on(event, fn, options) {
      expect(event).toBe("agent/pre-step");
      const entry = { fn, options };
      listeners.push(entry);
      return () => {
        const idx = listeners.indexOf(entry);
        if (idx >= 0) listeners.splice(idx, 1);
      };
    },
  };
  async function fire(payload: DshPreStepPayload, baseDecision?: DshPreStepDecision): Promise<DshPreStepDecision> {
    const terminal: DshPreStepDecision = baseDecision ?? { kind: "enter", messages: payload.messages };
    let idx = 0;
    const next = async (): Promise<DshPreStepDecision> => {
      const l = listeners[idx++];
      return l ? l.fn(payload, next) : terminal;
    };
    return next();
  }
  return { host, listeners, fire };
}

describe("#237 B1 opt-in DSH host wiring, version matrix, and read-only SQLite port", () => {
  it("enforces DSH version matrix and leaves plugin disabled by default", () => {
    expect(PLUGIN_NAME).toBe("ygl-context");
    expect(DSH_VERSION_MATRIX[0]).toMatchObject({ dshVersion: null, behavior: "main-unaffected" });
    expect(DSH_SUPPORTED_VERSIONS).toContain("0.2.2-rc.5");
    expect(assertSupportedDshVersion("0.2.2-rc.5")).toBe("0.2.2-rc.5");
    for (const bad of [undefined, "", "0.2.1-rc.2", "0.3.0", "latest"]) {
      expect(() => assertSupportedDshVersion(bad)).toThrow(/unsupported DSH host version/);
    }

    const { host, listeners } = createMockDshHost();
    const disposeDefault = apply(host);
    expect(listeners).toHaveLength(0);
    disposeDefault();
    const disposeOff = apply(host, { enabled: false, dshVersion: "0.0.0-invalid" });
    expect(listeners).toHaveLength(0);
    disposeOff();

    expect(() => apply(host, { enabled: true, dshVersion: "0.2.1-rc.2", port: { workspace, lookup: async () => [] } }))
      .toThrow(/unsupported DSH host version/);
    expect(() => apply(host, { enabled: true, dshVersion: "0.2.2-rc.5" }))
      .toThrow(/single-workspace read capability/);
    expect(listeners).toHaveLength(0);
  });

  it("injects snapshot ygl-context on step 1 only, isolates per-session cooldown, and emits sanitized audit logs", async () => {
    const { host, listeners, fire } = createMockDshHost();
    const lookup = vi.fn(async () => [hit]);
    const audits: B1AuditRecord[] = [];
    const customCtor = vi.fn(({ content, source }) => ({ role: "user" as const, content, source }));
    const dispose = apply(host, {
      enabled: true,
      dshVersion: "0.2.2-rc.5",
      port: { workspace, lookup },
      auditSalt: "unit-salt-42",
      onAudit: (r) => audits.push(r),
      createUserMessage: customCtor,
    });
    expect(listeners).toHaveLength(1);
    expect(listeners[0].options).toEqual({ prepend: true });

    const sessionA = { id: "sess-a" };
    const sessionB = { id: "sess-b" };
    const userMsg = { role: "user" as const, content: [{ type: "text" as const, text: "review an example tree" }], source: { kind: "user" } };

    // Step 1 on sessionA -> injects once
    const d1 = await fire({ agent: { session: sessionA }, messages: [userMsg], turn: 1, step: 1 });
    expect(d1.kind).toBe("enter");
    if (d1.kind !== "enter") throw new Error("expected enter");
    expect(d1.messages).toHaveLength(2);
    expect(customCtor).toHaveBeenCalledTimes(1);
    expect(d1.messages[1].source).toEqual({
      kind: "ygl-context",
      form: "snapshot",
      sections: [{ name: "ygl-context", text: MCP_INSTRUCTIONS_HEADER + "\n- [kb:note-1] Example tree (-3)" }],
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      turn: 1,
      query_hash: hashB1Query("review an example tree", "unit-salt-42"),
      injected: true,
      hits: [{ source: "kb", id: "note-1", score: -3 }],
    });
    // Audit log must never leak raw query, title, or metadata body.
    const auditJson = JSON.stringify(audits[0]);
    expect(auditJson).not.toContain("review an example tree");
    expect(auditJson).not.toContain("Example tree");
    expect(auditJson).not.toContain("Fixture metadata");

    // Step 2 (tool continuation) -> short-circuits before lookup or audit
    const d2 = await fire({ agent: { session: sessionA }, messages: [userMsg], turn: 1, step: 2 });
    expect(d2.kind === "enter" && d2.messages).toHaveLength(1);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(audits).toHaveLength(1);

    // Template message, tool message, rejected decision -> skipped
    const tplMsg = { role: "user" as const, content: "review an example tree", source: { kind: "user" }, template: true };
    const dTpl = await fire({ agent: { session: sessionA }, messages: [tplMsg], turn: 2, step: 1 });
    expect(dTpl.kind === "enter" && dTpl.messages).toHaveLength(1);
    const toolMsg = { role: "user" as const, content: "review an example tree", source: { kind: "tool" } };
    const dTool = await fire({ agent: { session: sessionA }, messages: [toolMsg], turn: 3, step: 1 });
    expect(dTool.kind === "enter" && dTool.messages).toHaveLength(1);
    const dRej = await fire({ agent: { session: sessionA }, messages: [userMsg], turn: 4, step: 1 }, { kind: "reject", reason: "denied" });
    expect(dRej.kind).toBe("reject");

    // Session A turn 5 is still within 10-turn cooldown -> no injection; Session B turn 1 injects independently
    const dCool = await fire({ agent: { session: sessionA }, messages: [userMsg], turn: 5, step: 1 });
    expect(dCool.kind === "enter" && dCool.messages).toHaveLength(1);
    const dSessB = await fire({ agent: { session: sessionB }, messages: [userMsg], turn: 1, step: 1 });
    expect(dSessB.kind === "enter" && dSessB.messages).toHaveLength(2);

    dispose();
    expect(listeners).toHaveLength(0);
  });

  it("stays silent on lookup error or onAudit failure inside agent/pre-step", async () => {
    const { host, fire } = createMockDshHost();
    apply(host, {
      enabled: true,
      dshVersion: "0.2.2-rc.5",
      port: { workspace, lookup: async () => { throw new Error("boom"); } },
      onAudit: () => { throw new Error("audit-boom"); },
    });
    const userMsg = { role: "user" as const, content: "review an example tree", source: { kind: "user" } };
    const d = await fire({ agent: { session: {} }, messages: [userMsg], turn: 1, step: 1 });
    expect(d.kind === "enter" && d.messages).toHaveLength(1);
  });

  it("createB1ReadOnlyPort reads real SQLite KB & skills without mutating hits/reuse, skips retired/credential rows, and fails closed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ygl-b1-ro-"));
    const dbPath = join(dir, "ygl-trees.db");
    try {
      const db = new DB(dbPath);
      const now = "2026-12-06T00:00:00.000Z";
      const insertKb = (id: string, title: string, body: string, tags: string, scope = "team-a") => {
        db.run(
          "INSERT INTO kb_notes(id,title,body,tags,content_hash,scope,created,updated) VALUES(?,?,?,?,?,?,?,?)",
          [id, title, body, tags, "hash-" + id, scope, now, now]
        );
        db.run(
          "INSERT INTO kb_fts(id,title,tags,ngram) VALUES(?,?,?,?)",
          [id, title, tags, ngram(`${title} ${tags} ${body}`)]
        );
      };
      const insertSkill = (id: string, nameVal: string, description: string, tags: string, origin = "") => {
        db.run(
          "INSERT INTO skills(id,name,description,body,tags,origin,enabled,hits,created,updated) VALUES(?,?,?,?,?,?,1,0,?,?)",
          [id, nameVal, description, "steps", tags, origin, now, now]
        );
        db.run(
          "INSERT INTO skills_fts(id,name,description,tags,ngram) VALUES(?,?,?,?,?)",
          [id, nameVal, description, tags, ngram(`${nameVal} ${description} ${tags}`)]
        );
      };
      const liveNote = { id: "kb-live-1" };
      const secretNote = { id: "kb-secret-1" };
      const oldNote = { id: "kb-old-1" };
      const liveSkill = { id: "sk-live-1" };
      const retiredSkill = { id: "sk-retired-1" };
      insertKb(liveNote.id, "Verify seal workflow guide", "Use deterministic archive sealing for verifier releases.", "verify,archive");
      insertKb(secretNote.id, "Verify archive api_key rotation", "secret token handling for verify archive", "verify,archive");
      insertKb(oldNote.id, "Verify archive legacy retired note", "old retired verify archive guide", "verify,archive");
      db.run(
        "INSERT INTO relations(id,src_type,src_id,dst_type,dst_id,rel,created) VALUES(?,?,?,?,?,?,?)",
        ["rel-1", "kb", oldNote.id, "kb", liveNote.id, "superseded-by", now]
      );
      insertSkill(liveSkill.id, "verify-archive-skill", "Deterministic verify archive sealing workflow", "verify,archive");
      insertSkill(retiredSkill.id, "retired-origin-skill", "Verify archive legacy retired skill", "verify,archive", "kb:" + oldNote.id);
      db.close();

      // Verify read-only port directly and end-to-end through apply()
      const roPort = createB1ReadOnlyPort({ dbPath });
      const { host, fire } = createMockDshHost();
      const audits: B1AuditRecord[] = [];
      apply(host, {
        enabled: true,
        dshVersion: "0.2.2-rc.5",
        port: roPort,
        theta: -2,
        topK: 2,
        auditSalt: "ro-salt",
        onAudit: (r) => audits.push(r),
      });

      const query = "verify archive deterministic sealing " + "extra ".repeat(200);
      expect(query.length).toBeGreaterThan(B1_READ_LIMITS.maxQueryChars);
      const d = await fire({
        agent: { session: {} },
        messages: [{ role: "user", content: query, source: { kind: "user" } }],
        turn: 1,
        step: 1,
      });
      expect(d.kind).toBe("enter");
      if (d.kind !== "enter") throw new Error("expected enter");
      expect(d.messages).toHaveLength(2);
      const injectedText = (d.messages[1].content as readonly { text: string }[])[0].text;
      expect(injectedText.startsWith(MCP_INSTRUCTIONS_HEADER + "\n")).toBe(true);
      expect(injectedText).toContain(String(liveNote.id));
      expect(injectedText).toContain(String(liveSkill.id));
      expect(injectedText).not.toContain(String(secretNote.id));
      expect(injectedText).not.toContain(String(oldNote.id));
      expect(injectedText).not.toContain(String(retiredSkill.id));
      expect(audits[0].injected).toBe(true);
      expect(audits[0].elapsed_ms).toBeLessThan(500);

      // Verify direct read-only lookup excludes retired KB notes and retired-origin skills even with high limit
      const directHits = await roPort.lookup("verify archive deterministic sealing legacy", {
        signal: new AbortController().signal,
        limit: 10,
      });
      const directIds = directHits.map((h) => h.id);
      expect(directIds).toContain(liveNote.id);
      expect(directIds).toContain(liveSkill.id);
      expect(directIds).not.toContain(oldNote.id);
      expect(directIds).not.toContain(retiredSkill.id);

      // Fail-closed: non-matching query returns [] (no LIKE fallback)
      const ac = new AbortController();
      expect(await roPort.lookup("zzznomatchtokenzzz", { signal: ac.signal, limit: 5 })).toEqual([]);

      // Verify ZERO writes occurred: reuse and hits must still be 0!
      const verifyDb = new DB(dbPath);
      const reuseRows = verifyDb.all("SELECT id, reuse FROM kb_notes WHERE id IN (?, ?, ?)", [liveNote.id, secretNote.id, oldNote.id]) as any[];
      const hitRows = verifyDb.all("SELECT id, hits FROM skills WHERE id IN (?, ?)", [liveSkill.id, retiredSkill.id]) as any[];
      verifyDb.close();
      for (const r of reuseRows) expect(Number(r.reuse)).toBe(0);
      for (const r of hitRows) expect(Number(r.hits)).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
