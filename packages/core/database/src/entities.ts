/** Cross-cutting entities, explicitly bound to this package's lightweight manifest. */
import "reflect-metadata";
import { registerEntityOwner } from "./entity-catalog";
import { CORE_ENTITY_MANIFEST } from "./entity-manifest";
import { Column, Entity, PrimaryColumn } from "typeorm";

type ColDef = [string, string | number | null] | [string, "integer" | "bigint", number | null];
const camel = (s: string) => s.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());

function bind(cls: Function, table: string, pk: string, texts: string, extra: ColDef[] = []): void {
  Entity({ name: table })(cls);
  PrimaryColumn({ name: pk, type: "text" })(cls.prototype, camel(pk));
  for (const name of texts ? texts.split(" ") : []) Column({ name, type: "text" })(cls.prototype, camel(name));
  for (const c of extra) {
    const [name, a, b] = c;
    const typed = c.length === 3;
    const def = typed ? b : a;
    const opts: any = { name, type: typed ? a : "text" };
    if (def === null) opts.nullable = true;
    else if (def !== undefined) opts.default = def;
    Column(opts)(cls.prototype, camel(name));
  }
}

export class Event {
  declare id: string; declare ts: string; declare actor: string; declare kind: string; declare entity: string;
  declare entityId: string; declare payload: string; declare level: string; declare seq?: number | null;
}
bind(Event, "events", "id", "ts actor kind entity entity_id payload", [["level", "info"], ["seq", "bigint", null]]);

export class PatrolCheck {
  declare id: string; declare name: string; declare description: string; declare sql: string;
  declare severity: string; declare enabled: number; declare created: string; declare updated: string;
}
bind(PatrolCheck, "patrol_checks", "id", "name sql created updated", [["description", ""], ["severity", "S2"], ["enabled", "integer", 1]]);

export class PatrolFinding {
  declare id: string; declare checkId: string; declare rowKey: string; declare detail: string; declare severity: string;
  declare status: string; declare firstSeen: string; declare lastSeen: string; declare resolved?: string | null; declare note: string;
}
bind(PatrolFinding, "patrol_findings", "id", "check_id row_key first_seen last_seen", [["detail", ""], ["severity", "S2"], ["status", "open"], ["resolved", null], ["note", ""]]);

export class VerifierPack {
  declare id: string; declare name: string; declare version: string; declare scope: string; declare manifestSha256: string;
  declare engine: string; declare contractVersion: string; declare tagsJson: string; declare specsJson: string;
  declare signingKeyId: string; declare signature: string; declare signatureStatus: string; declare state: string;
  declare note: string; declare created: string; declare updated: string;
}
bind(VerifierPack, "verifier_packs", "id", "name version scope manifest_sha256 engine contract_version created updated", [
  ["tags_json", "{}"], ["specs_json", "[]"], ["signing_key_id", ""], ["signature", ""], ["signature_status", "unsigned"], ["state", "active"], ["note", ""],
]);

export class VerifierInstance {
  declare id: string; declare identitySha256: string; declare kind: string; declare pack: string; declare packVersion: string;
  declare binding: string; declare owner: string; declare schedule: string; declare state: string; declare note: string;
  declare created: string; declare updated: string; declare incarnation: string; declare bindingRev: number;
}
bind(VerifierInstance, "verifier_instances", "id", "identity_sha256 pack pack_version binding owner created updated", [
  ["kind", "pack"], ["schedule", ""], ["state", "active"], ["note", ""], ["incarnation", ""], ["binding_rev", "integer", 1],
]);

export class VerifierRun {
  declare id: string; declare instanceId: string; declare verdict: string; declare judgedAt: string; declare targetSha: string;
  declare payloadSha256: string; declare archiveSha256: string; declare executor: string; declare engineVersion: string; declare created: string;
  declare mode: string; declare leaseGeneration: string | number; declare attemptId: string; declare opId: string;
  declare specId: string; declare specVersion: number; declare specSha256: string; declare evidenceRef: string;
  declare publishState: string; declare tupleSha256: string;
}
bind(VerifierRun, "verifier_runs", "id", "instance_id verdict judged_at created", [
  ..."target_sha payload_sha256 archive_sha256 executor engine_version attempt_id op_id spec_id spec_sha256 evidence_ref tuple_sha256".split(" ").map((c): ColDef => [c, ""]),
  ["mode", "historical"], ["lease_generation", "bigint", 0], ["spec_version", "integer", 0], ["publish_state", "ready"],
]);

export class VerifierLease {
  declare instanceId: string; declare generation: string | number; declare holder?: string | null; declare attemptId?: string | null;
  declare expiresAt?: string | null; declare claimedAt?: string | null; declare claimOpId?: string | null; declare terminalRunId?: string | null; declare updated: string;
}
bind(VerifierLease, "verifier_leases", "instance_id", "updated", [
  ["generation", "bigint", 0], ..."holder attempt_id expires_at claimed_at claim_op_id terminal_run_id".split(" ").map((c): ColDef => [c, null]),
]);

export class VerifierOpReceipt {
  declare opId: string; declare instanceId: string; declare kind: string; declare actor: string; declare requestSha256: string;
  declare generation: string | number; declare outcome: string; declare resultJson: string; declare created: string;
}
bind(VerifierOpReceipt, "verifier_op_receipts", "op_id", "instance_id kind actor request_sha256 outcome result_json created", [["generation", "bigint", 0]]);

/** #289 C1: the single native identity row of a SQLite workspace. Protected maintenance data: never
 *  exported with business data and never mirrored, so a copy of the database cannot become a second
 *  writable authority. write_capability is 'disabled' until a trusted maintenance provider approves it. */
export class WorkspaceIdentity {
  declare id: string; declare workspaceId: string; declare databaseIncarnation: string; declare backend: string;
  declare writeCapability: string; declare origin: string; declare registeredAt: string; declare updatedAt: string;
}
// registered_at / updated_at are NOT NULL without a default in the DDL, so they go through the plain
// text list; only the two defaulted columns use [name, default] pairs, the same way Event.level does.
bind(WorkspaceIdentity, "workspace_identity", "id", "workspace_id database_incarnation backend registered_at updated_at", [
  ["write_capability", "disabled"], ["origin", ""],
]);

export const CORE_ENTITY_REGISTRATIONS = registerEntityOwner(CORE_ENTITY_MANIFEST, { Event, PatrolCheck, PatrolFinding, VerifierPack, VerifierInstance, VerifierRun, VerifierLease, VerifierOpReceipt, WorkspaceIdentity });
export const CORE_ENTITIES = Object.freeze(CORE_ENTITY_REGISTRATIONS.map(registration => registration.target));
