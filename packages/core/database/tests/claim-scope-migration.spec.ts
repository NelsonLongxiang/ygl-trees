import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import Sqlite from "better-sqlite3";
import { DB, SCHEMA_SQL, SCHEMA_VERSION } from "../src/db";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
describe("claims.scope schema16 migration", () => {
  it("adds a non-null empty grant to populated v15 data without changing claims or audit history", () => {
    mkdirSync(join(process.cwd(), "tmp"), { recursive: true }); const root = mkdtempSync(join(process.cwd(), "tmp/claim-scope-v15-")); roots.push(root);
    const file = join(root, "workspace.db"), native = new Sqlite(file);
    let before: unknown;
    try {
      const v15 = SCHEMA_SQL.replace(/CREATE TABLE IF NOT EXISTS claims \([\s\S]*?\n\);/, block => block.replace(/^.*\bscope\s+TEXT.*\n/gim, ""));
      native.exec(v15); native.pragma("user_version=15");
      expect(native.prepare("PRAGMA table_info(claims)").all().map((c: any) => c.name)).not.toContain("scope");
      native.prepare("INSERT INTO projects(id,name,created,updated) VALUES('p','p','old','old')").run();
      native.prepare("INSERT INTO claims(id,project_id,text,status,confidence,channel,content_hash,created,updated) VALUES('c','p','ruling','contested','A','review','hash','old','old')").run();
      native.prepare("INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload,level) VALUES('e','old','actor','claim.resolve','claim','c','original','warn')").run();
      before = { claims: native.prepare("SELECT * FROM claims").all(), events: native.prepare("SELECT * FROM events").all() };
    } finally { native.close(); }
    const db = new DB(file, { managed: true });
    try {
      expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(16); expect(db.get("PRAGMA user_version")).toEqual({ user_version: SCHEMA_VERSION });
      expect(db.all("PRAGMA table_info(claims)").find((c: any) => c.name === "scope")).toMatchObject({ type: "TEXT", notnull: 1, dflt_value: "''" });
      const { scope, ...claim } = db.get("SELECT * FROM claims WHERE id='c'") as any;
      expect(scope).toBe(""); expect({ claims: [claim], events: db.all("SELECT * FROM events") }).toEqual(before);
      expect(() => db.run("UPDATE claims SET scope=NULL WHERE id='c'")).toThrow(/NOT NULL/);
    } finally { db.closeStrict(); }
    const reopened = new DB(file, { managed: true });
    try { expect(reopened.get("SELECT scope FROM claims WHERE id='c'")).toEqual({ scope: "" }); expect(reopened.get("PRAGMA user_version")).toEqual({ user_version: SCHEMA_VERSION }); }
    finally { reopened.closeStrict(); }
  });
});

describe("command_receipts schema18 migration (v17 owned by #349, #205 S2)", () => {
  const RECEIPT_COLUMNS = ["workspace_id","database_incarnation","backend","project_id","namespace","operation","request_key","intent_schema_id","intent_sha256","canonical_intent","result_json","committed_at","contract_id","receipt_id"];
  const receiptShape = (db: DB) => ({
    columns: db.all("PRAGMA table_info(command_receipts)").map((c: any) => ({ name: c.name, type: c.type, notnull: c.notnull, pk: c.pk })).sort((a: any, b: any) => a.name.localeCompare(b.name)),
    indexes: db.all("PRAGMA index_list(command_receipts)").map((i: any) => ({ name: i.name, unique: i.unique, origin: i.origin })).sort((a: any, b: any) => a.name.localeCompare(b.name)),
    sql: String(db.get("SELECT sql AS s FROM sqlite_master WHERE type='table' AND name='command_receipts'")?.s).replace(/\s+/g, " "),
  });

  it("a v17 workspace without the receipt table reaches the same final structure as a fresh database", () => {
    mkdirSync(join(process.cwd(), "tmp"), { recursive: true });
    const root = mkdtempSync(join(process.cwd(), "tmp/receipt-v17-")); roots.push(root);
    const upgradedFile = join(root, "upgraded.db"), freshFile = join(root, "fresh.db");
    // Build what #349 leaves behind: full schema at user_version 17 and no command_receipts.
    const native = new Sqlite(upgradedFile);
    try {
      native.exec(SCHEMA_SQL.replace(/CREATE TABLE IF NOT EXISTS command_receipts \([\s\S]*?\n\);\n/, ""));
      expect(native.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='command_receipts'").all()).toEqual([]);
      native.pragma("user_version=17");
      native.prepare("INSERT INTO projects(id,name,question,inclusion,exclusion,status,created,updated) VALUES('p','kept','','','','active','old','old')").run();
      native.prepare("INSERT INTO schema_migrations(backend,version,applied_at,note) VALUES('sqlite',17,'old','v17 from #349 (fixture)')").run();
    } finally { native.close(); }
    const fresh = new DB(freshFile, { managed: true }); let expected: ReturnType<typeof receiptShape>;
    try { expected = receiptShape(fresh); } finally { fresh.closeStrict(); }
    expect(expected.columns.map((c: any) => c.name)).toEqual(RECEIPT_COLUMNS.slice().sort());
    const db = new DB(upgradedFile, { managed: true });
    try {
      expect(db.get("PRAGMA user_version")).toEqual({ user_version: SCHEMA_VERSION });
      // Final structure, not just the number: columns, nullability, key, unique index and DDL all match a fresh database.
      expect(receiptShape(db)).toEqual(expected);
      expect(expected.columns.filter((c: any) => c.pk).map((c: any) => c.name).sort()).toEqual(["backend","database_incarnation","namespace","operation","project_id","request_key","workspace_id"]);
      expect(expected.indexes.some((i: any) => i.unique && /receipt_id|autoindex/i.test(i.name))).toBe(true);
      // Pre-existing rows and the #349 ledger row survive the upgrade untouched.
      expect(db.get("SELECT id,name FROM projects WHERE id='p'")).toEqual({ id: "p", name: "kept" });
      expect(db.all("SELECT version,note FROM schema_migrations WHERE backend='sqlite' AND version=17")).toEqual([{ version: 17, note: "v17 from #349 (fixture)" }]);
      expect(db.all("SELECT version FROM schema_migrations WHERE backend='sqlite' AND version=?", [SCHEMA_VERSION]).length).toBe(1);
    } finally { db.closeStrict(); }
    // Reopening is idempotent: the table is created once and the ledger is not duplicated.
    const reopened = new DB(upgradedFile, { managed: true });
    try {
      expect(receiptShape(reopened)).toEqual(expected);
      expect(reopened.all("SELECT version FROM schema_migrations WHERE backend='sqlite' AND version=?", [SCHEMA_VERSION]).length).toBe(1);
    } finally { reopened.closeStrict(); }
  });

  it("replaying from a v16 workspace creates both #349 v17 tables and v18 command_receipts cleanly", () => {
    mkdirSync(join(process.cwd(), "tmp"), { recursive: true });
    const root = mkdtempSync(join(process.cwd(), "tmp/receipt-v16-")); roots.push(root);
    const file = join(root, "workspace.db"), native = new Sqlite(file);
    try {
      const preV17 = SCHEMA_SQL
        .replace(/CREATE TABLE IF NOT EXISTS command_receipts \([\s\S]*?\n\);\n/, "")
        .replace(/CREATE TABLE IF NOT EXISTS verifier_leases [^\n]+\n/, "")
        .replace(/CREATE TABLE IF NOT EXISTS verifier_op_receipts [^\n]+\n/, "")
        .replace(/CREATE INDEX IF NOT EXISTS idx_verifier_op_receipts_instance [^\n]+\n/, "");
      native.exec(preV17);
      native.pragma("user_version=16");
    } finally { native.close(); }
    const db = new DB(file, { managed: true });
    try {
      expect(db.get("PRAGMA user_version")).toEqual({ user_version: SCHEMA_VERSION });
      expect(db.all("SELECT version FROM schema_migrations WHERE backend='sqlite' AND version=?", [SCHEMA_VERSION]).map((r: any) => r.version)).toEqual([SCHEMA_VERSION]);
      expect(db.all("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('verifier_leases','verifier_op_receipts','command_receipts','verifier_packs')").map((r: any) => r.name).sort()).toEqual(["command_receipts", "verifier_leases", "verifier_op_receipts", "verifier_packs"]);
    } finally { db.closeStrict(); }
  });
});
