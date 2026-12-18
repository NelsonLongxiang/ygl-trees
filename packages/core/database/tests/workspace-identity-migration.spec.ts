/**
 * #289 C2 — schema v20 migration: the native workspace identity (C1) arrives on new and on existing
 * databases, with the write capability off, and leaves every pre-existing row and receipt untouched.
 *
 * The design matrix (issuecomment-7828254059 §4): new database, v18/v19 stock databases, historical dump
 * replay, repeated upgrade, failure recovery. Each case builds its own isolated workspace under tmp/.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import Sqlite from "better-sqlite3";
import { DB, SCHEMA_SQL, SCHEMA_VERSION } from "../src/db";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
const tmpRoot = (label: string): string => {
  mkdirSync(join(process.cwd(), "tmp"), { recursive: true });
  const root = mkdtempSync(join(process.cwd(), `tmp/identity-v20-${label}-`));
  roots.push(root);
  return root;
};

const IDENTITY_DDL_TEXT = `CREATE TABLE IF NOT EXISTS workspace_identity (
  id TEXT PRIMARY KEY NOT NULL CHECK (id = 'default'),
  workspace_id TEXT NOT NULL,
  database_incarnation TEXT NOT NULL,
  backend TEXT NOT NULL DEFAULT 'sqlite',
  write_capability TEXT NOT NULL DEFAULT 'disabled',
  origin TEXT NOT NULL DEFAULT '',
  registered_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;
const IDENTITY_DDL = /CREATE TABLE IF NOT EXISTS workspace_identity \([\s\S]*?\n\);\n/;
const RECEIPT_DDL = /CREATE TABLE IF NOT EXISTS command_receipts \([\s\S]*?\n\);\n/;
const PACK_DDL = /CREATE TABLE IF NOT EXISTS verifier_packs [^\n]+\n/;
const PACK_INDEX_DDL = /CREATE INDEX IF NOT EXISTS idx_verifier_packs_scope [^\n]+\n/;

/** The identity as the maintenance line reads it back. */
const identity = (db: DB) => db.workspaceIdentity();

type IdentityRow = NonNullable<ReturnType<DB["workspaceIdentity"]>>;
type IdentityShape = { columns: Array<{ name: string; type: string; notnull: number; dflt: string | null; pk: number }>; sql: string };
function identityShape(db: DB): IdentityShape {
  return {
    columns: db.all("PRAGMA table_info(workspace_identity)").map((c: any) => ({ name: c.name, type: c.type, notnull: c.notnull, dflt: c.dflt_value, pk: c.pk })).sort((a: any, b: any) => a.name.localeCompare(b.name)),
    sql: String(db.get("SELECT sql AS s FROM sqlite_master WHERE type='table' AND name='workspace_identity'")?.s).replace(/\s+/g, " "),
  };
}

/** The rows that must survive an upgrade byte for byte: business rows and committed receipts.
 *  The migration ledger is NOT part of this, because an upgrade legitimately appends its own row. */
function fingerprint(db: DB | Sqlite.Database) {
  const all = (sql: string) => (db instanceof DB ? db.all(sql) : db.prepare(sql).all());
  return {
    projects: all("SELECT * FROM projects ORDER BY id"),
    claims: all("SELECT * FROM claims ORDER BY id"),
    receipts: all("SELECT * FROM command_receipts ORDER BY receipt_id"),
    ledger: all("SELECT version,applied_at,note FROM schema_migrations WHERE backend='sqlite' ORDER BY version"),
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type IdentityRow = NonNullable<ReturnType<DB["workspaceIdentity"]>>;
function expectDisabled(row: IdentityRow, origin: string) {
  expect(row).toMatchObject({ backend: "sqlite", write_capability: "disabled", origin });
  expect(row.workspace_id).toMatch(UUID);
  expect(row.database_incarnation).toMatch(UUID);
  expect(row.workspace_id).not.toBe(row.database_incarnation);
  expect(row.registered_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  expect(row.updated_at).toBe(row.registered_at);
}

/** A v19 workspace as master a36a2d26 leaves it: the full schema without the v20 identity table. */
function buildV19(file: string, withReceipts: boolean): Sqlite.Database {
  const native = new Sqlite(file);
  native.exec(SCHEMA_SQL.replace(IDENTITY_DDL, ""));
  native.pragma(`user_version=19`);
  native.prepare("INSERT INTO projects(id,name,question,inclusion,exclusion,status,created,updated) VALUES('p','kept','q','','','active','old','old')").run();
  native.prepare("INSERT INTO schema_migrations(backend,version,applied_at,note) VALUES('sqlite',19,'old','v19 (fixture)')").run();
  if (withReceipts) native.prepare("INSERT INTO command_receipts(workspace_id,database_incarnation,backend,project_id,namespace,operation,request_key,intent_schema_id,intent_sha256,canonical_intent,result_json,committed_at,contract_id,receipt_id) VALUES('ws-old','inc-old','sqlite','p','ns','artifact.append-derived/v1','k1','artifact.append-derived.intent','h','{}','{}','old','artifact.append-derived/v1','r-old')").run();
  return native;
}

describe("#289 C2 · schema v20 workspace identity migration", () => {
  it("keeps the test's own copy of the DDL identical to the one in SCHEMA_SQL", () => {
    // The rollback case replays this text by hand; if it drifted from the real DDL the case would
    // prove something other than what ships.
    expect(IDENTITY_DDL.test(SCHEMA_SQL)).toBe(true);
    expect(IDENTITY_DDL.exec(SCHEMA_SQL)![0]).toBe(IDENTITY_DDL_TEXT);
  });

  it("gives a fresh database its identity with the write capability off", () => {
    const file = join(tmpRoot("fresh"), "fresh.db");
    const db = new DB(file, { managed: true });
    try {
      expect(db.get("PRAGMA user_version")).toEqual({ user_version: SCHEMA_VERSION });
      expect(SCHEMA_VERSION).toBe(20);
      expect(db.get("SELECT COUNT(*) AS c FROM workspace_identity")).toEqual({ c: 1 });
      expectDisabled(identity(db)!, "schema-upgrade");
      expect(db.get("SELECT version,note FROM schema_migrations WHERE backend='sqlite' AND version=20")?.version).toBe(20);
    } finally { db.closeStrict(); }
  });

  it("upgrades a v19 workspace with committed receipts: identity appears, every existing row is untouched", () => {
    const file = join(tmpRoot("v19"), "workspace.db");
    let before: ReturnType<typeof fingerprint>;
    const native = buildV19(file, true);
    try {
      expect(native.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='workspace_identity'").all()).toEqual([]);
      before = fingerprint(native as unknown as DB);
      expect(before.receipts).toHaveLength(1);
    } finally { native.close(); }

    const db = new DB(file, { managed: true });
    try {
      expect(db.get("PRAGMA user_version")).toEqual({ user_version: SCHEMA_VERSION });
      expectDisabled(identity(db)!, "schema-upgrade");
      // Business rows and the committed receipt are exactly what they were, and every ledger row
      // written before the upgrade is still there untouched, in order, at the front of the ledger.
      const after = fingerprint(db);
      expect({ projects: after.projects, claims: after.claims, receipts: after.receipts }).toEqual({ projects: before.projects, claims: before.claims, receipts: before.receipts });
      expect(after.ledger.slice(0, before.ledger.length)).toEqual(before.ledger);
      // Exactly one row was appended: the v20 upgrade.
      expect(after.ledger.slice(before.ledger.length)).toHaveLength(1);
      expect(after.ledger.at(-1)?.version).toBe(20);
    } finally { db.closeStrict(); }
  });

  it("upgrades a v18 workspace in one open and reaches the same final structure as a fresh database", () => {
    const root = tmpRoot("v18");
    const upgradedFile = join(root, "upgraded.db"), freshFile = join(root, "fresh.db");
    const native = new Sqlite(upgradedFile);
    try {
      native.exec(SCHEMA_SQL.replace(IDENTITY_DDL, "").replace(PACK_DDL, "").replace(PACK_INDEX_DDL, ""));
      native.pragma("user_version=18");
      native.prepare("INSERT INTO projects(id,name,created,updated) VALUES('p18','kept18','old','old')").run();
    } finally { native.close(); }
    const fresh = new DB(freshFile, { managed: true });
    let expected: IdentityShape;
    try { expected = identityShape(fresh); } finally { fresh.closeStrict(); }

    const db = new DB(upgradedFile, { managed: true });
    try {
      expect(identityShape(db)).toEqual(expected);
      expect(db.get("SELECT id FROM projects WHERE id='p18'")).toEqual({ id: "p18" });
      expect(db.get("SELECT 1 AS hit FROM sqlite_master WHERE type='table' AND name='verifier_packs'")).toEqual({ hit: 1 });
      expectDisabled(identity(db)!, "schema-upgrade");
    } finally { db.closeStrict(); }
  });

  it("reopening and repeated upgrades keep the same identity and never duplicate the ledger row", () => {
    const file = join(tmpRoot("reopen"), "workspace.db");
    const native = buildV19(file, false);
    native.close();
    let first: NonNullable<ReturnType<typeof identity>>;
    for (let round = 0; round < 3; round++) {
      const db = new DB(file, { managed: true });
      try {
        const row = identity(db)!;
        if (round === 0) first = row; else expect(row).toEqual(first);
        expect(db.get("SELECT COUNT(*) AS c FROM workspace_identity")).toEqual({ c: 1 });
        expect(db.get("SELECT COUNT(*) AS c FROM schema_migrations WHERE backend='sqlite' AND version=20")).toEqual({ c: 1 });
      } finally { db.closeStrict(); }
    }
    // Replaying the full DDL against an already-current file must not re-key it either.
    const again = new DB(file, { managed: true });
    try { again.exec(SCHEMA_SQL); expect(identity(again)).toEqual(first); } finally { again.closeStrict(); }
  });

  // The dump-replay case lives in packages/ops/tools/tests/workspace-identity-dump.spec.ts: it drives the
  // real `db export` and replayDumpInto, which belong to ops/tools and must not be imported by core tests.

  it("rolls back a failed v20 migration and preserves the old receipt history", () => {
    const file = join(tmpRoot("fail"), "workspace.db");
    const native = buildV19(file, true);
    const before = fingerprint(native);
    native.exec("CREATE TRIGGER reject_v20 BEFORE INSERT ON schema_migrations WHEN NEW.version=20 BEGIN SELECT RAISE(ABORT,'test migration failure'); END");
    native.close();

    expect(() => new DB(file, { managed: true })).toThrow(/test migration failure/);
    const old = new Sqlite(file);
    try {
      expect(old.pragma("user_version", { simple: true })).toBe(19);
      expect(old.prepare("SELECT name FROM sqlite_master WHERE name='workspace_identity'").all()).toEqual([]);
      expect(fingerprint(old)).toEqual(before);
      expect(old.pragma("integrity_check", { simple: true })).toBe("ok");
      old.exec("DROP TRIGGER reject_v20");
    } finally { old.close(); }
    const reopened = new DB(file, { managed: true });
    try {
      expect(reopened.get("PRAGMA user_version")).toEqual({ user_version: SCHEMA_VERSION });
      expectDisabled(identity(reopened)!, "schema-upgrade");
      expect(reopened.all("SELECT * FROM command_receipts ORDER BY receipt_id")).toEqual(before.receipts);
    } finally { reopened.closeStrict(); }
  });
});
