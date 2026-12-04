import type { TenantCreatedNotice } from "../domain/tenant.js";
import type { Clock, Logger, Store } from "./ports.js";
import { TENANT_CREATED_CONSUMER } from "./support.js";
import type { ProvisionTenantResult, ProvisionTenantUseCase } from "./use-cases.js";

/**
 * Handles one TenantCreated event. The inbox entry and the tenant's registration happen in one transaction, so an
 * event is either fully applied or not at all; a redelivery finds its id in the inbox and changes nothing. Errors
 * propagate, so that the event is delivered again.
 */
export class ProvisionTenant implements ProvisionTenantUseCase {
  constructor(private readonly deps: { store: Store; clock: Clock; logger: Logger }) {}

  async execute(notice: TenantCreatedNotice): Promise<ProvisionTenantResult> {
    const { store, clock, logger } = this.deps;
    const now = clock.now();

    const outcome = await store.transaction(async ({ inbox, tenants }): Promise<ProvisionTenantResult> => {
      const isNew = await inbox.record({ consumer: TENANT_CREATED_CONSUMER, eventId: notice.eventId, eventType: notice.eventType, processedAt: now });
      if (!isNew) return "duplicate";
      await tenants.provision(notice.tenantId, now);
      return "provisioned";
    });

    const context = { tenantId: notice.tenantId, eventId: notice.eventId, correlationId: notice.correlationId };
    logger.info(context, outcome === "provisioned" ? "Tenant provisioned" : "TenantCreated was handled before; nothing changed");
    return outcome;
  }
}
