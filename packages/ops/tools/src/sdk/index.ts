/**
 * `ygl-trees/sdk` — static public contract entry (#289 slice A, #296).
 *
 * Everything here is pure data: importing the module opens no workspace,
 * reads no configuration and touches no database. `describe()` reports what
 * this package contains; it never reports what a workspace allows.
 *
 * The typed read client (ADR slice B) is not part of this entry yet.
 */
import { describeContract, READ_ACTION_IDS } from "./contract";

export {
  CONTRACT_ID,
  CONTRACT_MAJOR,
  READ_ACTIONS,
  READ_ACTION_IDS,
  RESERVED_ACTIONS,
  SCHEMAS,
  SCHEMA_DIALECT,
  schemaFor,
} from "./contract";
export type { Backend, ContractSchema, Entry, ReadAction, SchemaDocument, Stability } from "./contract";

/** Contract id and version this package speaks, independent of the package version. */
export const contract = { id: "ygl-public/1.0", major: 1 } as const;

/** The read action ids in manifest order. */
export const actions: readonly string[] = READ_ACTION_IDS;

/** Static capability description of this package (see ADR D4). */
export function describe(packageVersion: string): Record<string, unknown> {
  return describeContract(packageVersion);
}
