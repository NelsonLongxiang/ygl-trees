/**
 * #205 S4 (Slice 3–4): DB-backed verifier pack registry CLI (`verify pack register|list|show|resolve|retire`).
 *
 * Kept separate from `verify-pack.ts` so DB-free `verify pack lint|inspect|discover` never loads
 * ORM/pipeline modules. Works identically on SQLite and Central PG (Schema v19 `verifier_packs`).
 */
import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { workspaceOrm } from "../../../core/database/src/orm-access";
import type { Env } from "../../../core/database/src/types";
import { bad, C, emitJson, head, out, paint, table } from "../../../core/text/src/fmt";
import type { SigningKeyTable } from "../../../verify/core/src/signature";
import {
  VerifierPackError,
  verifierPackList,
  verifierPackRegister,
  verifierPackResolve,
  verifierPackRetire,
  verifierPackShow,
  type VerifierPackSignatureStatus,
  type VerifierPackState,
} from "../../../research/pipeline/src/verifier-packs";
import {
  lintPackPath,
  loadSigningKeyTable,
  manifestDigest,
  packPreflight,
  parseExpectSpecFlags,
  parsePackRef,
  parseTagFilter,
} from "./verify-pack";

const list = (v: unknown): unknown[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

/** #205 S4 Slice 3–4: DB-backed pack registry CLI (`verify pack register|list|show|resolve|retire`, SQLite + Central PG). */
export async function runPackRegistry(env: Env, rest: string[], flags: Record<string, any>): Promise<number> {
  const { ctx } = env;
  const usage = packPreflight(rest, flags);
  if (usage) { bad(ctx, usage); return 2; }

  const fail = (e: any): number => {
    if (e instanceof VerifierPackError) {
      if (ctx.json) emitJson(ctx, { error: e.message, reason: e.reason });
      else bad(ctx, e.message);
      return e.rc;
    }
    bad(ctx, e?.message || String(e));
    return 1;
  };

  const sub = rest[0];
  try {
    if (sub === "register") {
      let keyTable: SigningKeyTable | null = null;
      if (flags.keys) {
        try { keyTable = loadSigningKeyTable(String(flags.keys).trim()); }
        catch (e: any) { bad(ctx, `signing key table error: ${e?.message || e}`); return 1; }
      }
      const allowUnsigned = flags["allow-unsigned"] === true;
      const lint = lintPackPath(rest[1], { keyTable, requireSigned: !allowUnsigned });
      if (!lint.ok) {
        let rc: 1 | 2 = 1;
        let reason = "invalid";
        if (lint.signature_status === "unsigned" && !allowUnsigned) {
          rc = 2;
          reason = "unsigned";
        } else if (lint.signature_status === "invalid") {
          rc = 2;
          reason = lint.problems.some((p) => /retired|not in|key table|inconsistency/i.test(p)) ? "untrusted" : "invalid_signature";
        }
        const msg = `pack lint failed (${lint.problems.length} problem(s)): ${lint.problems.join("; ")}`;
        if (ctx.json) emitJson(ctx, { error: msg, reason, problems: lint.problems, lint }, 2);
        else bad(ctx, msg);
        return rc;
      }
      const raw = JSON.parse(readFileSync(lint.manifest_path, "utf8"));
      const { canonical, sha256 } = manifestDigest(raw);
      const specs = (raw.specs as Array<Record<string, any>>).map((s) => ({
        name: String(s.name).trim(),
        spec_id: String(s.spec_id).trim(),
        spec_version: Number(s.spec_version),
        sha256: String(s.sha256).trim().toLowerCase(),
        ...(s.requires !== undefined ? { requires: s.requires } : {}),
      }));
      const ds = await workspaceOrm(env);
      const r = await verifierPackRegister(
        ds,
        {
          name: lint.pack,
          version: lint.version,
          manifest_sha256: sha256,
          engine: lint.engine,
          contract_version: lint.contract_version,
          tags: raw.tags,
          specs,
          canonical_manifest: canonical,
          signing_scheme: raw.signature?.signing_scheme,
          signing_key_id: raw.signature?.key_id,
          signature: raw.signature?.signature,
          note: typeof flags.note === "string" ? flags.note.trim() : "",
        },
        { key_table: keyTable, allow_unsigned: allowUnsigned }
      );
      if (ctx.json) emitJson(ctx, r.dup ? { ...r.row, duplicate: true } : r.row, 2);
      else if (r.dup) out(ctx, paint(C.yellow, `  ⚠ duplicate: ${r.row.name}@${r.row.version} already registered (sha=${r.row.manifest_sha256.slice(0, 12)})`, ctx.color));
      else out(ctx, `  ✓ verifier pack registered: ${r.row.name}@${r.row.version}  scope=${r.row.scope}  sig=${r.row.signature_status}  sha=${r.row.manifest_sha256.slice(0, 12)}`);
      return 0;
    }

    if (sub === "list") {
      const ds = await workspaceOrm(env);
      const tags = list(flags.tag).map((t) => parseTagFilter(String(t)) as { axis: "domain" | "business" | "mode"; value: string });
      const rows = (await verifierPackList(ds, {
        scope: typeof flags.scope === "string" ? flags.scope.trim() : undefined,
        state: typeof flags.state === "string" ? (flags.state.trim() as VerifierPackState) : undefined,
        signature_status: typeof flags["signature-status"] === "string" ? (flags["signature-status"].trim() as VerifierPackSignatureStatus) : undefined,
      })).filter((r) => tags.every((tf) => (r.tags[tf.axis] as readonly string[]).includes(tf.value)));
      if (ctx.json) { emitJson(ctx, rows, 2); return 0; }
      head(ctx, `Verifier packs registered (${rows.length})`);
      if (rows.length) {
        table(ctx, rows.map((r) => ({
          id: r.id,
          pack_ref: `${r.name}@${r.version}`,
          scope: r.scope,
          state: r.state,
          sig: r.signature_status,
          modes: r.tags.mode.join(","),
          sha: r.manifest_sha256.slice(0, 12),
        })), ["id", "pack", "scope", "state", "sig", "modes", "sha"], ["id", "pack_ref", "scope", "state", "sig", "modes", "sha"]);
      } else out(ctx, "  · no registered packs found");
      return 0;
    }

    if (sub === "show") {
      const ref = parsePackRef(rest[1]) as { name: string; version: string };
      const ds = await workspaceOrm(env);
      const row = await verifierPackShow(ds, ref);
      if (!row) {
        if (ctx.json) emitJson(ctx, { error: `verifier pack not found: ${ref.name}@${ref.version}`, reason: "not_registered" });
        else bad(ctx, `verifier pack not found: ${ref.name}@${ref.version}`);
        return 1;
      }
      if (ctx.json) { emitJson(ctx, row, 2); return 0; }
      for (const [k, v] of Object.entries(row)) {
        out(ctx, `  ${k.padEnd(18)} ${typeof v === "object" && v !== null ? JSON.stringify(v) : String(v || "—")}`);
      }
      return 0;
    }

    if (sub === "resolve") {
      const ref = parsePackRef(rest[1]) as { name: string; version: string };
      const allowUnsigned = flags["allow-unsigned"] === true;
      let keyTable: SigningKeyTable | null = null;
      if (flags.keys) {
        try { keyTable = loadSigningKeyTable(String(flags.keys).trim()); }
        catch (e: any) { bad(ctx, `signing key table error: ${e?.message || e}`); return 1; }
      }
      let canonical: Buffer | undefined;
      let manifestSha: string | undefined;
      if (flags.manifest !== undefined) {
        try {
          const abs = resolve(String(flags.manifest).trim());
          const file = statSync(abs).isDirectory() ? join(abs, "pack.json") : abs;
          const raw = JSON.parse(readFileSync(file, "utf8"));
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("manifest must be a JSON object");
          const digest = manifestDigest(raw as Record<string, unknown>);
          canonical = digest.canonical;
          manifestSha = digest.sha256;
        } catch (e: any) {
          bad(ctx, `manifest read error: ${e?.message || e}`);
          return 1;
        }
      }
      const expectedManifest = flags["expect-manifest"] !== undefined ? String(flags["expect-manifest"]).trim().toLowerCase() : undefined;
      const expectedEngine = flags["expect-engine"] !== undefined ? String(flags["expect-engine"]).trim() : undefined;
      const parsedSpecs = parseExpectSpecFlags(flags["expect-spec"]) as Record<string, string>;
      const specKeys = Object.keys(parsedSpecs).sort();
      const target = flags.target !== undefined ? String(flags.target).trim() : undefined;

      const ds = await workspaceOrm(env);
      const pack = await verifierPackResolve(ds, {
        name: ref.name,
        version: ref.version,
        target,
        require_signed: !allowUnsigned,
        key_table: keyTable,
        canonical_manifest: canonical,
        expected_manifest_sha256: expectedManifest,
        expected_engine: expectedEngine,
        expected_spec_digests: specKeys.length ? parsedSpecs : undefined,
      });
      // When --allow-unsigned is combined with --manifest, still verify canonical manifest digest matches registry.
      if (allowUnsigned && manifestSha && pack.manifest_sha256 !== manifestSha) {
        throw new VerifierPackError(
          2,
          "digest_mismatch",
          `verifier pack ${ref.name}@${ref.version} local manifest sha256 mismatch (${manifestSha.slice(0, 12)} != ${pack.manifest_sha256.slice(0, 12)})`
        );
      }
      const checks = {
        require_signed: !allowUnsigned,
        key_table: Boolean(keyTable),
        manifest_verified: Boolean(canonical),
        target: target ?? null,
        expected_manifest: Boolean(expectedManifest),
        expected_engine: Boolean(expectedEngine),
        expected_specs: specKeys,
      };
      if (ctx.json) { emitJson(ctx, { ok: true, pack, checks }, 2); return 0; }
      out(
        ctx,
        `  ✓ verifier pack resolved: ${pack.name}@${pack.version}  scope=${pack.scope}  sig=${pack.signature_status}  engine=${pack.engine}  sha=${pack.manifest_sha256.slice(0, 12)}` +
          (canonical ? "  [manifest verified]" : "") +
          (specKeys.length ? `  [specs=${specKeys.join(",")}]` : "")
      );
      return 0;
    }

    if (sub === "retire") {
      const ref = parsePackRef(rest[1]) as { name: string; version: string };
      const reason = String(flags.reason).trim();
      const ds = await workspaceOrm(env);
      const r = await verifierPackRetire(ds, { name: ref.name, version: ref.version, reason });
      if (ctx.json) emitJson(ctx, r.dup ? { ...r.row, duplicate: true } : r.row, 2);
      else if (r.dup) out(ctx, paint(C.yellow, `  ⚠ duplicate: ${r.row.name}@${r.row.version} was already retired`, ctx.color));
      else out(ctx, `  ✓ verifier pack retired: ${r.row.name}@${r.row.version}  (${reason})`);
      return 0;
    }

    return 2;
  } catch (e: any) {
    return fail(e);
  }
}
