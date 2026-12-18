/** Lightweight entity ownership declaration; importing this module never loads TypeORM. */
import type { EntityManifest } from "./entity-catalog";

export const CORE_ENTITY_MANIFEST: EntityManifest = Object.freeze({
  owner: "core/database",
  entities: Object.freeze([
    Object.freeze({ key: "Event", table: "events" }),
    Object.freeze({ key: "PatrolCheck", table: "patrol_checks" }),
    Object.freeze({ key: "PatrolFinding", table: "patrol_findings" }),
    Object.freeze({ key: "VerifierPack", table: "verifier_packs" }),
    Object.freeze({ key: "VerifierInstance", table: "verifier_instances" }),
    Object.freeze({ key: "VerifierRun", table: "verifier_runs" }),
    Object.freeze({ key: "VerifierLease", table: "verifier_leases" }),
    Object.freeze({ key: "VerifierOpReceipt", table: "verifier_op_receipts" }),
    Object.freeze({ key: "WorkspaceIdentity", table: "workspace_identity" }),
  ]),
});
