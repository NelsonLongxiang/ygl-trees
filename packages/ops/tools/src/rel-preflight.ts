/** Pure I/O-free reference parser and usage preflight for `rel` (#175 / #176 W1-L1). */
export const REL_TYPES = ["node", "claim", "evidence", "source", "query", "kb", "artifact", "task", "skill"] as const;
export const REL_TYPE_SET = new Set<string>(REL_TYPES);

export class RelError extends Error {
  constructor(public code: 1 | 2, message: string) { super(message); }
}

export function parseRefSyntax(ref: string): { type: string; ident: string } {
  const i = ref.indexOf(":");
  if (i < 1) throw new RelError(2, `bad reference '${ref}' — want <type>:<ref> where type ∈ ${REL_TYPES.join("|")}`);
  const type = ref.slice(0, i), ident = ref.slice(i + 1);
  if (!REL_TYPE_SET.has(type)) throw new RelError(2, `unknown reference type '${type}' — want ${REL_TYPES.join("|")}`);
  if (!ident.trim()) throw new RelError(2, `bad reference '${ref}' — missing id after '${type}:'`);
  return { type, ident };
}

export const isPgRelWrite = (a: string | undefined, f?: Record<string, any>): boolean =>
  a === "add" || a === "rm" || (a === "prune" && f?.["dry-run"] !== true && f?.dry !== true);

export function relPreflight(action: string, rest: string[], flags: Record<string, any> = {}): string | null {
  const a = action || "", u = (s: string) => `usage: rel ${s}`;
  const badRel = () => flags.rel !== undefined && (typeof flags.rel !== "string" || !flags.rel.trim()) ? "--rel needs a non-empty relation type" : null;
  if (a === "add" || a === "rm") {
    if (rest.length < 2) return u(`${a} <type>:<ref> <type>:<ref> [--rel <type>]`);
    try { parseRefSyntax(rest[0]); parseRefSyntax(rest[1]); } catch (e: any) { return e.message; }
    return badRel();
  }
  if (a === "list" || a === "") {
    if (rest.length) return u("list [--src <type>:<ref>] [--dst <type>:<ref>] [--rel <type>]");
    for (const k of ["src", "dst"]) if (flags[k] !== undefined) {
      if (typeof flags[k] !== "string" || !flags[k].trim()) return `--${k} needs a <type>:<ref> value`;
      try { parseRefSyntax(flags[k]); } catch (e: any) { return e.message; }
    }
    return badRel();
  }
  if (a === "prune") {
    if (rest.length) return u("prune [--dry-run]");
    for (const k of ["dry-run", "dry"]) if (flags[k] !== undefined && typeof flags[k] !== "boolean") return `--${k} takes no value`;
    return null;
  }
  return u("[add|rm|list|prune] ...  (see ygl-trees help)");
}
