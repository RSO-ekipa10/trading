import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryEventPublisher } from "../../src/adapters/memory/memory-publisher.js";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import { OutboxRelay } from "../../src/adapters/outbox/relay.js";
import type { RelayOptions } from "../../src/adapters/outbox/relay.js";
import { DAY_MS, inboxRetentionFor, streamMaxAgeMs } from "../../src/adapters/retention.js";
import type { CloudEvent } from "../../src/domain/events.js";
import type { Store } from "../../src/usecases/ports.js";
import { DEBIT_SCOPE, FUNDING_SCOPE, ORDER_KEY_RETENTION_MS, orderScope } from "../../src/usecases/support.js";
import { RecordingLogger, TENANT_A, TENANT_B, TestClock } from "../support/fakes.js";

const MAX_AGE_DAYS = 7;

function setup(overrides: Partial<RelayOptions> = {}) {
  const store = new MemoryStore();
  const publisher = new MemoryEventPublisher();
  const clock = new TestClock();
  const logger = new RecordingLogger();
  const relay = new OutboxRelay({ store, publisher, clock, logger, pollMs: 100, streamMaxAgeMs: streamMaxAgeMs(MAX_AGE_DAYS), ...overrides });
  /** `stamp` is the application's clock in seconds; the order of writing is what counts, not the stamp. */
  const write = (id: string, stamp = 0) =>
    store.repositories.outbox.add({
      id,
      aggregateId: "market-1",
      subject: `chance.trading.MarketFunded.${id}`,
      type: "si.chance.trading.MarketFunded.v1",
      payload: { id } as CloudEvent<unknown>,
      createdAt: new Date(clock.now().getTime() + stamp * 1000),
    });
  const published = (): string[] => publisher.published.map((message) => message.messageId);
  const pending = (): string[] => store.snapshot().outbox.filter((row) => row.publishedAt === null).map((row) => row.id);
  return { store, publisher, clock, logger, relay, write, published, pending };
}

describe("OutboxRelay.runOnce", () => {
  it("publishes in the order of writing, under the event id, and marks the rows with the clock's time", async () => {
    const { relay, write, publisher, store, clock } = setup();
    await write("late-stamp", 30);
    await write("early-stamp", 1);

    expect(await relay.runOnce()).toEqual({ published: 2, failed: false });

    expect(publisher.published.map((message) => [message.messageId, message.subject])).toEqual([
      ["late-stamp", "chance.trading.MarketFunded.late-stamp"],
      ["early-stamp", "chance.trading.MarketFunded.early-stamp"],
    ]);
    expect(store.snapshot().outbox.map((row) => row.publishedAt)).toEqual([clock.now(), clock.now()]);
  });

  it("sends a row once", async () => {
    const { relay, write, published } = setup();
    await write("a");
    await relay.runOnce();

    expect(await relay.runOnce()).toEqual({ published: 0, failed: false });
    expect(published()).toEqual(["a"]);
  });

  it("ends the batch at a refusal, counts the attempt and sends on in the same order next time", async () => {
    const { relay, write, publisher, store, logger, published } = setup();
    await write("a");
    await write("b");
    publisher.failNext = 1;

    expect(await relay.runOnce()).toEqual({ published: 0, failed: true });

    expect(store.snapshot().outbox.map((row) => [row.id, row.attempts, row.lastError])).toEqual([
      ["a", 1, "The in-memory publisher was told to fail"],
      ["b", 0, null],
    ]);
    expect(logger.messages("warn")).toEqual(["Publishing an event failed"]);
    expect(await relay.runOnce()).toEqual({ published: 2, failed: false });
    expect(published()).toEqual(["a", "b"]);
  });

  it("keeps what went out before a later row is refused", async () => {
    const { relay, write, publisher, pending } = setup();
    for (const id of ["a", "b", "c"]) await write(id);
    const send = publisher.publish.bind(publisher);
    publisher.publish = (subject, event, messageId) => (messageId === "b" ? Promise.reject(new Error("broker down")) : send(subject, event, messageId));

    expect(await relay.runOnce()).toEqual({ published: 1, failed: true });

    expect(pending()).toEqual(["b", "c"]);
  });

  it("stores a refusal that is not an Error as its text", async () => {
    const { relay, write, publisher, store } = setup();
    await write("a");
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- a client library may reject with a string
    publisher.publish = () => Promise.reject("plain text");

    await relay.runOnce();

    expect(store.snapshot().outbox[0]?.lastError).toBe("plain text");
  });

  it("reads at most one batch per poll", async () => {
    const { relay, write, published } = setup({ batchSize: 2 });
    for (const id of ["a", "b", "c"]) await write(id);

    expect((await relay.runOnce()).published).toBe(2);
    expect((await relay.runOnce()).published).toBe(1);
    expect(published()).toEqual(["a", "b", "c"]);
  });
});

describe("OutboxRelay and the relay lock", () => {
  it("opens no transaction while it publishes", async () => {
    const { relay, write, publisher, store } = setup();
    await write("a");
    const open = vi.spyOn(store, "transaction");
    const during: number[] = [];
    const send = publisher.publish.bind(publisher);
    publisher.publish = (subject, event, messageId) => {
      during.push(open.mock.calls.length);
      return send(subject, event, messageId);
    };

    await relay.runOnce();

    expect(during).toEqual([0]);
    expect(open).not.toHaveBeenCalled();
  });

  it("lets a second relay on the same store do nothing while the first one publishes", async () => {
    const first = setup();
    const second = new OutboxRelay({ store: first.store, publisher: first.publisher, clock: first.clock, logger: first.logger, pollMs: 100, streamMaxAgeMs: streamMaxAgeMs(MAX_AGE_DAYS) });
    await first.write("a");
    await first.write("b");
    let rival: Awaited<ReturnType<typeof second.runOnce>> | undefined;
    const send = first.publisher.publish.bind(first.publisher);
    first.publisher.publish = async (subject, event, messageId) => {
      rival ??= await second.runOnce();
      await send(subject, event, messageId);
    };

    expect(await first.relay.runOnce()).toEqual({ published: 2, failed: false });

    expect(rival).toEqual({ published: 0, failed: false });
    expect(first.published()).toEqual(["a", "b"]);
  });

  it("publishes nothing, and says it did not fail, while another instance holds the lock", async () => {
    const { relay, write, store, published } = setup();
    await write("a");
    store.withRelayLock = () => Promise.resolve(null);

    expect(await relay.runOnce()).toEqual({ published: 0, failed: false });
    expect(published()).toEqual([]);
  });

  it("takes the lock again after a refusal", async () => {
    const { relay, write, publisher, published } = setup();
    await write("a");
    publisher.failNext = 1;
    await relay.runOnce();

    expect(await relay.runOnce()).toEqual({ published: 1, failed: false });
    expect(published()).toEqual(["a"]);
  });
});

describe("OutboxRelay in the background", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("polls, backs off after a refusal, goes on and stops for good", async () => {
    const { relay, write, publisher, published } = setup();
    publisher.failNext = 1;
    await write("a");

    relay.start();
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(published()).toEqual([]);

    // One failure waits between 100 and 200 ms.
    await vi.advanceTimersByTimeAsync(200);
    expect(published()).toEqual(["a"]);

    await write("b");
    await vi.advanceTimersByTimeAsync(100);
    expect(published()).toEqual(["a", "b"]);

    await relay.stop();
    await write("c");
    await vi.advanceTimersByTimeAsync(1000);
    expect(published()).toEqual(["a", "b"]);
  });

  it("does not wait after a full batch", async () => {
    const { relay, write, published } = setup({ pollMs: 10_000, batchSize: 2 });
    for (const id of ["a", "b", "c"]) await write(id);

    relay.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(published()).toEqual(["a", "b", "c"]);
    await relay.stop();
  });

  it("keeps going when the outbox cannot be read", async () => {
    const { store, publisher, clock, logger, write, published } = setup();
    let down = true;
    const flaky: Store = { ...store, repositories: store.repositories, withRelayLock: (work) => (down ? Promise.reject(new Error("database down")) : store.withRelayLock(work)) } as Store;
    const relay = new OutboxRelay({ store: flaky, publisher, clock, logger, pollMs: 100, streamMaxAgeMs: streamMaxAgeMs(MAX_AGE_DAYS) });
    await write("a");

    relay.start();
    await vi.advanceTimersByTimeAsync(300);
    expect(logger.messages("error")).toContain("The outbox relay could not read the outbox");
    expect(published()).toEqual([]);

    down = false;
    await vi.advanceTimersByTimeAsync(5000);
    expect(published()).toEqual(["a"]);
    await relay.stop();
  });

  it("keeps publishing when deleting old events fails", async () => {
    const { relay, write, store, logger, published } = setup();
    store.repositories.outbox.purgePublished = () => Promise.reject(new Error("purge failed"));
    await write("a");

    relay.start();
    await vi.advanceTimersByTimeAsync(100);
    await write("b");
    await vi.advanceTimersByTimeAsync(100);

    expect(published()).toEqual(["a", "b"]);
    expect(logger.messages("warn")).toContain("The outbox relay could not delete old published events");
    await relay.stop();
  });
});

describe("OutboxRelay.purgeIfDue", () => {
  it("deletes published rows only once they are older than the stream's max age", async () => {
    const { relay, write, store, clock } = setup({ purgeEveryMs: 1 });
    await write("a");
    await write("b");
    await relay.runOnce();

    clock.advanceMs(MAX_AGE_DAYS * DAY_MS - 1000);
    expect(await relay.purgeIfDue()).toBe(0);
    expect(store.snapshot().outbox).toHaveLength(2);

    clock.advanceMs(2000);
    expect(await relay.purgeIfDue()).toBe(2);
    expect(store.snapshot().outbox).toEqual([]);
  });

  it("follows the configured max age", async () => {
    const { relay, write, store, clock, logger } = setup({ streamMaxAgeMs: streamMaxAgeMs(30) });
    await write("a");
    await relay.runOnce();

    clock.advanceMs(29 * DAY_MS);
    expect(await relay.purgeIfDue()).toBe(0);
    clock.advanceMs(2 * DAY_MS);
    expect(await relay.purgeIfDue()).toBe(1);
    expect(store.snapshot().outbox).toEqual([]);
    expect(logger.messages("info")).toContain("Deleted published events from the outbox");
  });

  it("never deletes a row that was not published, however old", async () => {
    const { relay, write, publisher, store, clock } = setup();
    await write("stuck");
    publisher.failNext = 1;
    await relay.runOnce();

    clock.advanceMs(60 * DAY_MS);

    expect(await relay.purgeIfDue()).toBe(0);
    expect(store.snapshot().outbox).toHaveLength(1);
  });

  it("runs at most once per interval, and the first call always runs", async () => {
    const { relay, store, clock } = setup();
    const purge = vi.spyOn(store.repositories.outbox, "purgePublished");

    await relay.purgeIfDue();
    await relay.purgeIfDue();
    expect(purge).toHaveBeenCalledTimes(1);

    clock.advanceMs(3_599_000);
    await relay.purgeIfDue();
    expect(purge).toHaveBeenCalledTimes(1);

    clock.advanceMs(1000);
    await relay.purgeIfDue();
    expect(purge).toHaveBeenCalledTimes(2);
  });

  it("deletes inbox entries on the same timer, after the max age and a day", async () => {
    const { relay, store, clock, logger } = setup();
    const retention = inboxRetentionFor(streamMaxAgeMs(MAX_AGE_DAYS));
    expect(retention).toBe((MAX_AGE_DAYS + 1) * DAY_MS);
    const entry = (eventId: string, ageMs: number) => ({ consumer: "market-events", eventId, eventType: "t", processedAt: new Date(clock.now().getTime() - ageMs) });
    await store.repositories.inbox.record(entry("old", retention + 1000));
    await store.repositories.inbox.record(entry("recent", retention - 1000));

    await relay.purgeIfDue();

    expect(store.snapshot().inbox.map((row) => row.eventId)).toEqual(["recent"]);
    expect(logger.messages("info")).toContain("Deleted old entries of the inbox");
  });

  it("takes the inbox retention it is given", async () => {
    const { relay, store, clock } = setup({ inboxRetentionMs: 1000 });
    await store.repositories.inbox.record({ consumer: "market-events", eventId: "e", eventType: "t", processedAt: new Date(clock.now().getTime() - 2000) });

    await relay.purgeIfDue();

    expect(store.snapshot().inbox).toEqual([]);
  });
});

describe("OutboxRelay.purgeIfDue when a step fails", () => {
  const DOWN = new Error("statement timeout");

  it.each(["published events", "inbox entries", "order keys"])("says that the %s stay, and still deletes the rest", async (failing) => {
    const { relay, write, store, clock, logger } = setup();
    await write("sent");
    await relay.runOnce();
    await store.repositories.inbox.record({ consumer: "market-events", eventId: "e", eventType: "t", processedAt: clock.now() });
    const tenant = await store.ensureTenant(TENANT_A, clock.now());
    await tenant.transaction(async ({ idempotency }) => {
      await idempotency.claim({ scope: orderScope("trader-1"), key: "order-key-1", requestHash: "hash", now: clock.now() });
      await idempotency.complete(orderScope("trader-1"), "order-key-1", { ok: true });
    });
    clock.advanceMs((MAX_AGE_DAYS + 2) * DAY_MS);
    if (failing === "published events") store.repositories.outbox.purgePublished = () => Promise.reject(DOWN);
    if (failing === "inbox entries") store.repositories.inbox.purge = () => Promise.reject(DOWN);
    if (failing === "order keys") store.repositories.tenants.list = () => Promise.reject(DOWN);

    await relay.purgeIfDue();

    const { outbox, inbox, tenantData } = store.snapshot();
    const left = { "published events": outbox.length, "inbox entries": inbox.length, "order keys": tenantData[TENANT_A]?.idempotency.length };
    expect(left).toEqual({ "published events": 0, "inbox entries": 0, "order keys": 0, [failing]: 1 });
    expect(logger.messages("warn")).toEqual([`The outbox relay could not delete old ${failing}`]);
  });
});

describe("OutboxRelay.purgeIfDue and the keys of orders", () => {
  async function storeKey(context: ReturnType<typeof setup>, tenantId: string, scope: string, key: string): Promise<void> {
    const tenant = await context.store.ensureTenant(tenantId, context.clock.now());
    await tenant.transaction(async (repositories) => {
      const claim = await repositories.idempotency.claim({ scope, key, requestHash: `hash-${key}`, now: context.clock.now() });
      expect(claim.kind).toBe("claimed");
      await repositories.idempotency.complete(scope, key, { ok: true });
    });
  }

  const keysOf = (context: ReturnType<typeof setup>, tenantId: string): string[] =>
    (context.store.snapshot().tenantData[tenantId]?.idempotency ?? []).map((row) => `${row.scope}/${row.key}`).sort();

  it("deletes the order keys of every tenant after seven days and leaves funding and debit keys", async () => {
    const context = setup();
    expect(ORDER_KEY_RETENTION_MS).toBe(7 * DAY_MS);
    await storeKey(context, TENANT_A, orderScope("trader-1"), "order-key-old");
    await storeKey(context, TENANT_A, FUNDING_SCOPE, "funding-key");
    await storeKey(context, TENANT_B, orderScope("trader-2"), "order-key-old-b");
    await storeKey(context, TENANT_B, DEBIT_SCOPE, "debit-key");
    context.clock.advanceMs(6 * DAY_MS);
    await storeKey(context, TENANT_A, orderScope("trader-1"), "order-key-new");
    context.clock.advanceMs(2 * DAY_MS);

    await context.relay.purgeIfDue();

    expect(keysOf(context, TENANT_A)).toEqual([`${FUNDING_SCOPE}/funding-key`, `${orderScope("trader-1")}/order-key-new`].sort());
    expect(keysOf(context, TENANT_B)).toEqual([`${DEBIT_SCOPE}/debit-key`]);
    expect(context.logger.messages("info")).toContain("Deleted old idempotency keys of orders");
  });

  it("takes the retention it is given, on the same timer", async () => {
    const context = setup({ orderKeyRetentionMs: 1000 });
    await storeKey(context, TENANT_A, orderScope("trader-1"), "order-key-1");
    context.clock.advanceMs(5000);
    await context.relay.purgeIfDue();
    expect(keysOf(context, TENANT_A)).toEqual([]);

    await storeKey(context, TENANT_A, orderScope("trader-1"), "order-key-2");
    context.clock.advanceMs(5000);
    await context.relay.purgeIfDue();
    expect(keysOf(context, TENANT_A)).toEqual([`${orderScope("trader-1")}/order-key-2`]);
  });

  it("goes on with the other tenants when one cannot be reached, and names it", async () => {
    const context = setup();
    await storeKey(context, TENANT_A, orderScope("trader-1"), "order-key-a");
    await storeKey(context, TENANT_B, orderScope("trader-2"), "order-key-b");
    context.clock.advanceMs(8 * DAY_MS);
    const lookup = context.store.forTenant.bind(context.store);
    context.store.forTenant = (tenantId) => (tenantId === TENANT_A ? Promise.reject(new Error("schema is locked")) : lookup(tenantId));

    await expect(context.relay.purgeIfDue()).resolves.toBe(0);

    expect(keysOf(context, TENANT_A)).toEqual([`${orderScope("trader-1")}/order-key-a`]);
    expect(keysOf(context, TENANT_B)).toEqual([]);
    const warning = context.logger.lines.find((line) => line.level === "warn");
    expect(warning?.message).toBe("The relay could not delete old idempotency keys of orders");
    expect(warning?.fields).toMatchObject({ tenantId: TENANT_A });
  });
});
