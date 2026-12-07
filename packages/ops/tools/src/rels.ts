/** Relation fabric (R9 + #176 W1-L1 PG parity). */
import { workspaceOrm } from "../../../core/database/src/orm-access";
import { Env } from "../../../core/database/src/types";
import { emitJson, ok, bad, out, head, table, paint, C } from "../../../core/text/src/fmt";
import { nowIso, shortId } from "../../../core/text/src/text";
import { ormDialect } from "../../../core/database/src/orm";
import { pgFailure } from "../../../core/database/src/pg-workspace";
import { resolveTree, sessionChain } from "../../../core/database/src/selection";
import { kbSupersedeGuard } from "../../../research/pipeline/src/writes";
import { REL_TYPES, REL_TYPE_SET, RelError, parseRefSyntax, relPreflight } from "./rel-preflight";

export { REL_TYPES, RelError, relPreflight };

export interface SqlRunner { query(sql: string, params?: any[]): Promise<any>; }

export function toDialectSql(sql: string, isPg: boolean): string {
  if (!isPg) return sql;
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

const qRows = (r: SqlRunner, isPg: boolean, sql: string, p: any[] = []): Promise<any[]> =>
  r.query(toDialectSql(sql, isPg), p) as Promise<any[]>;

const NODE_SQL = "SELECT n.id,n.key,n.name FROM nodes n JOIN trees t ON t.id=n.tree_id WHERE (t.name=? OR t.id=?) AND (n.key=? OR n.id=?)";
const REL_W = "src_type=? AND src_id=? AND dst_type=? AND dst_id=? AND rel=?";
const CLAIM_SUP = "SELECT dst_id FROM relations WHERE src_type='claim' AND src_id=? AND dst_type='claim' AND rel='superseded-by'";
const ORPHAN_Q = "SELECT id,src_type,src_id,dst_type,dst_id,rel,created FROM relations ORDER BY created";
const INS_REL = "INSERT INTO relations(id,src_type,src_id,dst_type,dst_id,rel,weight,created) VALUES(?,?,?,?,?,?,1,?)";
const noTreeMsg = (k: string) => `no current tree — qualify as node:<tree>/${k} or run 'ygl-trees tree use <name>' first`;
const noNodeMsg = (id: string, tn: string | null, cur: string, k: string) =>
  `node not found: ${id}${tn ? "" : ` (searched current tree '${cur}' — qualify as node:<tree>/${k} for another tree)`}`;

// [table, idCol, dispCol, slice, label, extraWhere, matchTitle]
const REF_DEF: Record<string, [string, string, string, number, string, string, boolean]> = {
  claim: ["claims", "id", "text", 60, "claim", "", false],
  evidence: ["evidence", "id", "quote", 60, "evidence", "", false],
  source: ["sources", "id", "title", 0, "source", "", false],
  query: ["queries", "id", "text", 60, "query", "", false],
  kb: ["kb_notes", "id", "title", 0, "kb note", "", true],
  artifact: ["artifacts", "id", "title", 0, "artifact", "", true],
  task: ["artifacts", "id", "title", 0, "task", "kind='task' AND ", true],
  skill: ["skills", "name", "name", 0, "skill", "", false],
};

const refSql = (t: string, ident: string): [string, any[], (typeof REF_DEF)[string]] => {
  const d = REF_DEF[t];
  const cond = d[6] ? `(${d[1]}=? OR ${d[2]}=?)` : `${d[1]}=?`;
  return [`SELECT ${d[1]},${d[2]} FROM ${d[0]} WHERE ${d[5]}${cond} LIMIT 1`, d[6] ? [ident, ident] : [ident], d];
};

const fmtRow = (d: (typeof REF_DEF)[string], row: any) => {
  const raw = String(row[d[2]]);
  return { id: String(row[d[1]]), display: d[3] ? raw.slice(0, d[3]) : raw };
};

const splitNode = (ident: string): [string | null, string] => {
  const s = ident.indexOf("/");
  return s >= 0 ? [ident.slice(0, s), ident.slice(s + 1)] : [null, ident];
};

const fmtNode = (rows: any[], ident: string, tn: string | null, cur: string, k: string) => {
  if (!rows.length) throw new RelError(1, noNodeMsg(ident, tn, cur, k));
  return { id: String(rows[0].id), display: String(rows[0].name || rows[0].key) };
};

function resolveSync(db: any, type: string, ident: string): { id: string; display: string } {
  if (type === "node") {
    const [tn, key] = splitNode(ident), cur = tn || resolveTree(db).name || "";
    if (!cur) throw new RelError(1, noTreeMsg(key));
    return fmtNode(db.all(NODE_SQL, [cur, cur, key, key]), ident, tn, cur, key);
  }
  const [sql, params, d] = refSql(type, ident), r = db.get(sql, params);
  if (!r) throw new RelError(1, `${d[4]} not found: ${ident}`);
  return fmtRow(d, r);
}

export const resolveRef = (env: Env, ref: string) => {
  const { type, ident } = parseRefSyntax(ref);
  return { type, ...resolveSync(env.db, type, ident) };
};

export const resolveId = (env: Env, type: string, id: string): string => {
  if (!REL_TYPE_SET.has(type)) return id;
  try { return resolveSync(env.db, type, id).display; } catch { return id; }
};

async function curTreeAsync(r: SqlRunner, isPg: boolean): Promise<string> {
  if (process.env.YGL_TREE) return process.env.YGL_TREE;
  const ks = isPg ? sessionChain("current_tree") : [...sessionChain("current_tree"), "current_tree"];
  for (const k of ks) {
    const s = await qRows(r, isPg, "SELECT value FROM meta WHERE key=? LIMIT 1", [k]);
    if (s[0]?.value) return String(s[0].value);
  }
  const c = await qRows(r, isPg, "SELECT COUNT(*) AS n FROM trees");
  return Number(c[0]?.n ?? 0) === 1 ? String((await qRows(r, isPg, "SELECT name FROM trees LIMIT 1"))[0]?.name || "") : "";
}

export async function resolveRefAsync(r: SqlRunner, isPg: boolean, ref: string): Promise<{ type: string; id: string; display: string }> {
  const { type, ident } = parseRefSyntax(ref);
  if (type === "node") {
    const [tn, key] = splitNode(ident), cur = tn || (await curTreeAsync(r, isPg));
    if (!cur) throw new RelError(1, noTreeMsg(key));
    return { type, ...fmtNode(await qRows(r, isPg, NODE_SQL, [cur, cur, key, key]), ident, tn, cur, key) };
  }
  const [sql, params, d] = refSql(type, ident), rows = await qRows(r, isPg, sql, params);
  if (!rows.length) throw new RelError(1, `${d[4]} not found: ${ident}`);
  return { type, ...fmtRow(d, rows[0]) };
}

export async function resolveIdAsync(r: SqlRunner, isPg: boolean, type: string, id: string): Promise<string> {
  if (!REL_TYPE_SET.has(type)) return id;
  try {
    if (type === "node") {
      const rows = await qRows(r, isPg, "SELECT key,name FROM nodes WHERE id=? LIMIT 1", [id]);
      return rows.length ? String(rows[0].name || rows[0].key) : id;
    }
    return (await resolveRefAsync(r, isPg, `${type}:${id}`)).display;
  } catch { return id; }
}

// ── transactional write service ──

export async function relAdd(env: Env, srcRef: string, dstRef: string, rel = "related"): Promise<{ row: any; duplicate: boolean }> {
  const ds = await workspaceOrm(env);
  const isPg = Boolean(env.pgUrl) || ormDialect(ds) === "postgres";
  return ds.transaction(async (mgr: any) => {
    const src = await resolveRefAsync(mgr, isPg, srcRef);
    const dst = await resolveRefAsync(mgr, isPg, dstRef);
    const keyP = [src.type, src.id, dst.type, dst.id, rel];
    const ex = await qRows(mgr, isPg, `SELECT * FROM relations WHERE ${REL_W}`, keyP);
    if (ex.length) return { row: ex[0], duplicate: true };
    if (rel === "superseded-by" && src.type === "claim" && dst.type === "claim") {
      if (isPg) await qRows(mgr, true, "SELECT pg_advisory_xact_lock(hashtext(?))", ["ygl:rel:superseded-by:claim"]);
      const rows = (await qRows(mgr, isPg, "SELECT id,project_id FROM claims WHERE id IN (?,?)", [src.id, dst.id])) as Array<{ id: string; project_id: string }>;
      const byId = new Map(rows.map((r) => [String(r.id), String(r.project_id)]));
      const sp = byId.get(String(src.id)), dp = byId.get(String(dst.id));
      if (sp && dp && sp !== dp) throw new RelError(2, `superseded-by crosses projects: claim ${src.id} (project ${sp}) → claim ${dst.id} (project ${dp}) — a replacement must stay inside one project`);
      const dup = await qRows(mgr, isPg, `${CLAIM_SUP} AND dst_id<>?`, [src.id, dst.id]);
      if (dup.length) throw new RelError(2, `claim ${src.id} already has a superseded-by to ${dup[0].dst_id} — one replacement per claim (rm it first with: ygl-trees rel rm claim:${src.id} claim:${dup[0].dst_id} --rel superseded-by)`);
      const seen = new Set<string>(), q = [String(dst.id)];
      while (q.length) {
        const cur = q.shift()!;
        if (cur === String(src.id)) throw new RelError(2, `superseded-by would close a cycle: claim ${src.id} → ${dst.id} reaches ${src.id} through the replacement chain`);
        if (seen.has(cur)) continue;
        seen.add(cur);
        for (const n of await qRows(mgr, isPg, CLAIM_SUP, [cur])) q.push(String(n.dst_id));
      }
    }
    if (rel === "superseded-by" && src.type === "kb" && dst.type === "kb") {
      if (isPg) await qRows(mgr, true, "SELECT pg_advisory_xact_lock(hashtext(?))", ["ygl:rel:superseded-by:kb"]);
      try { await kbSupersedeGuard(mgr, String(src.id), String(dst.id)); }
      catch (e: any) { throw new RelError(e?.rc === 1 ? 1 : 2, e?.message || String(e)); }
    }
    if (rel === "deprecated" && src.type === "kb" && dst.type === "kb" && String(src.id) !== String(dst.id)) {
      throw new RelError(2, `deprecated is a self-relation (kb:<id> → kb:<id>): to retire note ${src.id} use \`ygl-trees kb deprecate ${src.id} --reason "<why>"\``);
    }
    const id = shortId(["rel", src.id, dst.id, rel], 10), ts = nowIso();
    const insP = [id, ...keyP, ts];
    let row: any = { id, src_type: src.type, src_id: src.id, dst_type: dst.type, dst_id: dst.id, rel, weight: 1, created: ts };
    if (isPg) {
      const ins = await qRows(mgr, true, `${INS_REL} ON CONFLICT (src_type,src_id,dst_type,dst_id,rel) DO NOTHING RETURNING *`, insP);
      if (!ins.length) return { row: (await qRows(mgr, true, `SELECT * FROM relations WHERE ${REL_W}`, keyP))[0], duplicate: true };
      row = ins[0];
    } else await qRows(mgr, false, INS_REL, insP);
    await qRows(mgr, isPg, "INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload) VALUES(?,?,?,?,?,?,?)", [
      shortId(["ev", "rel.add", id], 12), ts, "cli", "rel.add", "relation", id,
      JSON.stringify({ src: `${src.type}:${src.id}`, dst: `${dst.type}:${dst.id}`, rel }),
    ]);
    return { row, duplicate: false };
  });
}

export async function relRm(env: Env, srcRef: string, dstRef: string, rel = "related"): Promise<void> {
  const ds = await workspaceOrm(env);
  const isPg = Boolean(env.pgUrl) || ormDialect(ds) === "postgres";
  await ds.transaction(async (mgr: any) => {
    const src = await resolveRefAsync(mgr, isPg, srcRef);
    const dst = await resolveRefAsync(mgr, isPg, dstRef);
    const keyP = [src.type, src.id, dst.type, dst.id, rel];
    if (!(await qRows(mgr, isPg, `SELECT id FROM relations WHERE ${REL_W}`, keyP)).length) {
      throw new RelError(1, `relation not found: ${srcRef} → ${dstRef} (${rel})`);
    }
    await qRows(mgr, isPg, `DELETE FROM relations WHERE ${REL_W}`, keyP);
  });
}

const existsSql = (type: string): string | null => {
  if (type === "node") return "SELECT 1 AS hit FROM nodes WHERE id=?";
  const d = REF_DEF[type];
  return d ? `SELECT 1 AS hit FROM ${d[0]} WHERE ${d[5]}${d[1]}=?` : null;
};

export const relationEndExists = (db: any, type: string, id: string): boolean => {
  const sql = existsSql(type);
  return sql ? !!db.get(sql, [id]) : true;
};

const endExistsAsync = async (r: SqlRunner, isPg: boolean, type: string, id: string): Promise<boolean> => {
  const sql = existsSql(type);
  return sql ? (await qRows(r, isPg, sql, [id])).length > 0 : true;
};

const PROJ_TBL: Record<string, string> = { claim: "claims", evidence: "evidence", source: "sources", query: "queries", artifact: "artifacts", task: "artifacts" };
const projectSql = (t: string): string | null =>
  t === "node" ? "SELECT p.name FROM nodes n JOIN trees t ON t.id=n.tree_id JOIN projects p ON p.id=t.project_id WHERE n.id=?"
  : PROJ_TBL[t] ? `SELECT p.name FROM ${PROJ_TBL[t]} x JOIN projects p ON p.id=x.project_id WHERE x.id=?${t === "task" ? " AND x.kind='task'" : ""}`
  : null;

export function projectNameOf(db: any, type: string, id: string): string | null {
  const sql = projectSql(type);
  const row = sql ? (db.get(sql, [id]) as any) : null;
  return row?.name ? String(row.name) : null;
}

export async function projectNameOfAsync(r: SqlRunner, isPg: boolean, type: string, id: string): Promise<string | null> {
  const sql = projectSql(type);
  if (!sql) return null;
  const rows = await qRows(r, isPg, sql, [id]);
  return rows[0]?.name ? String(rows[0].name) : null;
}

export const orphanRelations = (env: Env): any[] =>
  (env.db.all(ORPHAN_Q) as any[]).filter((r) => !relationEndExists(env.db, r.src_type, r.src_id) || !relationEndExists(env.db, r.dst_type, r.dst_id));

export async function orphanRelationsAsync(r: SqlRunner, isPg: boolean): Promise<any[]> {
  const outList: any[] = [];
  for (const row of await qRows(r, isPg, `${ORPHAN_Q},id`)) {
    if (!(await endExistsAsync(r, isPg, row.src_type, row.src_id)) || !(await endExistsAsync(r, isPg, row.dst_type, row.dst_id))) outList.push(row);
  }
  return outList;
}

// ── CLI ──

export function run(env: Env, action: string, rest: string[], args: any): number | Promise<number> {
  const { ctx } = env;
  const isPg = Boolean(env.pgUrl);
  const handleError = (e: any): number => {
    if (e instanceof RelError) { bad(ctx, e.message); return e.code; }
    if (isPg) { bad(ctx, pgFailure()); return 1; }
    throw e;
  };

  if (action === "add" || action === "rm") {
    const [a, b] = rest;
    if (!a || !b) { bad(ctx, `usage: rel ${action} <type>:<ref> <type>:<ref> [--rel <type>]`); return 2; }
    const rel = String(args.flags.rel || "related");
    return (async () => {
      try {
        if (action === "rm") {
          await relRm(env, a, b, rel);
          if (ctx.json) emitJson(ctx, { removed: `${a} -${rel}-> ${b}` });
          else ok(ctx, `unlinked: ${a} (${rel}) ${b}`);
          return 0;
        }
        const r = await relAdd(env, a, b, rel);
        const ds = isPg ? await workspaceOrm(env) : null;
        const pOf = (t: string, id: string) => ds ? projectNameOfAsync(ds, true, t, id) : Promise.resolve(projectNameOf(env.db, t, id));
        const srcP = await pOf(r.row.src_type, r.row.src_id), dstP = await pOf(r.row.dst_type, r.row.dst_id);
        const xp = srcP && dstP && srcP !== dstP ? { src: srcP, dst: dstP } : null;
        if (ctx.json) {
          emitJson(ctx, { id: r.row.id, src: `${r.row.src_type}:${r.row.src_id}`, dst: `${r.row.dst_type}:${r.row.dst_id}`, rel: r.row.rel, duplicate: r.duplicate, ...(xp ? { cross_project: xp } : {}) });
          return 0;
        }
        if (r.duplicate) out(ctx, paint(C.yellow, `  ⚠ duplicate: ${a} ${rel} ${b} (already linked)`, ctx.color));
        else ok(ctx, `linked: ${a} ${paint(C.dim, `—${rel}→`, ctx.color)} ${b}`);
        if (xp) out(ctx, paint(C.yellow, `  跨项目：${a} 属 '${xp.src}'，${b} 属 '${xp.dst}'（实体 project 字段是判定口径）`, ctx.color));
        return 0;
      } catch (e: any) { return handleError(e); }
    })();
  }

  if (action === "list" || action === "") {
    return (async () => {
      try {
        const ds = await workspaceOrm(env);
        const params: any[] = [];
        let where = "1=1";
        const srcF = String(args.flags.src || ""), dstF = String(args.flags.dst || ""), relF = String(args.flags.rel || "");
        if (srcF) { const s = await resolveRefAsync(ds, isPg, srcF); where += " AND src_type=? AND src_id=?"; params.push(s.type, s.id); }
        if (dstF) { const d = await resolveRefAsync(ds, isPg, dstF); where += " AND dst_type=? AND dst_id=?"; params.push(d.type, d.id); }
        if (relF) { where += " AND rel=?"; params.push(relF); }
        const rows = await qRows(ds, isPg, `SELECT * FROM relations WHERE ${where} ORDER BY ${isPg ? "created DESC,id DESC" : "rowid DESC"} LIMIT 200`, params);
        const outRows = [];
        for (const r of rows) {
          outRows.push({
            src: `${r.src_type}:${r.src_id}`, dst: `${r.dst_type}:${r.dst_id}`, rel: r.rel,
            src_display: await resolveIdAsync(ds, isPg, r.src_type, r.src_id),
            dst_display: await resolveIdAsync(ds, isPg, r.dst_type, r.dst_id),
          });
        }
        if (ctx.json) { emitJson(ctx, outRows, 2); return 0; }
        head(ctx, `Relations (${outRows.length})`);
        table(ctx, outRows, ["src", "rel", "dst"], ["src_display", "rel", "dst_display"]);
        return 0;
      } catch (e: any) { return handleError(e); }
    })();
  }

  if (action === "prune") {
    const dry = !!args.flags["dry-run"] || args.flags.dry === true;
    return (async () => {
      try {
        const ds = await workspaceOrm(env);
        const dangling = dry
          ? await orphanRelationsAsync(ds, isPg)
          : await ds.transaction(async (mgr: any) => {
              const found = await orphanRelationsAsync(mgr, isPg);
              if (!found.length) return [];
              for (const r of found) await qRows(mgr, isPg, "DELETE FROM relations WHERE id=?", [r.id]);
              await qRows(mgr, isPg, "INSERT INTO events(id,ts,actor,kind,entity,entity_id,payload,level) VALUES(?,?,?,?,?,?,?,?)", [
                shortId(["rel.prune"], 12), nowIso(), "cli", "rel.prune", "relation", "", JSON.stringify({ pruned: found.length }), "info",
              ]);
              return found;
            });
        if (!dangling.length) {
          if (ctx.json) emitJson(ctx, { pruned: 0, dry_run: dry, rows: [] }, 2);
          else ok(ctx, "no orphan relations");
          return 0;
        }
        if (ctx.json) { emitJson(ctx, { pruned: dry ? 0 : dangling.length, dry_run: dry, rows: dangling }, 2); return 0; }
        if (dry) head(ctx, `Would prune ${dangling.length} orphan relation(s)`);
        else ok(ctx, `pruned ${dangling.length} orphan relation(s)`);
        table(ctx, dangling.map((r: any) => ({ src: `${r.src_type}:${r.src_id}`, rel: r.rel, dst: `${r.dst_type}:${r.dst_id}` })), ["src", "rel", "dst"], ["src", "rel", "dst"]);
        return 0;
      } catch (e: any) { return handleError(e); }
    })();
  }

  bad(ctx, "usage: rel [add|rm|list|prune] ...  (see ygl-trees help)");
  return 2;
}
