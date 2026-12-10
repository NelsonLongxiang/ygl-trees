/** #176 W2-S1: the PG mirror-gap path. A table the mirror does not carry must
 *  be recorded as absent (and the caller warns) while every other table is still
 *  materialized — no live PG needed: the query facade is injected. */
import { describe, it, expect } from "vitest";
import { DB } from "../../../core/database/src/db";
import { materializePgMirror } from "../src/db-cmds";

const TABLES = ["meta", "config", "projects", "trees", "nodes"];

/** A fake snapshot facade over a real in-memory SQLite, with one table dropped
 *  from the "mirror" side to simulate a schema the PG target does not carry. */
function fakeMirror(rowsFor: Record<string, Record<string, unknown>[]>, missing: string[]) {
  const seen: string[] = [];
  return {
    seen,
    q: {
      all: async (sql: string) => {
        const t = (/FROM\s+(\w+)/i.exec(sql) || [])[1] || "";
        seen.push(t);
        if (missing.includes(t)) throw new Error('relation "' + t + '" does not exist');
        return rowsFor[t] ?? [];
      },
    },
  };
}

describe("W2-S1: PG mirror gaps are recorded, not fatal", () => {
  it("a missing mirror table is reported as absent while the other tables are written", async () => {
    const mem = new DB(":memory:");
    try {
      const { q } = fakeMirror({
        meta: [{ key: "created", value: "2026-12-10T00:00:00.000Z" }],
        projects: [{ id: "p1", name: "p-one", question: "", status: "active", created: "2026-12-10T00:00:00.000Z", updated: "2026-12-10T00:00:00.000Z" }],
        nodes: [],
      }, ["config"]);
      const r = await materializePgMirror(q, mem, TABLES, new Set());
      expect(r.absent).toEqual(["config"]);
      expect(r.counts).toContain("config:absent");
      expect(r.gaps[0].table).toBe("config");
      // the rest of the dump still materialized
      expect(r.counts).toContain("meta:1");
      expect(r.counts).toContain("projects:1");
      expect(r.counts).toContain("nodes:0");
      expect((mem.all("SELECT value FROM meta WHERE key=?", ["created"]) as any[])[0].value).toBe("2026-12-10T00:00:00.000Z");
      expect((mem.all("SELECT name FROM projects", []) as any[])[0].name).toBe("p-one");
    } finally { mem.close(); }
  });
  it("--lean skips derived tables by name and never queries them", async () => {
    const mem = new DB(":memory:");
    try {
      const m = fakeMirror({}, []);
      const r = await materializePgMirror(m.q, mem, ["meta", "node_index"], new Set(["node_index"]));
      expect(r.counts).toContain("node_index:skipped");
      expect(m.seen).not.toContain("node_index");
    } finally { mem.close(); }
  });
});
