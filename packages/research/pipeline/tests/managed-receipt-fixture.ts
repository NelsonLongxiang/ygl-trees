import type { DataSource } from "typeorm";
import { createEntitySelection } from "../../../core/database/src/entity-catalog";
import { CORE_ENTITY_REGISTRATIONS } from "../../../core/database/src/entities";
import { CORE_ENTITY_MANIFEST } from "../../../core/database/src/entity-manifest";
import { InvocationOwner } from "../../../core/database/src/invocation";
import { createScopedOrm } from "../../../core/database/src/scoped-orm";
import { RESEARCH_ENTITY_REGISTRATIONS } from "../src/entities";
import { RESEARCH_ENTITY_MANIFEST } from "../src/entity-manifest";
import { createManagedReceiptService, type ManagedReceiptService, type ReceiptMaintenanceProvider } from "../src/transaction-receipt";

/** Real SQLite owners for D1/D2 integration fixtures. Providers are synthetic maintenance registrations. */
const owners = new WeakMap<DataSource, { orm: ReturnType<typeof createScopedOrm>; invocation: InvocationOwner; services: WeakMap<ReceiptMaintenanceProvider, ManagedReceiptService> }>();

export async function openReceiptFixture(file: string, busyTimeoutMs = 10_000): Promise<DataSource> {
  const orm = createScopedOrm({ target: { dialect: "sqlite", file }, selection: createEntitySelection([CORE_ENTITY_MANIFEST, RESEARCH_ENTITY_MANIFEST]),
    loadSelected: async () => [...CORE_ENTITY_REGISTRATIONS, ...RESEARCH_ENTITY_REGISTRATIONS] });
  const invocation = new InvocationOwner();
  invocation.own({ name: "orm", close: () => orm.close() });
  try {
    const ds = await orm.getOrm(file);
    await ds.query("PRAGMA journal_mode=WAL");
    await ds.query(`PRAGMA busy_timeout=${busyTimeoutMs}`);
    owners.set(ds, { orm, invocation, services: new WeakMap() });
    return ds;
  } catch (error) {
    await invocation.close();
    throw error;
  }
}

export async function closeReceiptFixture(ds: DataSource): Promise<void> {
  await owners.get(ds)?.invocation.close();
}

export function fixtureReceiptService(ds: DataSource, provider?: ReceiptMaintenanceProvider): ManagedReceiptService | undefined {
  const owner = owners.get(ds);
  if (!owner || !provider) return undefined;
  let service = owner.services.get(provider);
  if (!service) {
    service = createManagedReceiptService(owner.orm, owner.invocation, provider);
    owner.services.set(provider, service);
  }
  return service;
}
