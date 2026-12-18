import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";

export interface InstallFile {
  path: string;
  sha256: string;
  role: "node" | "entry" | "chunk" | "schema" | "dependency" | "loader";
}
/** Pinned independently by the caller's approved installation authority. */
export interface ExpectedInstallation {
  reference: string;
  packageVersion: string;
  executable: string;
  entry: string;
  files: readonly InstallFile[];
  loadingConfigSha256: string;
}
export interface InstallationObservation {
  /** Identity of the complete resolved loading closure, supplied by the host. */
  installation: ExpectedInstallation;
  /** Stable evidence reference for the host-held lifetime reservation. */
  leaseReference: string;
  state: "held" | "lost" | "unknown";
}
/**
 * Trusted host integration. Acquisition must reserve the independently approved
 * installation, including the actual loader, dependencies and path resolution,
 * through release. The SDK cannot construct this guarantee from ordinary
 * filesystem permissions or hash checks. Providers must report unknown when
 * they cannot exclude replacement (including ABA). No local default provider.
 */
export interface FrozenInstallationLease {
  observe(): Promise<InstallationObservation>;
  release(): Promise<void>;
}
/** Launch context whose loader resolution must be covered by the reservation. */
export interface InstallationLaunch {
  readonly cwd: string;
  readonly workspace: string;
  readonly backend: "sqlite" | "postgres";
  /** Child environment, excluding the explicit PG connection secret. */
  readonly environment: Readonly<Record<string, string | undefined>>;
}
export interface FrozenInstallationProvider {
  acquire(expected: Readonly<ExpectedInstallation>, launch: InstallationLaunch): Promise<FrozenInstallationLease | null>;
}

const SHA256 = /^[a-f0-9]{64}$/;
export function snapshotInstallation(input: ExpectedInstallation): ExpectedInstallation {
  const snapshot = {
    reference: input.reference,
    packageVersion: input.packageVersion,
    executable: input.executable,
    entry: input.entry,
    loadingConfigSha256: input.loadingConfigSha256,
    files: input.files.map(({ path, sha256, role }) => Object.freeze({ path, sha256, role })),
  };
  if (!snapshot.reference || !snapshot.packageVersion || !isAbsolute(snapshot.executable) || !isAbsolute(snapshot.entry)
    || !SHA256.test(snapshot.loadingConfigSha256) || !snapshot.files.every((file) => isAbsolute(file.path) && SHA256.test(file.sha256))) {
    throw new TypeError("Invalid independent installation manifest");
  }
  const paths = new Set(snapshot.files.map((file) => file.path));
  const roles = new Set(snapshot.files.map((file) => file.role));
  if (paths.size !== snapshot.files.length || !["node", "entry", "chunk", "schema", "dependency", "loader"].every((role) => roles.has(role as InstallFile["role"]))
    || !snapshot.files.some((file) => file.role === "node" && file.path === snapshot.executable)
    || !snapshot.files.some((file) => file.role === "entry" && file.path === snapshot.entry)) {
    throw new TypeError("Incomplete installation manifest");
  }
  return Object.freeze({ ...snapshot, files: Object.freeze(snapshot.files) });
}

const keyOf = (installation: ExpectedInstallation): string => JSON.stringify([
  installation.reference, installation.packageVersion, installation.executable, installation.entry,
  installation.loadingConfigSha256,
  installation.files.map((file) => [file.path, file.role, file.sha256]).sort((a, b) => a[0].localeCompare(b[0])),
]);

/** Verify observed identity and local resolved bytes while the trusted lease is held. */
export async function checkInstallation(expected: ExpectedInstallation, lease: FrozenInstallationLease,
  leaseReference?: string): Promise<string | undefined> {
  try {
    const observation = await lease.observe();
    if (observation.state !== "held" || !observation.leaseReference || (leaseReference && observation.leaseReference !== leaseReference)
      || keyOf(snapshotInstallation(observation.installation)) !== keyOf(expected)) return undefined;
    for (const file of expected.files) {
      if (await realpath(file.path) !== file.path) return undefined;
      if (createHash("sha256").update(await readFile(file.path)).digest("hex") !== file.sha256) return undefined;
    }
    const final = await lease.observe();
    if (final.state !== "held" || final.leaseReference !== observation.leaseReference || keyOf(snapshotInstallation(final.installation)) !== keyOf(expected)) return undefined;
    return observation.leaseReference;
  } catch { return undefined; }
}
