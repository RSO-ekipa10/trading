import { describe, expect, it } from "vitest";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import { ProvisionTenant } from "../../src/usecases/provision-tenant.js";
import type { Store } from "../../src/usecases/ports.js";
import { TENANT_CREATED_CONSUMER } from "../../src/usecases/support.js";
import { RecordingLogger, TENANT_A, TENANT_B, TestClock } from "../support/fakes.js";

const TYPE = "si.chance.tenants.TenantCreated.v1";
const created = (eventId: string, tenantId = TENANT_A) => ({ eventId, eventType: TYPE, tenantId, correlationId: "corr-1" as string | null });

function build(store: Store) {
  const clock = new TestClock();
  const logger = new RecordingLogger();
  return { clock, logger, useCase: new ProvisionTenant({ store, clock, logger }) };
}

describe("ProvisionTenant", () => {
  it("registers the tenant and writes the inbox entry together", async () => {
    const store = new MemoryStore();
    const { useCase, clock, logger } = build(store);
    expect(await store.forTenant(TENANT_A)).toBeNull();

    expect(await useCase.execute(created("ev-1"))).toBe("provisioned");

    const held = store.snapshot();
    expect(held.tenants).toEqual([TENANT_A]);
    expect(held.inbox).toEqual([{ consumer: TENANT_CREATED_CONSUMER, eventId: "ev-1", eventType: TYPE, processedAt: clock.now() }]);
    expect(await store.forTenant(TENANT_A)).not.toBeNull();
    expect(logger.lines).toEqual([{ level: "info", fields: { tenantId: TENANT_A, eventId: "ev-1", correlationId: "corr-1" }, message: "Tenant provisioned" }]);
  });

  it("leaves everything as it was for a redelivered event, and accepts another event of the same tenant", async () => {
    const store = new MemoryStore();
    const { useCase, logger } = build(store);
    await useCase.execute(created("ev-1"));
    const before = store.snapshot();

    expect(await useCase.execute(created("ev-1"))).toBe("duplicate");
    expect(store.snapshot()).toEqual(before);
    expect(logger.messages("info").at(-1)).toMatch(/handled before/);

    expect(await useCase.execute(created("ev-2"))).toBe("provisioned");
    expect(store.snapshot().tenants).toEqual([TENANT_A]);
    expect(store.snapshot().inbox).toHaveLength(2);
  });

  it("provisions each tenant on its own", async () => {
    const store = new MemoryStore();
    const { useCase } = build(store);
    await useCase.execute(created("ev-1", TENANT_A));
    await useCase.execute(created("ev-2", TENANT_B));
    expect(await store.repositories.tenants.list()).toEqual([TENANT_A, TENANT_B]);
  });

  it("rolls the inbox entry back when the registration fails, so the redelivery can succeed", async () => {
    const memory = new MemoryStore();
    let failures = 1;
    const flaky: Store = {
      ...memory,
      repositories: memory.repositories,
      ping: () => memory.ping(),
      withRelayLock: (work) => memory.withRelayLock(work),
      forTenant: (tenantId) => memory.forTenant(tenantId),
      ensureTenant: (tenantId, now) => memory.ensureTenant(tenantId, now),
      transaction: (work) =>
        memory.transaction((repositories) =>
          work({
            ...repositories,
            tenants: {
              ...repositories.tenants,
              provision: async (tenantId, now) => {
                if (failures-- > 0) throw new Error("the schema could not be made");
                await repositories.tenants.provision(tenantId, now);
              },
            },
          }),
        ),
    };
    const { useCase } = build(flaky);

    await expect(useCase.execute(created("ev-1"))).rejects.toThrow("the schema could not be made");
    expect(memory.snapshot().inbox).toEqual([]);
    expect(await useCase.execute(created("ev-1"))).toBe("provisioned");
  });
});
