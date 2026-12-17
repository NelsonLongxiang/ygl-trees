/** library 命令壳：#275 市场经验库只读出口。解析参数 → library.ts → 输出。 */
import type { Env } from "../../../core/database/src/types";
import { pgFailure, PgCapabilityError } from "../../../core/database/src/pg-workspace";
import { emitJson, ok, bad } from "../../../core/text/src/fmt";
import { LIBRARY_LIST_USAGE } from "./library-usage";
import { LIBRARY_KINDS, libraryList, libraryShow, type LibraryKind } from "./library";

export async function run(env: Env, action: string, rest: string[], args: any): Promise<number> {
  const ctx = env.ctx;
  try {
    if (action === "list") {
      if (args.flags.scope === true) { bad(ctx, "--scope needs a value"); return 2; }
      const kind = String(args.flags.kind || rest[0] || "");
      if (!LIBRARY_KINDS.includes(kind as LibraryKind)) {
        bad(ctx, "usage: " + LIBRARY_LIST_USAGE);
        return 2;
      }
      const options: Parameters<typeof libraryList>[1] = { kind: kind as LibraryKind, project: args.flags.project };
      for (const key of ["limit", "cursor", "since", "scope"] as const) {
        if (args.flags[key] !== undefined) options[key] = String(args.flags[key]);
      }
      const page = await libraryList(env, options);
      if (ctx.json) { emitJson(ctx, page, 2); return 0; }
      ok(ctx, `${page.items.length} item(s), total ${page.total}${page.next_cursor ? ", more pages" : ""}`);
      for (const it of page.items) out(ctx, `  [${it.kind}] ${it.id}  ${it.title}`);
      return 0;
    }
    if (action === "show") {
      const kind = String(rest[0] || ""); const id = String(rest.slice(1).join(" ") || "");
      if (!LIBRARY_KINDS.includes(kind as LibraryKind) || !id) {
        bad(ctx, `usage: library show <${LIBRARY_KINDS.join("|")}> <id|title>`);
        return 2;
      }
      const row = await libraryShow(env, kind as LibraryKind, id);
      if (ctx.json) { emitJson(ctx, row, 2); return 0; }
      ok(ctx, `[${row.kind}] ${row.id}  ${String(row.title || "")}`);
      return 0;
    }
    bad(ctx, `usage: ${LIBRARY_LIST_USAGE} | library show <kind> <id>`);
    return 2;
  } catch (e: any) {
    if (e && typeof e.rc === "number") { bad(ctx, e.message); return e.rc; }
    if (env.pgUrl) {
      bad(ctx, e instanceof PgCapabilityError ? e.message : pgFailure());
      return 1;
    }
    throw e;
  }
}
function out(ctx: any, line: string): void { console.log(line); }