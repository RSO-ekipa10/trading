import { describe, expect, it, vi } from "vitest";
import { describeError, handleMarketMessage, handlePaymentMessage, handleTenantMessage, payloadText, settleMessage } from "../../src/adapters/nats/message-handlers.js";
import type { SettleOptions, SettleableMessage } from "../../src/adapters/nats/message-handlers.js";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import { TENANT_CREATED_TYPE, TENANT_REACTIVATED_TYPE, TENANT_SUSPENDED_TYPE } from "../../src/domain/tenant.js";
import { DEPOSIT_SUCCEEDED_TYPE, MARKET_OPENED_TYPE } from "../../src/domain/consumed.js";
import { MigrationLockTimeout } from "../../src/adapters/postgres/migrate.js";
import { ConcurrentUpdate, TenantNotReady, UseCaseError } from "../../src/usecases/errors.js";
import type { ParkedEvent } from "../../src/usecases/ports.js";
import { ChangeTenantStatus } from "../../src/usecases/change-tenant-status.js";
import { ProvisionTenant } from "../../src/usecases/provision-tenant.js";
import { RecordMarketEvent } from "../../src/usecases/record-market-event.js";
import { RecordPaymentEvent } from "../../src/usecases/record-payment-event.js";
import { CREATOR, MARKET_1, RecordingLogger, SequentialIds, TENANT_A, TRADER, TestClock } from "../support/fakes.js";

const encode = (value: unknown): Uint8Array => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
const NOW = "2026-11-01T10:00:00.000Z";

function event(type: string, data: unknown, id = "018f3c1e-7a00-7000-8000-00000000e001") {
  return { specversion: "1.0", id, source: "/chance/test", type, subject: "x", time: NOW, tenantid: TENANT_A, correlationid: "corr-1", data };
}

function world() {
  const store = new MemoryStore();
  const clock = new TestClock();
  const logger = new RecordingLogger();
  const deps = { store, clock, ids: new SequentialIds(), logger };
  return { store, logger, provision: new ProvisionTenant(deps), changeStatus: new ChangeTenantStatus(deps), market: new RecordMarketEvent(deps), payment: new RecordPaymentEvent(deps) };
}

const opened = event(MARKET_OPENED_TYPE, { marketId: MARKET_1, question: "Will it snow?", closeTime: "2026-12-01T12:00:00Z", startingPrice: 0.5, fundingAmount: 30, creatorId: CREATOR, version: 1, openedAt: NOW });
const deposit = event(DEPOSIT_SUCCEEDED_TYPE, { depositId: "018f3c1e-7a00-7000-8000-00000000a001", userId: TRADER, amount: 25 });

describe("a message that is not an event trading acts on", () => {
  const handlers = {
    TENANTS: (data: Uint8Array, w: ReturnType<typeof world>) => handleTenantMessage(data, w, w.logger),
    MARKETS: (data: Uint8Array, w: ReturnType<typeof world>) => handleMarketMessage(data, w.market, w.logger),
    PAYMENTS: (data: Uint8Array, w: ReturnType<typeof world>) => handlePaymentMessage(data, w.payment, w.logger),
  };

  it.each(Object.entries(handlers))("acknowledges text that is not JSON on the %s stream, and says so", async (stream, handle) => {
    const w = world();

    expect(await handle(encode("{ not json"), w)).toEqual({ kind: "ack" });

    expect(w.logger.lines).toEqual([{ level: "error", fields: { bytes: 10, needsPerson: true }, message: `A message of the ${stream} stream is not JSON; it is acknowledged and skipped` }]);
  });

  it.each(Object.entries(handlers))("acknowledges a well-formed event of another type on the %s stream at info level", async (stream, handle) => {
    const w = world();

    expect(await handle(encode(event("si.chance.other.Something.v1", {})), w)).toEqual({ kind: "ack" });

    expect(w.logger.lines).toHaveLength(1);
    expect(w.logger.lines[0]?.fields).not.toHaveProperty("needsPerson");
    expect(w.logger.lines[0]).toMatchObject({ level: "info", message: `A message of the ${stream} stream is not an event trading acts on; it is acknowledged and skipped` });
  });

  it("says where in the stream a message is that nothing else keeps, and tells the trace that it failed", async () => {
    const w = world();
    const delivery = { streamSequence: 42, subject: "chance.markets.MarketOpened.t", event: vi.fn(), failed: vi.fn() };

    await handleMarketMessage(encode("{ not json"), w.market, w.logger, delivery);
    await handleMarketMessage(encode(event(MARKET_OPENED_TYPE, {})), w.market, w.logger, delivery);

    expect(w.logger.lines).toHaveLength(2);
    for (const { fields } of w.logger.lines) expect(fields).toMatchObject({ streamSequence: 42, subject: "chance.markets.MarketOpened.t", needsPerson: true });
    expect(delivery.failed).toHaveBeenCalledTimes(2);
  });

  it("acknowledges an event of the right type with unusable data, asks for a person, and changes nothing", async () => {
    const w = world();
    const broken = event(MARKET_OPENED_TYPE, { marketId: "not-a-uuid" });

    expect(await handleMarketMessage(encode(broken), w.market, w.logger)).toEqual({ kind: "ack" });

    expect(w.logger.lines[0]).toMatchObject({ level: "error", fields: { needsPerson: true }, message: "A message of the MARKETS stream is not a usable event; it is acknowledged and skipped" });
    expect(w.store.snapshot().tenants).toEqual([]);
  });
});

describe("tenant events", () => {
  it("provisions the tenant, acknowledges, and acknowledges a redelivery without doing it twice", async () => {
    const w = world();
    const body = encode(event(TENANT_CREATED_TYPE, {}));

    expect(await handleTenantMessage(body, w, w.logger)).toEqual({ kind: "ack" });
    expect(await handleTenantMessage(body, w, w.logger)).toEqual({ kind: "ack" });

    expect(w.store.snapshot().tenants).toEqual([TENANT_A]);
    expect(w.logger.lines.filter((line) => line.message === "A tenant event was handled").map((line) => line.fields)).toMatchObject([
      { eventType: TENANT_CREATED_TYPE, result: "provisioned" },
      { eventType: TENANT_CREATED_TYPE, result: "duplicate" },
    ]);
  });

  it("applies a suspension and a reactivation in the order of their versions, and acknowledges an older one as stale", async () => {
    const w = world();
    const suspended = encode(event(TENANT_SUSPENDED_TYPE, { reason: "spam", statusVersion: 1 }, "018f3c1e-7a00-7000-8000-00000000e002"));
    const reactivated = encode(event(TENANT_REACTIVATED_TYPE, { statusVersion: 2 }, "018f3c1e-7a00-7000-8000-00000000e003"));

    for (const body of [reactivated, suspended, suspended]) expect(await handleTenantMessage(body, w, w.logger)).toEqual({ kind: "ack" });

    expect(w.store.snapshot().tenantStatuses).toEqual({ [TENANT_A]: { status: "active", statusVersion: 2 } });
    expect(w.logger.lines.filter((line) => line.message === "A tenant event was handled").map((line) => line.fields)).toMatchObject([
      { eventType: TENANT_REACTIVATED_TYPE, result: "applied" },
      { eventType: TENANT_SUSPENDED_TYPE, result: "stale" },
      { eventType: TENANT_SUSPENDED_TYPE, result: "duplicate" },
    ]);
  });

  it("acknowledges a status event without a usable version, asks for a person, and changes nothing", async () => {
    const w = world();

    for (const data of [{}, { statusVersion: 0 }, { statusVersion: "2" }]) {
      expect(await handleTenantMessage(encode(event(TENANT_SUSPENDED_TYPE, data)), w, w.logger)).toEqual({ kind: "ack" });
    }

    expect(w.logger.lines).toHaveLength(3);
    for (const line of w.logger.lines) expect(line).toMatchObject({ level: "error", fields: { needsPerson: true } });
    expect(w.store.snapshot()).toMatchObject({ tenants: [], tenantStatuses: {} });
  });

  it("asks for another delivery with the error's code when provisioning fails, and logs the ids, not the body", async () => {
    const w = world();
    const failing = { execute: () => Promise.reject(new UseCaseError("unavailable", "database_down", "The database is down")) };

    const result = await handleTenantMessage(encode(event(TENANT_CREATED_TYPE, {})), { ...w, provision: failing }, w.logger);

    expect(result).toEqual({ kind: "nak", reason: "database_down: The database is down", busy: false });
    expect(w.logger.lines[0]).toMatchObject({ level: "error", fields: { tenantId: TENANT_A, eventId: "018f3c1e-7a00-7000-8000-00000000e001", correlationId: "corr-1" } });
  });

  it("asks for another delivery when the status change fails", async () => {
    const w = world();
    const failing = { execute: () => Promise.reject(new Error("connection reset")) };

    const result = await handleTenantMessage(encode(event(TENANT_REACTIVATED_TYPE, { statusVersion: 2 })), { ...w, changeStatus: failing }, w.logger);

    expect(result).toEqual({ kind: "nak", reason: "Error: connection reset", busy: false });
    expect(w.logger.lines[0]).toMatchObject({ level: "error", message: "A tenant event could not be processed; it will be delivered again" });
  });
});

describe("market events", () => {
  it("applies MarketOpened and logs which market it was", async () => {
    const w = world();

    expect(await handleMarketMessage(encode(opened), w.market, w.logger)).toEqual({ kind: "ack" });

    expect((await (await w.store.forTenant(TENANT_A))?.repositories.marketStates.find(MARKET_1, { lock: false }))?.status).toBe("open");
    expect(w.logger.lines.find((line) => line.message === "A market event was handled")?.fields).toMatchObject({ marketId: MARKET_1, result: "applied" });
  });

  it("acknowledges the same event again as a duplicate", async () => {
    const w = world();
    await handleMarketMessage(encode(opened), w.market, w.logger);

    expect(await handleMarketMessage(encode(opened), w.market, w.logger)).toEqual({ kind: "ack" });

    expect(w.logger.lines.filter((line) => line.message === "A market event was handled").map((line) => (line.fields as { result: string }).result)).toEqual(["applied", "duplicate"]);
  });

  it("asks for another delivery when the use case fails", async () => {
    const w = world();
    const failing = { execute: () => Promise.reject(new Error("connection reset")) };

    expect(await handleMarketMessage(encode(opened), failing, w.logger)).toEqual({ kind: "nak", reason: "Error: connection reset", busy: false });
    expect(w.logger.lines[0]).toMatchObject({ level: "error", message: "A market event could not be processed; it will be delivered again" });
  });
});

describe("payment events", () => {
  it("credits a deposit once and acknowledges both deliveries", async () => {
    const w = world();

    expect(await handlePaymentMessage(encode(deposit), w.payment, w.logger)).toEqual({ kind: "ack" });
    expect(await handlePaymentMessage(encode(deposit), w.payment, w.logger)).toEqual({ kind: "ack" });

    const account = await (await w.store.forTenant(TENANT_A))?.repositories.accounts.load(`account:${TRADER}`, { lock: false, marketIds: [] });
    expect(account?.balanceMicro).toBe(25_000_000);
  });

  it("asks for another delivery when the use case fails", async () => {
    const w = world();
    const failing = { execute: () => Promise.reject(new Error("deadlock")) };

    expect(await handlePaymentMessage(encode(deposit), failing, w.logger)).toEqual({ kind: "nak", reason: "Error: deadlock", busy: false });
    expect(w.logger.lines[0]).toMatchObject({ level: "error", message: "A payment event could not be processed; it will be delivered again" });
    expect(w.logger.lines[0]?.fields).not.toHaveProperty("needsPerson");
  });
});

describe("describeError and payloadText", () => {
  it("labels an error with its code, or its name when it has none", () => {
    expect(describeError(Object.assign(new Error("deadlock detected"), { code: "40P01" }))).toBe("40P01: deadlock detected");
    expect(describeError(new TypeError("bad"))).toBe("TypeError: bad");
    expect(describeError(Object.assign(new Error("x"), { code: "" }))).toBe("Error: x");
  });

  it("describes what is not an Error by its text, and cuts long text", () => {
    expect(describeError("plain")).toBe("plain");
    expect(describeError(new Error("x".repeat(900)))).toHaveLength(500);
    expect(describeError("y".repeat(900))).toHaveLength(500);
  });

  it("replaces the NUL character that a text column cannot hold", () => {
    expect(payloadText(encode("a\u0000b"))).toBe("a\ufffdb");
    expect(payloadText(encode('{"a":1}'))).toBe('{"a":1}');
  });
});

describe("an event that could not be processed", () => {
  const failingWith = async (error: Error) => handlePaymentMessage(encode(deposit), { execute: () => Promise.reject(error) }, new RecordingLogger());
  const sqlState = (code: string) => Object.assign(new Error("the database says no"), { code });

  it.each([
    ["a statement that waited too long, as behind the table lock of a replay", sqlState("57014")],
    ["a lock that was not free", sqlState("55P03")],
    ["a migration that did not get its lock", new MigrationLockTimeout("nothing of it was kept")],
    ["a database that is away", sqlState("ECONNREFUSED")],
    ["a tenant that is being set up", new TenantNotReady()],
    ["a race lost too often", new ConcurrentUpdate()],
  ])("met a busy service: %s", async (_case, error) => {
    expect(await failingWith(error)).toMatchObject({ kind: "nak", busy: true });
  });

  it.each([
    ["a constraint", sqlState("23514")],
    ["a rule", new UseCaseError("conflict", "insufficient_credits", "no")],
    ["a fault of the service", new TypeError("undefined")],
  ])("failed by itself: %s", async (_case, error) => {
    expect(await failingWith(error)).toMatchObject({ kind: "nak", busy: false });
  });
});

describe("settleMessage", () => {
  function fixture(deliveryCount: number, parkFails = false) {
    const message = { seq: 42, subject: "chance.markets.MarketOpened.t", data: encode("raw body"), info: { deliveryCount }, ack: vi.fn(), nak: vi.fn() } satisfies SettleableMessage;
    const parked: ParkedEvent[] = [];
    const logger = new RecordingLogger();
    const options: SettleOptions = {
      consumer: "market-events",
      parkAfter: 20,
      nakDelayMs: 5000,
      park: (entry) => (parkFails ? Promise.reject(new Error("database down")) : Promise.resolve(void parked.push(entry))),
      logger,
      now: () => new Date(NOW),
    };
    return { message, parked, logger, options };
  }

  it("acknowledges what the handler acknowledged", async () => {
    const { message, options } = fixture(1);

    expect(await settleMessage(message, { kind: "ack" }, options)).toBe("acked");

    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(message.nak).not.toHaveBeenCalled();
  });

  it("asks for a later delivery before the parking delivery", async () => {
    const { message, parked, options } = fixture(19);

    expect(await settleMessage(message, { kind: "nak", reason: "boom", busy: false }, options)).toBe("naked");

    expect(message.nak).toHaveBeenCalledWith(5000);
    expect(message.ack).not.toHaveBeenCalled();
    expect(parked).toEqual([]);
  });

  it.each([20, 35])("parks the message on delivery %i and acknowledges it, keeping its sequence and body", async (deliveries) => {
    const { message, parked, logger, options } = fixture(deliveries);

    expect(await settleMessage(message, { kind: "nak", reason: "boom", busy: false }, options)).toBe("parked");

    expect(parked).toEqual([
      { consumer: "market-events", streamSequence: 42, subject: "chance.markets.MarketOpened.t", payload: "raw body", reason: "boom", deliveries, parkedAt: new Date(NOW) },
    ]);
    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(message.nak).not.toHaveBeenCalled();
    expect(logger.lines[0]).toMatchObject({ level: "error", fields: { reason: "boom", streamSequence: 42, needsPerson: true } });
    expect(logger.lines).toHaveLength(1);
  });

  it.each([20, 500])("never parks an event that met a busy service, on delivery %i", async (deliveries) => {
    const { message, parked, options } = fixture(deliveries);

    expect(await settleMessage(message, { kind: "nak", reason: "57014: canceling statement", busy: true }, options)).toBe("naked");

    expect(message.nak).toHaveBeenCalledWith(5000);
    expect(message.ack).not.toHaveBeenCalled();
    expect(parked).toEqual([]);
  });

  it("leaves the message on the broker when it cannot be parked", async () => {
    const { message, logger, options } = fixture(20, true);

    expect(await settleMessage(message, { kind: "nak", reason: "boom", busy: false }, options)).toBe("naked");

    expect(message.ack).not.toHaveBeenCalled();
    expect(message.nak).toHaveBeenCalledWith(5000);
    expect(logger.lines[0]).toMatchObject({ level: "error", message: "An event could not be parked; it will be delivered again" });
    expect(logger.lines[0]?.fields).not.toHaveProperty("needsPerson");
  });
});
