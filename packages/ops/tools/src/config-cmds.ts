/** config group — user-tunable settings (schema v6, src/config.ts registry).
 *  meta = runtime state the tool writes; config = what the user tunes. */
import { Env } from "../../../core/database/src/types";
import { pgOrm } from "../../../core/database/src/orm-access";
import { pgFailure } from "../../../core/database/src/pg-workspace";
import { emitJson, bad, head, table, ack } from "../../../core/text/src/fmt";
import { configAll, configGet, configPg, configReset, configSet, displayValue } from "./config";

export async function run(env: Env, action: string, rest: string[], _args: any): Promise<number> {
  const { ctx, db, pgUrl } = env;
  const usageProblem = configPg.preflight(action, rest);
  if (usageProblem) { bad(ctx, usageProblem); return 2; }

  try {
    const ds = pgUrl ? await pgOrm(env) : null;
    switch (action) {
      case "list":
      case "": {
        const rows = ds ? await configPg.all(ds) : configAll(db);
        if (ctx.json) { emitJson(ctx, rows, 2); return 0; }
        head(ctx, `Config (${rows.length} keys)`);
        const cols = ["key", "value", "type", "来源", "note"];
        table(
          ctx,
          rows.map((r) => ({ key: r.key, value: r.value, type: r.type, 来源: r.is_default ? "default" : "user", note: r.note })),
          cols,
          cols
        );
        return 0;
      }
      case "get": {
        const shown = displayValue(rest[0], ds ? await configPg.get(ds, rest[0]) : configGet(db, rest[0])); // #150: secrets masked
        ack(ctx, { key: rest[0], value: shown }, `${rest[0]} = ${shown}`);
        return 0;
      }
      case "set": {
        const val = rest.slice(1).join(" ");
        const r = ds ? await configPg.set(ds, rest[0], val) : configSet(db, rest[0], val);
        ack(ctx, r, `${r.key} = ${r.value}`);
        return 0;
      }
      case "reset": {
        const r = ds ? await configPg.reset(ds, rest[0]) : configReset(db, rest[0]);
        ack(ctx, { ...r, reset: true }, `${r.key} reset → ${r.value}`);
        return 0;
      }
    }
    return 2;
  } catch (e: any) {
    if (pgUrl) { bad(ctx, pgFailure()); return 1; }
    bad(ctx, e?.message || String(e));
    return 2;
  }
}
