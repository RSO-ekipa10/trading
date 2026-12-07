import type { TenantCreatedNotice } from "../domain/tenant.js";
import type { Clock, Logger, Store } from "./ports.js";
import { TENANT_CREATED_CONSUMER } from "./support.js";
import type { ProvisionTenantResult, ProvisionTenantUseCase } from "./use-cases.js";

type ProvisionDeps = { store: Store; clock: Clock; logger: Logger };

/**
 * Handles one TenantCreated event. The inbox entry and the tenant's registration happen in one transaction, so an
 * event is either fully applied or not at all; a redelivery finds its id in the inbox and changes nothing. Errors
 * propagate, so that the event is delivered again.
 */
export class ProvisionTenant implements ProvisionTenantUseCase {
  constructor(private readonly deps: ProvisionDeps) {}

  async execute(notice: TenantCreatedNotice): Promise<ProvisionTenantResult> {
    const processedAt = this.deps.clock.now();
    const { tenantId, eventId, eventType, correlationId } = notice;

    const outcome = await this.deps.store.transaction(async ({ inbox, tenants }): Promise<ProvisionTenantResult> => {
      const firstSeen = await inbox.record({ consumer: TENANT_CREATED_CONSUMER, eventId, eventType, processedAt });
      if (!firstSeen) return "duplicate";
      await tenants.provision(tenantId, processedAt);
      return "provisioned";
    });

    const message = outcome === "provisioned" ? "Tenant provisioned" : "TenantCreated was handled before; nothing changed";
    this.deps.logger.info({ tenantId, eventId, correlationId }, message);
    return outcome;
  }
}
