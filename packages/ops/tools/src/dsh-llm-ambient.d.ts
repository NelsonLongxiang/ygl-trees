/**
 * Minimal ambient module stub for optional peer `@deepseek-ai/dsh-llm` (`0.2.2-rc.5`) (#237 / #334 §6).
 * Kept in-repo so `tsc` and `dsh-context.ts` module augmentation compile cleanly without installing
 * or vendoring the DSH rc package. Only members referenced by `ygl-context` are declared.
 */
declare module "@deepseek-ai/dsh-llm" {
  export interface ContextSnapshotSection {
    readonly name: string;
    readonly text: string;
  }

  export type ContextFormed =
    | { readonly form?: never }
    | { readonly form: "instructions" }
    | { readonly form: "catalog" }
    | { readonly form: "snapshot"; readonly sections: readonly ContextSnapshotSection[] }
    | { readonly form: "notice"; readonly summary: string }
    | { readonly form: "relay" }
    | { readonly form: "recall" };

  export interface MessageSourceMap {
    user: { readonly kind: "user" };
  }
}
