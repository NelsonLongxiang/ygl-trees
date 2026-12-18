import type { EntityManager } from "typeorm";
import { ormDialect } from "../../../core/database/src/orm";
import { artifactStateToken, IntentError, type ParentExpected, type OutputExpected } from "./canonical-intent";

const STATE_COLUMNS = "id,project_id,kind,title,format,content,version,created,meta";

/** The caller is the native service and has already established project access.
 * These projections are internal until #289 C/D establish a protected borrow.
 * They use one native row per token and never change the legacy produce.show DTO.
 */
export async function readParentState(
  mgr: EntityManager, projectId: string, artifactId: string,
): Promise<ParentExpected | undefined> {
  if (ormDialect(mgr) !== "sqlite") throw new IntentError("unsupported", "artifact expected-state reads are SQLite-only");
  const rows = await mgr.query(
    "SELECT " + STATE_COLUMNS + " FROM artifacts WHERE project_id=? AND id=?",
    [projectId, artifactId],
  ) as Array<Record<string, unknown>>;
  const row = rows[0];
  if (!row) return undefined;
  return {
    artifact_kind: String(row.kind),
    version: String(row.version),
    content_sha256: artifactStateToken(row),
  };
}

/** The observed head is an expected-state token, not a reservation. The writer
 * must read it again inside its transaction after taking the writer lock.
 */
export async function readOutputState(
  mgr: EntityManager, projectId: string, kind: "note", title: string,
): Promise<OutputExpected> {
  if (ormDialect(mgr) !== "sqlite") throw new IntentError("unsupported", "artifact expected-state reads are SQLite-only");
  const rows = await mgr.query(
    "SELECT " + STATE_COLUMNS + " FROM artifacts WHERE project_id=? AND kind=? AND title=? ORDER BY version DESC LIMIT 2",
    [projectId, kind, title],
  ) as Array<Record<string, unknown>>;
  const head = rows[0];
  if (!head) return { state: "absent" };
  if (rows[1]?.version === head.version) throw new IntentError("conflict", "output series has multiple highest versions");
  return {
    state: "present",
    head_id: String(head.id),
    version: String(head.version),
    content_sha256: artifactStateToken(head),
  };
}
