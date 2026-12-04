import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runWorkspaceInvocation } from "../src/workspace-invocation";
import { PgAsyncDb } from "../../../packages/core/database/src/asyncdb";
import type { Env } from "../../../packages/core/database/src/types";
import * as store from "../../../packages/techtree/model/src/async-store";
import { run } from "../../../packages/techtree/model/src/cmds";

vi.mock("node:fs", { spy: true });
const target = { dialect: "postgres", url: "postgres://fixture@localhost/db" } as const;
const definition = { tree: { name: "example" }, nodes: [{ key: "first" }], edges: [], conditions: [] };
let home: string;
beforeEach(() => { home = fs.mkdtempSync(join(tmpdir(), "export-publication-")); });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }); });

async function invoke(dest: string, json: boolean, closing?: () => void) {
  const machine: string[] = [], diagnostics: string[] = [];
  const rc = await runWorkspaceInvocation({ json, quiet: false, color: false }, target, async scope => {
    if (closing) scope.invocation.own({ name: "fixture-orm-cleanup", close: closing });
    const args = { _: ["node", "export"], flags: dest ? { out: dest } : {} };
    return run({ ...scope, args, group: "node", pgUrl: target.url } as Env, "export", [], args);
  }, { stdout: line => machine.push(line), stderr: line => diagnostics.push(line), signals: new EventEmitter() });
  return { rc, machine: machine.map(text => JSON.parse(text)), diagnostics };
}

describe("PG node export publication boundary", () => {
  it.each([true, false])("publishes file then one receipt after cleanup, json=%s", async json => {
    const dest = join(home, "out.json");
    fs.writeFileSync(dest, "previous");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(store, "exportPgTree").mockResolvedValue(definition);
    const close = vi.spyOn(PgAsyncDb.prototype, "close").mockImplementation(async () => {
      expect(fs.readFileSync(dest, "utf8")).toBe("previous");
      expect(fs.readdirSync(home)).toHaveLength(2);
      expect(log).not.toHaveBeenCalled();
    });
    const r = await invoke(dest, json, () => {
      expect(fs.readFileSync(dest, "utf8")).toBe("previous");
      expect(log).not.toHaveBeenCalled();
    });
    expect(r.rc).toBe(0);
    expect(close).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fs.readFileSync(dest, "utf8"))).toEqual(definition);
    expect(fs.readdirSync(home)).toEqual(["out.json"]);
    expect(r.machine).toEqual(json ? [{ written: dest, nodes: 1, edges: 0 }] : []);
    expect(log.mock.calls).toEqual(json ? [] : [[expect.stringContaining("exported to ")]]);
  });
  it("does not emit a non-JSON definition until cleanup has succeeded", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(store, "exportPgTree").mockResolvedValue(definition);
    const r = await invoke("", false, () => expect(log).not.toHaveBeenCalled());
    expect(r.rc).toBe(0);
    expect(log).toHaveBeenCalledExactlyOnceWith(JSON.stringify(definition, null, 2));
  });
  it.each(["serialization", "write", "rename", "client close", "ORM cleanup", "selection and cleanup"])("fails safely at %s", async phase => {
    const dest = join(home, "out.json");
    fs.writeFileSync(dest, "previous");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const fault = new Error("private driver or filesystem detail");
    const project = vi.spyOn(store, "exportPgTree").mockResolvedValue(definition);
    if (phase === "serialization") project.mockResolvedValue({ ...definition, invalid: 1n });
    if (phase === "selection and cleanup") project.mockRejectedValue(new store.PgExportSelectionError("tree not found: missing"));
    if (phase === "client close") vi.spyOn(PgAsyncDb.prototype, "close").mockRejectedValue(fault);
    if (phase === "write") {
      const native = await vi.importActual<typeof fs>("node:fs");
      vi.spyOn(fs, "writeFileSync").mockImplementationOnce((fd) => {
        if (typeof fd !== "number") throw new Error("fixture expected the staged file descriptor");
        native.writeFileSync(fd, "partial");
        throw fault;
      });
    }
    if (phase === "rename") vi.spyOn(fs, "renameSync").mockImplementationOnce(() => { throw fault; });
    const closeError = phase === "ORM cleanup" || phase === "selection and cleanup" ? () => { throw fault; } : undefined;
    const r = await invoke(dest, true, closeError);
    expect(r.rc).toBe(1);
    const error = phase === "selection and cleanup" ? "tree not found: missing" : phase.endsWith("cleanup") || phase === "client close" ? "workspace cleanup failed" : phase === "rename" ? "could not publish command output" : "could not prepare node export output";
    expect(r.machine).toEqual([{ error: expect.stringContaining(error) }]);
    expect(JSON.stringify(r)).not.toContain(fault.message);
    expect(fs.readFileSync(dest, "utf8")).toBe("previous");
    expect(fs.readdirSync(home)).toEqual(["out.json"]);
    expect(log).not.toHaveBeenCalled();
  });
  it("cleanup failure suppresses the human export receipt", async () => {
    const dest = join(home, "out.json");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(store, "exportPgTree").mockResolvedValue(definition);
    const r = await invoke(dest, false, () => { throw new Error("release failure"); });
    expect(r.rc).toBe(1);
    expect(r.machine).toEqual([]);
    expect(log.mock.calls).toEqual([[expect.stringContaining("workspace cleanup failed")]]);
    expect(fs.readdirSync(home)).toEqual([]);
  });
});
