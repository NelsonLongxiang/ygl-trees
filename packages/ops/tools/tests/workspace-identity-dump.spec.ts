/**
 * #289 C1/C2 — a restored copy does not inherit the write identity of the database it was dumped from.
 *
 * Uses the real export (the built CLI) and the real replayDumpInto, the same way W2-S2's dump replay spec
 * does. The native identity row is protected maintenance data: `db export` must leave it out, so a
 * restored database gets its own identity with the write capability off, while the committed receipts in
 * the dump stay readable as history (ADR #297 D2). Dump replay itself belongs to ops/tools, which is why
 * this case lives here and not in core/database.
 */
import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import Sqlite from "better-sqlite3";
import { DB, SCHEMA_SQL, SCHEMA_VERSION } from "../../../core/database/src/db";
import { replayDumpInto } from "../src/db-cmds";

const BIN = resolve(__dirname, "../../../../dist/bundle/bin.cjs");
const IDENTITY_DDL = /CREATE TABLE IF NOT EXISTS workspace_identity \([\s\S]*?\n\);\n/;
const RECEIPT = {
  workspace_id: "ws-old", database_incarnation: "inc-old", backend: "sqlite", project_id: "p", namespace: "ns",
  operation: "artifact.append-derived/v1", request_key: "k1", intent_schema_id: "artifact.append-derived.intent",
  intent_sha256: "h", canonical_intent: "{}", result_json: "{}", committed_at: "old", contract_id: "artifact.append-derived/v1", receipt_id: "r-old",
};

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
function tmpRoot(label: string): string {
  mkdirSync(join(process.cwd(), "tmp"), { recursive: true });
  const root = mkdtempSync(join(process.cwd(), `tmp/identity-dump-${label}-`));
  roots.push(root);
  return root;
}

function cli(args: string[], home: string) {
  return spawnSync(process.execPath, [BIN, ...args, "--json"], {
    encoding: "utf8", timeout: 60_000, cwd: process.cwd(),
    env: { ...process.env, YGL_HOME: home, YGL_NO_UPDATE_CHECK: "1" },
  });
}

function exportTableList(): string[] {
  const src = readFileSync(join(__dirname, "../src/db-cmds.ts"), "utf8");
  const block = /const dataTables = \[([\s\S]*?)\];/.exec(src);
  if (!block) throw new Error("dataTables not found in db-cmds.ts");
  return [...block[1].matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
}

/** A workspace as v19 left it: the full schema minus the identity table, a project, a committed receipt. */
function buildV19(file: string): void {
  const native = new Sqlite(file);
  try {
    native.exec(SCHEMA_SQL.replace(IDENTITY_DDL, ""));
    native.pragma("user_version=19");
    native.prepare("INSERT INTO projects(id,name,created,updated) VALUES('p','source','old','old')").run();
    native.prepare(`INSERT INTO command_receipts(${Object.keys(RECEIPT).join(",")}) VALUES(${Object.values(RECEIPT).map(() => "?").join(",")})`).run(...Object.values(RECEIPT));
  } finally { native.close(); }
}

/** Export `file` with the real CLI. Returns the dump text. */
function exportDump(root: string, file: string, label: string): string {
  const dest = join(root, `${label}.sql`);
  const r = cli(["db", "export", dest, "--db", file], root);
  expect(r.status, `db export failed\n${r.stdout}\n${r.stderr}`).toBe(0);
  return readFileSync(dest, "utf8");
}

describe("#289 C1/C2 · identity across export and dump replay", () => {
  it("keeps the identity row out of the export table list", () => {
    const tables = exportTableList();
    expect(tables).toContain("command_receipts"); // the list was read correctly
    expect(tables).toContain("verifier_packs");
    expect(tables).not.toContain("workspace_identity");
  });

  it("exporting a v19 database upgrades it on open and still carries no identity row", () => {
    const root = tmpRoot("v19-export");
    const file = join(root, "v19.db");
    buildV19(file);
    // Opening a v19 database with the current code runs the v20 migration first (existing behaviour), so
    // the database has an identity by the time it is exported.
    const dump = exportDump(root, file, "v19");
    expect(dump).toContain("'r-old'");
    expect(dump).toContain("INSERT OR REPLACE INTO projects");
    // The dump ships the empty table's DDL (schema is replayed from the DDL section) but no row of it:
    // the identity minted on open does not travel with the export.
    expect(dump).not.toMatch(/INSERT OR REPLACE INTO workspace_identity/);
    const upgraded = new DB(file, { managed: true });
    try {
      const row = upgraded.workspaceIdentity()!;
      expect(dump).not.toContain(row.workspace_id);
      expect(dump).not.toContain(row.database_incarnation);
      expect(upgraded.get("PRAGMA user_version")).toEqual({ user_version: SCHEMA_VERSION });
    } finally { upgraded.closeStrict(); }
  });

  it("the export of a current database does not carry its identity row", () => {
    const root = tmpRoot("current-export");
    const file = join(root, "current.db");
    const db = new DB(file, { managed: true });
    let identity: NonNullable<ReturnType<DB["workspaceIdentity"]>>;
    try { identity = db.workspaceIdentity()!; } finally { db.closeStrict(); }
    expect(identity.write_capability).toBe("disabled");

    const dump = exportDump(root, file, "current");
    // The table is created by the replaying database's own schema, so its DDL may appear; what must not
    // appear is an INSERT of this database's identity values into it.
    expect(dump).not.toContain(identity.workspace_id);
    expect(dump).not.toContain(identity.database_incarnation);
    expect(dump).not.toMatch(/INSERT OR REPLACE INTO workspace_identity/);
  });

  it("restoring a pre-identity dump gives the restored database its own identity and keeps the receipts as history", () => {
    const root = tmpRoot("restore");
    const source = join(root, "v19.db");
    buildV19(source);
    const dump = exportDump(root, source, "v19");

    // `db import`-style restore: open an empty database with the current schema, replay the dump into it.
    const restoredFile = join(root, "restored.db");
    const restored = new DB(restoredFile, { managed: true });
    try {
      // The restore target already has its own identity from the moment it was created.
      const own = restored.workspaceIdentity()!;
      expect(own.write_capability).toBe("disabled");
      const historical = dump.replace(/^CREATE TABLE workspace_identity \([\s\S]*?\n\);\n/m, "");
      expect(historical).not.toEqual(dump);
      replayDumpInto(historical, restored);
      // The replay neither erases nor re-keys the target's identity, and never turns writing on.
      expect(restored.workspaceIdentity()).toEqual(own);
      expect(own.workspace_id).not.toBe("ws-old");
      expect(own.database_incarnation).not.toBe("inc-old");
      // The committed receipt is preserved verbatim, still keyed to the identity it was committed under.
      expect(restored.get("SELECT workspace_id,database_incarnation,receipt_id FROM command_receipts")).toEqual({ workspace_id: "ws-old", database_incarnation: "inc-old", receipt_id: "r-old" });
      expect(restored.get("SELECT name FROM projects WHERE id='p'")).toEqual({ name: "source" });
      expect(restored.get("PRAGMA user_version")).toEqual({ user_version: SCHEMA_VERSION });
    } finally { restored.closeStrict(); }

    // Reopening keeps all of that.
    const reopened = new DB(restoredFile, { managed: true });
    try {
      expect(reopened.workspaceIdentity()?.write_capability).toBe("disabled");
      expect(reopened.get("SELECT COUNT(*) AS c FROM command_receipts")).toEqual({ c: 1 });
      expect(reopened.get("SELECT COUNT(*) AS c FROM workspace_identity")).toEqual({ c: 1 });
    } finally { reopened.closeStrict(); }
  });
});
