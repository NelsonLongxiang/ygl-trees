/** Cross-cutting entities, explicitly bound to this package's lightweight manifest. */
import "reflect-metadata";
import { registerEntityOwner } from "./entity-catalog";
import { CORE_ENTITY_MANIFEST } from "./entity-manifest";
import { Column, Entity, PrimaryColumn } from "typeorm";

@Entity({ name: "events" })
export class Event {
  @PrimaryColumn({ name: "id", type: "text" })
  id!: string;

  @Column({ name: "ts", type: "text" })
  ts!: string;

  @Column({ name: "actor", type: "text" })
  actor!: string;

  @Column({ name: "kind", type: "text" })
  kind!: string;

  @Column({ name: "entity", type: "text" })
  entity!: string;

  @Column({ name: "entity_id", type: "text" })
  entityId!: string;

  @Column({ name: "payload", type: "text" })
  payload!: string;

  /** v7 telemetry severity: info | warn | error (spec R10.2) */
  @Column({ name: "level", type: "text", default: "info" })
  level!: string;

  /** v10 (PG-A④): PG-side BIGSERIAL ordering for PG-native writes; NULL on
   * SQLite where rowid is the native order (0.87.1 ordering contract). */
  @Column({ name: "seq", type: "bigint", nullable: true })
  seq?: number | null;
}

/** v12 (0.93-T2): boundary assertion — a SELECT that returns violating rows. */
@Entity({ name: "patrol_checks" })
export class PatrolCheck {
  @PrimaryColumn({ name: "id", type: "text" })
  id!: string;

  @Column({ name: "name", type: "text" })
  name!: string;

  @Column({ name: "description", type: "text", default: "" })
  description!: string;

  @Column({ name: "sql", type: "text" })
  sql!: string;

  /** S1 critical | S2 warning | S3 info (production ops-handbook vocabulary) */
  @Column({ name: "severity", type: "text", default: "S2" })
  severity!: string;

  @Column({ name: "enabled", type: "integer", default: 1 })
  enabled!: number;

  @Column({ name: "created", type: "text" })
  created!: string;

  @Column({ name: "updated", type: "text" })
  updated!: string;
}

/** v12 (0.93-T2): disposition queue — open | ack | fixed | fp. */
@Entity({ name: "patrol_findings" })
export class PatrolFinding {
  @PrimaryColumn({ name: "id", type: "text" })
  id!: string;

  @Column({ name: "check_id", type: "text" })
  checkId!: string;

  @Column({ name: "row_key", type: "text" })
  rowKey!: string;

  @Column({ name: "detail", type: "text", default: "" })
  detail!: string;

  @Column({ name: "severity", type: "text", default: "S2" })
  severity!: string;

  @Column({ name: "status", type: "text", default: "open" })
  status!: string;

  @Column({ name: "first_seen", type: "text" })
  firstSeen!: string;

  @Column({ name: "last_seen", type: "text" })
  lastSeen!: string;

  @Column({ name: "resolved", type: "text", nullable: true })
  resolved?: string | null;

  @Column({ name: "note", type: "text", default: "" })
  note!: string;
}

/** v13 (#206): verifier instance — a binding (pack@version x target x params) kept as a row.
 *  identity_sha256 is content-addressed; owner/schedule are mutable and outside the identity. */
@Entity({ name: "verifier_instances" })
export class VerifierInstance {
  @PrimaryColumn({ name: "id", type: "text" })
  id!: string;

  @Column({ name: "identity_sha256", type: "text" })
  identitySha256!: string;

  /** pack | legacy-repo (S1 bridge) */
  @Column({ name: "kind", type: "text", default: "pack" })
  kind!: string;

  @Column({ name: "pack", type: "text" })
  pack!: string;

  @Column({ name: "pack_version", type: "text" })
  packVersion!: string;

  /** JCS JSON {target, rev, params} */
  @Column({ name: "binding", type: "text" })
  binding!: string;

  @Column({ name: "owner", type: "text" })
  owner!: string;

  @Column({ name: "schedule", type: "text", default: "" })
  schedule!: string;

  /** draft | active | retired */
  @Column({ name: "state", type: "text", default: "active" })
  state!: string;

  @Column({ name: "note", type: "text", default: "" })
  note!: string;

  @Column({ name: "created", type: "text" })
  created!: string;

  @Column({ name: "updated", type: "text" })
  updated!: string;

  /** v17 (#205 S2): immutable non-reusable instance incarnation token. */
  @Column({ name: "incarnation", type: "text", default: "" })
  incarnation!: string;

  /** v17 (#205 S2): monotonic revision incremented on owner/binding authority updates. */
  @Column({ name: "binding_rev", type: "integer", default: 1 })
  bindingRev!: number;
}

/** v13 (#206) + v17 (#205 S2): verifier run — evidence pointing at an engine report and archive (append-only). */
@Entity({ name: "verifier_runs" })
export class VerifierRun {
  @PrimaryColumn({ name: "id", type: "text" })
  id!: string;

  @Column({ name: "instance_id", type: "text" })
  instanceId!: string;

  @Column({ name: "verdict", type: "text" })
  verdict!: string;

  @Column({ name: "judged_at", type: "text" })
  judgedAt!: string;

  @Column({ name: "target_sha", type: "text", default: "" })
  targetSha!: string;

  @Column({ name: "payload_sha256", type: "text", default: "" })
  payloadSha256!: string;

  @Column({ name: "archive_sha256", type: "text", default: "" })
  archiveSha256!: string;

  @Column({ name: "executor", type: "text", default: "" })
  executor!: string;

  @Column({ name: "engine_version", type: "text", default: "" })
  engineVersion!: string;

  @Column({ name: "created", type: "text" })
  created!: string;

  /** historical | leased */
  @Column({ name: "mode", type: "text", default: "historical" })
  mode!: string;

  @Column({ name: "lease_generation", type: "bigint", default: 0 })
  leaseGeneration!: string | number;

  @Column({ name: "attempt_id", type: "text", default: "" })
  attemptId!: string;

  @Column({ name: "op_id", type: "text", default: "" })
  opId!: string;

  @Column({ name: "spec_id", type: "text", default: "" })
  specId!: string;

  @Column({ name: "spec_version", type: "integer", default: 0 })
  specVersion!: number;

  @Column({ name: "spec_sha256", type: "text", default: "" })
  specSha256!: string;

  @Column({ name: "evidence_ref", type: "text", default: "" })
  evidenceRef!: string;

  /** pending | ready | evidence_unavailable */
  @Column({ name: "publish_state", type: "text", default: "ready" })
  publishState!: string;

  @Column({ name: "tuple_sha256", type: "text", default: "" })
  tupleSha256!: string;
}

/** v17 (#205 S2): durable per-instance fencing lease row (never deleted on release/retire). */
@Entity({ name: "verifier_leases" })
export class VerifierLease {
  @PrimaryColumn({ name: "instance_id", type: "text" })
  instanceId!: string;

  @Column({ name: "generation", type: "bigint", default: 0 })
  generation!: string | number;

  @Column({ name: "holder", type: "text", nullable: true })
  holder?: string | null;

  @Column({ name: "attempt_id", type: "text", nullable: true })
  attemptId?: string | null;

  @Column({ name: "expires_at", type: "text", nullable: true })
  expiresAt?: string | null;

  @Column({ name: "claimed_at", type: "text", nullable: true })
  claimedAt?: string | null;

  @Column({ name: "claim_op_id", type: "text", nullable: true })
  claimOpId?: string | null;

  @Column({ name: "terminal_run_id", type: "text", nullable: true })
  terminalRunId?: string | null;

  @Column({ name: "updated", type: "text" })
  updated!: string;
}

/** v17 (#205 S2): durable operation receipts for lost-ACK reconciliation and idempotency. */
@Entity({ name: "verifier_op_receipts" })
export class VerifierOpReceipt {
  @PrimaryColumn({ name: "op_id", type: "text" })
  opId!: string;

  @Column({ name: "instance_id", type: "text" })
  instanceId!: string;

  @Column({ name: "kind", type: "text" })
  kind!: string;

  @Column({ name: "actor", type: "text" })
  actor!: string;

  @Column({ name: "request_sha256", type: "text" })
  requestSha256!: string;

  @Column({ name: "generation", type: "bigint", default: 0 })
  generation!: string | number;

  @Column({ name: "outcome", type: "text" })
  outcome!: string;

  @Column({ name: "result_json", type: "text" })
  resultJson!: string;

  @Column({ name: "created", type: "text" })
  created!: string;
}

export const CORE_ENTITY_REGISTRATIONS = registerEntityOwner(CORE_ENTITY_MANIFEST, { Event, PatrolCheck, PatrolFinding, VerifierInstance, VerifierRun, VerifierLease, VerifierOpReceipt });
export const CORE_ENTITIES = Object.freeze(CORE_ENTITY_REGISTRATIONS.map(registration => registration.target));
