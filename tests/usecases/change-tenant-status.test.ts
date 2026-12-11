import { describe, expect, it } from "vitest";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import { TENANT_REACTIVATED_TYPE, TENANT_SUSPENDED_TYPE } from "../../src/domain/tenant.js";
import type { TenantStatusNotice } from "../../src/domain/tenant.js";
import { ChangeTenantStatus } from "../../src/usecases/change-tenant-status.js";
import type { Store } from "../../src/usecases/ports.js";
import { TENANT_STATUS_CONSUMER } from "../../src/usecases/support.js";
import { RecordingLogger, TENANT_A, TENANT_B, TestClock } from "../support/fakes.js";

const suspended = (eventId: string, statusVersion: number, tenantId = TENANT_A): TenantStatusNotice => ({
  eventId,
  eventType: TENANT_SUSPENDED_TYPE,
  tenantId,
  correlationId: "corr-1",
  status: "suspended",
  statusVersion,
});
const reactivated = (eventId: string, statusVersion: number, tenantId = TENANT_A): TenantStatusNotice => ({
  ...suspended(eventId, statusVersion, tenantId),
  eventType: TENANT_REACTIVATED_TYPE,
  status: "active",
});

function build(store: Store) {
  const clock = new TestClock();
  const logger = new RecordingLogger();
  return { clock, logger, useCase: new ChangeTenantStatus({ store, clock, logger }) };
}

describe("ChangeTenantStatus", () => {
  it("suspends a registered tenant and notes the event in the inbox, in one transaction", async () => {
    const store = new MemoryStore();
    const { useCase, clock, logger } = build(store);
    await store.repositories.tenants.provision(TENANT_A, clock.now());

    expect(await useCase.execute(suspended("ev-1", 1))).toBe("applied");

    expect(await store.repositories.tenants.isSuspended(TENANT_A)).toBe(true);
    expect(store.snapshot().inbox).toEqual([{ consumer: TENANT_STATUS_CONSUMER, eventId: "ev-1", eventType: TENANT_SUSPENDED_TYPE, processedAt: clock.now() }]);
    expect(logger.lines).toEqual([{ level: "info", fields: { tenantId: TENANT_A, eventId: "ev-1", correlationId: "corr-1", status: "suspended", statusVersion: 1 }, message: "Tenant status changed" }]);
  });

  it("lifts the suspension with a higher version, and keeps it when the reactivation is older", async () => {
    const store = new MemoryStore();
    const { useCase } = build(store);
    await useCase.execute(suspended("ev-1", 3));

    expect(await useCase.execute(reactivated("ev-2", 2))).toBe("stale");
    expect(await store.repositories.tenants.isSuspended(TENANT_A)).toBe(true);

    expect(await useCase.execute(reactivated("ev-3", 4))).toBe("applied");
    expect(await store.repositories.tenants.isSuspended(TENANT_A)).toBe(false);
  });

  it("applies the highest version whatever the order of arrival", async () => {
    const events = [suspended("ev-1", 1), reactivated("ev-2", 2), suspended("ev-3", 3)];
    for (const order of [[0, 1, 2], [2, 1, 0], [1, 2, 0], [2, 0, 1]]) {
      const store = new MemoryStore();
      const { useCase } = build(store);
      for (const index of order) await useCase.execute(events[index] as TenantStatusNotice);
      expect(store.snapshot().tenantStatuses, order.join()).toEqual({ [TENANT_A]: { status: "suspended", statusVersion: 3 } });
    }
  });

  it("changes nothing for a redelivered event, and says so", async () => {
    const store = new MemoryStore();
    const { useCase, logger } = build(store);
    await useCase.execute(suspended("ev-1", 1));
    const before = store.snapshot();

    expect(await useCase.execute(suspended("ev-1", 1))).toBe("duplicate");

    expect(store.snapshot()).toEqual(before);
    expect(logger.messages("info").at(-1)).toMatch(/handled before/);
  });

  it("notes a stale event in the inbox, so its redelivery is a duplicate and not stale again", async () => {
    const store = new MemoryStore();
    const { useCase } = build(store);
    await useCase.execute(suspended("ev-1", 2));

    expect(await useCase.execute(reactivated("ev-2", 1))).toBe("stale");
    expect(await useCase.execute(reactivated("ev-2", 1))).toBe("duplicate");
  });

  it("registers a tenant its TenantCreated has not reached yet, so the suspension is not lost", async () => {
    const store = new MemoryStore();
    const { useCase } = build(store);
    expect(await store.repositories.tenants.isRegistered(TENANT_A)).toBe(false);

    await useCase.execute(suspended("ev-1", 1));

    expect(await store.repositories.tenants.isRegistered(TENANT_A)).toBe(true);
    expect(await store.repositories.tenants.isSuspended(TENANT_A)).toBe(true);
    expect(await store.forTenant(TENANT_A)).not.toBeNull();
  });

  it("keeps the status of each tenant apart", async () => {
    const store = new MemoryStore();
    const { useCase } = build(store);
    await useCase.execute(suspended("ev-1", 1, TENANT_A));
    await useCase.execute(reactivated("ev-2", 2, TENANT_B));

    expect(await store.repositories.tenants.isSuspended(TENANT_A)).toBe(true);
    expect(await store.repositories.tenants.isSuspended(TENANT_B)).toBe(false);
  });

  it("rolls the inbox entry back when the status cannot be applied, so the redelivery can succeed", async () => {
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
              applyStatus: async (tenantId, status, statusVersion) => {
                if (failures-- > 0) throw new Error("the registry did not answer");
                return repositories.tenants.applyStatus(tenantId, status, statusVersion);
              },
            },
          }),
        ),
    };
    const { useCase } = build(flaky);

    await expect(useCase.execute(suspended("ev-1", 1))).rejects.toThrow("the registry did not answer");
    expect(memory.snapshot()).toMatchObject({ inbox: [], tenants: [], tenantStatuses: {} });
    expect(await useCase.execute(suspended("ev-1", 1))).toBe("applied");
  });
});
