import type { TenantStatusNotice } from "../domain/tenant.js";
import type { Clock, Logger, SharedRepositories, Store } from "./ports.js";
import { TENANT_STATUS_CONSUMER } from "./support.js";
import type { ChangeTenantStatusResult, ChangeTenantStatusUseCase } from "./use-cases.js";

type ChangeStatusDeps = { store: Store; clock: Clock; logger: Logger };

/**
 * Handles one TenantSuspended or TenantReactivated event. The inbox entry, the registration and the new status commit
 * together or not at all; an error propagates, so that the event is delivered again.
 *
 * A status event can reach this service before TenantCreated (a redelivery reorders them). The tenant is then
 * registered first, schema included, and the later TenantCreated finds it there and leaves the status alone. Holding
 * the event back would redeliver it for as long as the consumer has one message in flight.
 */
export class ChangeTenantStatus implements ChangeTenantStatusUseCase {
  constructor(private readonly deps: ChangeStatusDeps) {}

  async execute(notice: TenantStatusNotice): Promise<ChangeTenantStatusResult> {
    const { store, clock, logger } = this.deps;
    const processedAt = clock.now();
    const result = await store.transaction((repositories) => this.change(repositories, notice, processedAt));

    const { tenantId, eventId, correlationId, status, statusVersion } = notice;
    const fields = { tenantId, eventId, correlationId, status, statusVersion };
    if (result === "applied") logger.info(fields, "Tenant status changed");
    else logger.info(fields, result === "duplicate" ? "The status event was handled before; nothing changed" : "The status event is older than the status held; nothing changed");
    return result;
  }

  private async change({ inbox, tenants }: SharedRepositories, notice: TenantStatusNotice, processedAt: Date): Promise<ChangeTenantStatusResult> {
    const { eventId, eventType, tenantId, status, statusVersion } = notice;
    if (!(await inbox.record({ consumer: TENANT_STATUS_CONSUMER, eventId, eventType, processedAt }))) return "duplicate";
    if (!(await tenants.isRegistered(tenantId))) await tenants.provision(tenantId, processedAt);
    return (await tenants.applyStatus(tenantId, status, statusVersion)) ? "applied" : "stale";
  }
}
