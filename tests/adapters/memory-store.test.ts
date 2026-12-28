import { describe, expect, it } from "vitest";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import type { AccountState, LedgerEvent } from "../../src/domain/ledger.js";
import { newFundedMarket } from "../../src/domain/market-state.js";
import type { MarketState } from "../../src/domain/market-state.js";
import { LedgerConflict } from "../../src/usecases/errors.js";
import type { OutboxMessage, TenantRepositories } from "../../src/usecases/ports.js";
import { MARKET_1, MARKET_2, RecordingLogger, TENANT_A, TENANT_B } from "../support/fakes.js";

const T0 = new Date("2026-11-01T10:00:00.000Z");
const later = (seconds: number): Date => new Date(T0.getTime() + seconds * 1000);
const META = { correlationId: "corr", causationId: "cause", actor: "test" };

/** A store with the tenant registered, and the tenant's repositories outside any transaction. */
async function setup(tenantId = TENANT_A) {
  const store = new MemoryStore();
  await store.repositories.tenants.provision(tenantId, T0);
  const tenant = await store.forTenant(tenantId);
  if (tenant === null) throw new Error("registered a moment ago");
  return { store, tenant, repos: tenant.repositories };
}

const grant = (grantId: string, amountMicro = 5_000_000): LedgerEvent => ({ type: "CreditsGranted", data: { grantId, amountMicro, reason: "test" } });

function userAccount(userId: string, patch: Partial<AccountState> = {}): AccountState {
  return { streamId: `account:${userId}`, kind: "user", ownerId: userId, marketId: null, balanceMicro: 10, positions: {}, version: 1, ...patch };
}

function botAccount(patch: Partial<AccountState> = {}): AccountState {
  return { streamId: `bot:${MARKET_1}`, kind: "bot", ownerId: "admin-1", marketId: MARKET_1, balanceMicro: 0, positions: { [MARKET_1]: { yesMicro: 9, noMicro: 9 } }, version: 1, ...patch };
}

function marketCopy(marketId = MARKET_1, patch: Partial<MarketState> = {}): MarketState {
  return { ...newFundedMarket(marketId, "admin-1", 1_000_000_000, T0), ...patch };
}

function outboxMessage(id: string, createdAt: Date): OutboxMessage {
  const type = "si.chance.trading.MarketFunded.v1";
  return {
    id,
    aggregateId: MARKET_1,
    subject: `chance.trading.MarketFunded.${TENANT_A}`,
    type,
    payload: { specversion: "1.0", id, source: "/chance/trading", type, subject: `market/${MARKET_1}`, time: createdAt.toISOString(), datacontenttype: "application/json", tenantid: TENANT_A, correlationid: "corr", causationid: "cause", data: {} },
    createdAt,
  };
}

describe("tenants", () => {
  it("knows only registered tenants, and lists them", async () => {
    const store = new MemoryStore();
    expect(await store.forTenant(TENANT_A)).toBeNull();
    expect(await store.repositories.tenants.isRegistered(TENANT_A)).toBe(false);

    await store.repositories.tenants.provision(TENANT_A, T0);
    await store.repositories.tenants.provision(TENANT_A, T0);
    await store.repositories.tenants.provision(TENANT_B, T0);

    expect((await store.forTenant(TENANT_A))?.tenantId).toBe(TENANT_A);
    expect(await store.repositories.tenants.list()).toEqual([TENANT_A, TENANT_B]);
  });

  it("keeps a tenant's status with the version of the event that set it, and applies only a higher version", async () => {
    const store = new MemoryStore();
    const { tenants } = store.repositories;
    await tenants.provision(TENANT_A, T0);
    expect(await tenants.isSuspended(TENANT_A)).toBe(false);

    expect(await tenants.applyStatus(TENANT_A, "suspended", 3)).toBe(true);
    expect(await tenants.isSuspended(TENANT_A)).toBe(true);
    expect(await tenants.isSuspended(TENANT_A.toUpperCase())).toBe(true);
    expect(await tenants.applyStatus(TENANT_A, "active", 2)).toBe(false);
    expect(await tenants.applyStatus(TENANT_A, "active", 3)).toBe(false);
    expect(await tenants.isSuspended(TENANT_A)).toBe(true);
    expect(await tenants.applyStatus(TENANT_A, "active", 4)).toBe(true);
    expect(await tenants.isSuspended(TENANT_A)).toBe(false);
    expect(store.snapshot().tenantStatuses).toEqual({ [TENANT_A]: { status: "active", statusVersion: 4 } });
  });

  it("refuses a status for a tenant that is not registered, and has no answer whether an unknown tenant is suspended", async () => {
    const { tenants } = new MemoryStore().repositories;
    await expect(tenants.applyStatus(TENANT_B, "suspended", 1)).rejects.toThrow("is not registered");
    expect(await tenants.isSuspended(TENANT_B)).toBeNull();
  });

  it("registers an unknown tenant when asked to ensure it", async () => {
    const store = new MemoryStore();
    const tenant = await store.ensureTenant(TENANT_B, T0);
    expect(tenant.tenantId).toBe(TENANT_B);
    expect(await store.repositories.tenants.isRegistered(TENANT_B)).toBe(true);
    await store.ensureTenant(TENANT_B, T0);
    expect(await store.repositories.tenants.list()).toEqual([TENANT_B]);
  });

  it("registers a tenant on first use, and says so once, only with autoProvision", async () => {
    const logger = new RecordingLogger();
    const store = new MemoryStore({ autoProvision: true, logger });
    await store.forTenant(TENANT_A);
    await store.forTenant(TENANT_A);
    expect(await store.repositories.tenants.list()).toEqual([TENANT_A]);
    expect(logger.lines.filter((line) => line.level === "info")).toHaveLength(1);
    expect(logger.lines[0]?.fields).toEqual({ tenantId: TENANT_A });
  });

  it("keeps each tenant's data to itself", async () => {
    const { store, repos } = await setup();
    await repos.accounts.save(userAccount("u1"), T0);
    const other = await store.ensureTenant(TENANT_B, T0);
    expect(await other.repositories.accounts.load("account:u1")).toBeNull();
    expect(await other.repositories.accounts.all()).toEqual([]);
  });
});

describe("ledger", () => {
  it("numbers positions and versions, derives business keys and returns copies", async () => {
    const { repos } = await setup();
    const added = await repos.ledger.append({ streamId: "account:u1", expectedVersion: 0, events: [grant("g1"), grant("g2")], meta: META, recordedAt: T0 });
    expect(added.map((event) => [event.position, event.version, event.businessKey])).toEqual([
      [1, 1, "g1"],
      [2, 2, "g2"],
    ]);
    const next = await repos.ledger.append({ streamId: "account:u2", expectedVersion: 0, events: [grant("g3")], meta: META, recordedAt: later(1) });
    expect(next[0]).toMatchObject({ position: 3, version: 1, streamId: "account:u2", recordedAt: later(1) });

    added[0]!.version = 99;
    expect((await repos.ledger.readStream("account:u1"))[0]?.version).toBe(1);
  });

  it("raises LedgerConflict for a taken version and for a repeated business key, and writes nothing", async () => {
    const { repos } = await setup();
    await repos.ledger.append({ streamId: "account:u1", expectedVersion: 0, events: [grant("g1")], meta: META, recordedAt: T0 });

    const stale = repos.ledger.append({ streamId: "account:u1", expectedVersion: 0, events: [grant("g2")], meta: META, recordedAt: T0 });
    await expect(stale).rejects.toMatchObject({ reason: "version" });
    const twice = repos.ledger.append({ streamId: "account:u2", expectedVersion: 0, events: [grant("g1")], meta: META, recordedAt: T0 });
    await expect(twice).rejects.toBeInstanceOf(LedgerConflict);
    const sameBatch = repos.ledger.append({ streamId: "account:u3", expectedVersion: 0, events: [grant("g9"), grant("g9")], meta: META, recordedAt: T0 });
    await expect(sameBatch).rejects.toMatchObject({ reason: "business_key" });

    expect(await repos.ledger.readAll(0, 10)).toHaveLength(1);
  });

  it("refuses a stream id of another shape and meta that lacks a part", async () => {
    const { repos } = await setup();
    await expect(repos.ledger.append({ streamId: "wallet:u1", expectedVersion: 0, events: [grant("g1")], meta: META, recordedAt: T0 })).rejects.toThrow(/stream id/);
    const noActor = { correlationId: "c", causationId: "k" } as unknown as typeof META;
    await expect(repos.ledger.append({ streamId: "account:u1", expectedVersion: 0, events: [grant("g1")], meta: noActor, recordedAt: T0 })).rejects.toThrow(/meta/);
  });

  it("reads a stream filtered, capped and in either order, finds by key, and pages through the whole ledger", async () => {
    const { repos } = await setup();
    const deposit: LedgerEvent = { type: "DepositCredited", data: { depositId: "d1", amountMicro: 1_000_000 } };
    await repos.ledger.append({ streamId: "account:u1", expectedVersion: 0, events: [grant("g1"), deposit, grant("g2")], meta: META, recordedAt: T0 });
    await repos.ledger.append({ streamId: "account:u2", expectedVersion: 0, events: [grant("g3")], meta: META, recordedAt: T0 });

    expect((await repos.ledger.readStream("account:u1")).map((event) => event.version)).toEqual([1, 2, 3]);
    expect((await repos.ledger.readStream("account:u1", { order: "desc", limit: 2 })).map((event) => event.version)).toEqual([3, 2]);
    expect((await repos.ledger.readStream("account:u1", { types: ["DepositCredited"] })).map((event) => event.businessKey)).toEqual(["d1"]);
    expect(await repos.ledger.findByKey("CreditsGranted", "g3")).toMatchObject({ streamId: "account:u2" });
    expect(await repos.ledger.findByKey("CreditsGranted", "d1")).toBeNull();
    expect((await repos.ledger.readAll(1, 2)).map((event) => event.position)).toEqual([2, 3]);
    await expect(repos.ledger.lockForReplay()).resolves.toBeUndefined();
  });
});

describe("accounts and positions", () => {
  it("stores absolute positions, loads only the wanted ones and drops a position without shares", async () => {
    const { repos } = await setup();
    const positions = { [MARKET_1]: { yesMicro: 5, noMicro: 0 }, [MARKET_2]: { yesMicro: 0, noMicro: 7 } };
    await repos.accounts.save(userAccount("u1", { positions }), T0);

    expect((await repos.accounts.load("account:u1"))?.positions).toEqual(positions);
    expect((await repos.accounts.load("account:u1", { marketIds: [MARKET_2] }))?.positions).toEqual({ [MARKET_2]: positions[MARKET_2] });
    expect((await repos.accounts.load("account:u1", { marketIds: [] }))?.positions).toEqual({});

    await repos.accounts.save(userAccount("u1", { version: 2, balanceMicro: 4, positions: { [MARKET_1]: { yesMicro: 0, noMicro: 0 } } }), T0);
    const saved = await repos.accounts.load("account:u1");
    expect(saved).toMatchObject({ balanceMicro: 4, version: 2 });
    expect(saved?.positions).toEqual({ [MARKET_2]: positions[MARKET_2] });
    expect(await repos.accounts.load("account:nobody")).toBeNull();
  });

  it("refuses what the tables' constraints refuse", async () => {
    const { repos } = await setup();
    await expect(repos.accounts.save(userAccount("u1", { balanceMicro: -1 }), T0)).rejects.toThrow(/balance/);
    await expect(repos.accounts.save(userAccount("u1", { balanceMicro: 1.5 }), T0)).rejects.toThrow(/balance/);
    await expect(repos.accounts.save(userAccount("u1", { version: 0 }), T0)).rejects.toThrow(/version/);
    await expect(repos.accounts.save(userAccount("u1", { marketId: MARKET_1 }), T0)).rejects.toThrow(/market/);
    await expect(repos.accounts.save(userAccount("u1", { positions: { [MARKET_1]: { yesMicro: -1, noMicro: 0 } } }), T0)).rejects.toThrow(/negative/);
    expect(await repos.accounts.all()).toEqual([]);
  });

  it("finds the holders of a market without the bot, adds the streams asked for, and sorts by stream id", async () => {
    const { repos } = await setup();
    const held = { [MARKET_1]: { yesMicro: 3, noMicro: 0 } };
    await repos.accounts.save(userAccount("zed", { positions: held }), T0);
    await repos.accounts.save(userAccount("amy", { positions: held }), T0);
    await repos.accounts.save(userAccount("bob", { positions: { [MARKET_2]: { yesMicro: 1, noMicro: 1 } } }), T0);
    await repos.accounts.save(userAccount("cat"), T0);
    await repos.accounts.save(botAccount(), T0);

    const plain = await repos.accounts.holdersOf(MARKET_1);
    expect(plain.map((account) => account.streamId)).toEqual(["account:amy", "account:zed"]);
    const withExtras = await repos.accounts.holdersOf(MARKET_1, { alsoStreamIds: ["account:cat", "account:amy", "account:ghost"] });
    expect(withExtras.map((account) => account.streamId)).toEqual(["account:amy", "account:cat", "account:zed"]);
    expect(withExtras.every((account) => Object.keys(account.positions).every((id) => id === MARKET_1))).toBe(true);
  });

  it("lists the bot accounts of an owner, every account in order, and clears the lot", async () => {
    const { repos } = await setup();
    await repos.accounts.save(userAccount("u2"), T0);
    await repos.accounts.save(botAccount(), T0);
    await repos.accounts.save(botAccount({ streamId: `bot:${MARKET_2}`, marketId: MARKET_2, ownerId: "someone-else", positions: {} }), T0);

    expect((await repos.accounts.botAccountsOwnedBy("admin-1")).map((account) => account.streamId)).toEqual([`bot:${MARKET_1}`]);
    expect((await repos.accounts.all()).map((account) => account.streamId)).toEqual(["account:u2", `bot:${MARKET_1}`, `bot:${MARKET_2}`]);
    await repos.accounts.clear();
    expect(await repos.accounts.all()).toEqual([]);
  });
});

describe("market copies and offers", () => {
  it("inserts a market once, updates it, and lists by status and id", async () => {
    const { repos } = await setup();
    expect(await repos.marketStates.insert(marketCopy(MARKET_2))).toBe(true);
    expect(await repos.marketStates.insert(marketCopy(MARKET_2, { fundingMicro: 5_000_000 }))).toBe(false);
    expect(await repos.marketStates.insert(marketCopy(MARKET_1))).toBe(true);

    await repos.marketStates.update(marketCopy(MARKET_1, { status: "open", version: 1 }));
    expect((await repos.marketStates.find(MARKET_1))?.status).toBe("open");
    expect((await repos.marketStates.find(MARKET_2))?.fundingMicro).toBe(1_000_000_000);
    expect(await repos.marketStates.find("018f3c1e-7a00-7000-8000-000000000999")).toBeNull();

    expect((await repos.marketStates.listByStatus("funded", { limit: 5, afterId: null })).map((market) => market.marketId)).toEqual([MARKET_2]);
    expect((await repos.marketStates.listByStatus("open", { limit: 5, afterId: MARKET_1 })).map((market) => market.marketId)).toEqual([]);
    expect((await repos.marketStates.findMany([MARKET_2, MARKET_1, "unknown"])).map((market) => market.marketId)).toEqual([MARKET_1, MARKET_2]);
    await expect(repos.marketStates.update(marketCopy("018f3c1e-7a00-7000-8000-000000000999"))).rejects.toThrow(/no row/);
  });

  it("refuses markets that break a constraint", async () => {
    const { repos } = await setup();
    const bad: Array<[Partial<MarketState>, RegExp]> = [
      [{ status: "paused" as MarketState["status"] }, /status/],
      [{ outcome: "YES" }, /outcome/],
      [{ status: "resolved", outcome: null }, /outcome/],
      [{ status: "resolved", outcome: "MAYBE" as MarketState["outcome"] }, /outcome/],
      [{ settledAt: T0 }, /settled/],
      [{ tradeSequence: -1 }, /sequence/],
      [{ fundingMicro: 0 }, /funding/],
      [{ startingPriceMicro: 123 }, /price/],
      [{ question: "" }, /question/],
      [{ question: "q".repeat(201) }, /question/],
    ];
    for (const [patch, message] of bad) await expect(repos.marketStates.insert(marketCopy(MARKET_1, patch))).rejects.toThrow(message);
  });

  it("counts the question in code points: 200 emoji are accepted and 201 are refused", async () => {
    const { repos } = await setup();
    await repos.marketStates.insert(marketCopy(MARKET_1, { question: "\u{1F600}".repeat(200) }));
    expect((await repos.marketStates.find(MARKET_1))?.question).toBe("\u{1F600}".repeat(200));
    await expect(repos.marketStates.insert(marketCopy(MARKET_2, { question: "\u{1F600}".repeat(201) }))).rejects.toThrow(/question/);
  });

  it("keeps one sorted book per market and treats an empty replacement as no book", async () => {
    const { repos } = await setup();
    await repos.marketStates.insert(marketCopy());
    expect(await repos.botOrders.get(MARKET_1)).toEqual({ marketId: MARKET_1, offers: [], pricedOnSequence: null, placedAt: null });

    await repos.botOrders.replace(
      MARKET_1,
      [
        { side: "NO", priceMicro: 600_000, sharesMicro: 10 },
        { side: "YES", priceMicro: 450_000, sharesMicro: 10 },
        { side: "YES", priceMicro: 400_000, sharesMicro: 10 },
      ],
      3,
      later(5),
    );
    const book = await repos.botOrders.get(MARKET_1);
    expect(book.offers.map((offer) => `${offer.side}${offer.priceMicro}`)).toEqual(["YES400000", "YES450000", "NO600000"]);
    expect([book.pricedOnSequence, book.placedAt]).toEqual([3, later(5)]);

    await repos.botOrders.replace(MARKET_1, [], null, later(6));
    expect((await repos.botOrders.get(MARKET_1)).placedAt).toBeNull();
    await repos.botOrders.replace(MARKET_1, [{ side: "YES", priceMicro: 400_000, sharesMicro: 10 }], 4, later(7));
    await repos.botOrders.clear(MARKET_1);
    expect((await repos.botOrders.get(MARKET_1)).offers).toEqual([]);
  });

  it("refuses offers for a market without a copy, with a bad value, or twice at one level", async () => {
    const { repos } = await setup();
    const offer = { side: "YES" as const, priceMicro: 400_000, sharesMicro: 10 };
    await expect(repos.botOrders.replace(MARKET_1, [offer], 1, T0)).rejects.toThrow(/market_state/);
    await repos.marketStates.insert(marketCopy());
    await expect(repos.botOrders.replace(MARKET_1, [{ ...offer, priceMicro: 405_000 }], 1, T0)).rejects.toThrow(/rule/);
    await expect(repos.botOrders.replace(MARKET_1, [{ ...offer, sharesMicro: 0 }], 1, T0)).rejects.toThrow(/rule/);
    await expect(repos.botOrders.replace(MARKET_1, [offer, { ...offer, sharesMicro: 20 }], 1, T0)).rejects.toThrow(/level/);
  });
});

describe("idempotency keys", () => {
  const claim = (repos: TenantRepositories, key: string, requestHash: string) => repos.idempotency.claim({ scope: "funding", key, requestHash, now: T0 });

  it("answers a finished key with its result as JSON, or a mismatch for another request", async () => {
    const { tenant } = await setup();
    await tenant.transaction(async (repos) => {
      expect(await claim(repos, "k1", "h1")).toEqual({ kind: "claimed" });
      await repos.idempotency.complete("funding", "k1", { at: later(2) });
    });
    const again = await tenant.transaction((repos) => claim(repos, "k1", "h1"));
    expect(again).toEqual({ kind: "replay", result: { at: later(2).toISOString() }, createdAt: T0 });
    expect(await tenant.transaction((repos) => claim(repos, "k1", "other"))).toEqual({ kind: "mismatch" });
  });

  it("forgets a claim whose transaction failed, and refuses a second claim or a completion without one", async () => {
    const { tenant, repos } = await setup();
    await expect(
      tenant.transaction(async (inner) => {
        await claim(inner, "k1", "h1");
        throw new Error("rolled back");
      }),
    ).rejects.toThrow("rolled back");
    expect(await tenant.transaction((inner) => claim(inner, "k1", "h1"))).toEqual({ kind: "claimed" });
    await expect(tenant.transaction(async (inner) => {
      await claim(inner, "k2", "h");
      await claim(inner, "k2", "h");
    })).rejects.toThrow(/claimed/);
    await expect(repos.idempotency.complete("funding", "never", 1)).rejects.toThrow(/never claimed/);
  });

  it("purges old keys of the scopes that start with a prefix only", async () => {
    const { tenant, repos } = await setup();
    await tenant.transaction(async (inner) => {
      await inner.idempotency.claim({ scope: "order:u1", key: "old", requestHash: "h", now: T0 });
      await inner.idempotency.complete("order:u1", "old", 1);
      await inner.idempotency.claim({ scope: "order:u1", key: "new", requestHash: "h", now: later(100) });
      await inner.idempotency.complete("order:u1", "new", 1);
      await inner.idempotency.claim({ scope: "funding", key: "old", requestHash: "h", now: T0 });
      await inner.idempotency.complete("funding", "old", 1);
    });
    expect(await repos.idempotency.purge("order:", later(50))).toBe(1);
    expect(await repos.idempotency.purge("order:", later(50))).toBe(0);
    expect((await repos.idempotency.claim({ scope: "funding", key: "old", requestHash: "h", now: T0 })).kind).toBe("replay");
  });
});

describe("shared tables", () => {
  it("hands out unpublished outbox rows in the order of writing, then tracks their fate", async () => {
    const { store } = await setup();
    const rows = store.repositories.outbox;
    expect(await rows.oldestWaiting()).toBeNull();
    await rows.add(outboxMessage("e2", later(20)));
    await rows.add(outboxMessage("e1", later(10)));
    await rows.add(outboxMessage("e3", later(30)));

    const batch = await rows.claimBatch(2);
    expect(batch.map((row) => row.id)).toEqual(["e2", "e1"]);
    expect(batch[0]).toMatchObject({ publishedAt: null, attempts: 0, lastError: null });

    expect(await rows.oldestWaiting()).toEqual(later(20));
    await rows.markPublished("e2", later(40));
    expect(await rows.oldestWaiting()).toEqual(later(10));
    await rows.markFailed("e1", "broker down");
    await rows.markFailed("e1", "broker still down");
    await rows.markPublished("missing", later(40));
    await rows.markFailed("missing", "x");
    const left = await rows.claimBatch(10);
    expect(left.map((row) => row.id)).toEqual(["e1", "e3"]);
    expect(left[0]).toMatchObject({ attempts: 2, lastError: "broker still down" });

    expect(await rows.purgePublished(later(39))).toBe(0);
    expect(await rows.purgePublished(later(41))).toBe(1);
    expect(store.snapshot().outbox.map((row) => row.id)).toEqual(["e1", "e3"]);
  });

  it("lets one caller at a time work under the relay lock and frees it however the work ends", async () => {
    const { store } = await setup();
    let rival: unknown = "not asked";

    const result = await store.withRelayLock(async (outbox) => {
      rival = await store.withRelayLock(() => Promise.resolve("never runs"));
      await outbox.add(outboxMessage("e1", T0));
      return "done";
    });

    expect(result).toBe("done");
    expect(rival).toBeNull();
    expect(store.snapshot().outbox.map((row) => row.id)).toEqual(["e1"]);
    await expect(store.withRelayLock(() => Promise.reject(new Error("work failed")))).rejects.toThrow("work failed");
    expect(await store.withRelayLock(() => Promise.resolve("again"))).toBe("again");
  });

  it("parks an event once per consumer and sequence, lists oldest first, and refuses another message under a parked sequence", async () => {
    const { store } = await setup();
    const parked = store.repositories.parkedEvents;
    const event = (consumer: string, streamSequence: number, seconds: number, payload = `body-${String(streamSequence)}`) => ({
      consumer,
      streamSequence,
      subject: "chance.markets.MarketOpened.t",
      payload,
      reason: "first reason",
      deliveries: 20,
      parkedAt: later(seconds),
    });
    await parked.park(event("market-events", 5, 30));
    await parked.park(event("payment-events", 5, 10));
    await parked.park(event("market-events", 2, 10));

    expect((await parked.list(null, 10)).map((row) => `${row.consumer}#${String(row.streamSequence)}`)).toEqual(["market-events#2", "payment-events#5", "market-events#5"]);
    expect((await parked.list("market-events", 1)).map((row) => row.streamSequence)).toEqual([2]);

    await parked.park({ ...event("market-events", 5, 60), reason: "second reason", deliveries: 21 });
    expect((await parked.list("market-events", 10)).at(-1)).toMatchObject({ reason: "second reason", deliveries: 21, parkedAt: later(60), payload: "body-5" });
    await expect(parked.park(event("market-events", 5, 90, "another body"))).rejects.toThrow("Another event is parked as market-events #5");
    expect((await parked.list("market-events", 10)).at(-1)?.payload).toBe("body-5");

    await parked.remove("market-events", 5);
    await parked.remove("market-events", 99);
    expect((await parked.list(null, 10)).map((row) => `${row.consumer}#${String(row.streamSequence)}`)).toEqual(["market-events#2", "payment-events#5"]);
  });

  it("records an inbox entry once per consumer and event, and purges the old ones", async () => {
    const { store } = await setup();
    const inbox = store.repositories.inbox;
    const entry = { consumer: "market-events", eventId: "ev-1", eventType: "x", processedAt: T0 };
    expect(await inbox.record(entry)).toBe(true);
    expect(await inbox.record(entry)).toBe(false);
    expect(await inbox.record({ ...entry, consumer: "payment-events" })).toBe(true);
    expect(await inbox.record({ ...entry, eventId: "ev-2", processedAt: later(60) })).toBe(true);
    expect(await inbox.purge(later(30))).toBe(2);
    expect(store.snapshot().inbox.map((row) => row.eventId)).toEqual(["ev-2"]);
  });

  it("remembers the first tenant of a market or a withdrawal and refuses a tenant that is not registered", async () => {
    const { store } = await setup();
    await store.repositories.tenants.provision(TENANT_B, T0);
    const { marketDirectory, withdrawalDirectory } = store.repositories;

    expect(await marketDirectory.tenantOf(MARKET_1)).toBeNull();
    expect(await marketDirectory.register(MARKET_1, TENANT_A, T0)).toBe(TENANT_A);
    expect(await marketDirectory.register(MARKET_1, TENANT_B, T0)).toBe(TENANT_A);
    expect(await marketDirectory.tenantOf(MARKET_1)).toBe(TENANT_A);
    expect(await withdrawalDirectory.register("w-1", TENANT_B, T0)).toBe(TENANT_B);
    expect(await withdrawalDirectory.register("w-1", TENANT_A, T0)).toBe(TENANT_B);

    const stranger = "018f3c1e-7a00-7000-8000-0000000000cc";
    await expect(marketDirectory.register(MARKET_2, stranger, T0)).rejects.toThrow(/not registered/);
    await expect(withdrawalDirectory.register("w-2", stranger, T0)).rejects.toThrow(/not registered/);
  });
});

describe("transactions", () => {
  it("keeps what a callback wrote when it ends well and nothing when it throws", async () => {
    const { tenant, repos } = await setup();
    await tenant.transaction(async (inner) => {
      await inner.accounts.save(userAccount("u1"), T0);
      await inner.ledger.append({ streamId: "account:u1", expectedVersion: 0, events: [grant("g1")], meta: META, recordedAt: T0 });
      expect(await inner.accounts.load("account:u1")).not.toBeNull();
    });
    expect(await repos.accounts.load("account:u1")).not.toBeNull();

    await expect(
      tenant.transaction(async (inner) => {
        await inner.accounts.save(userAccount("u2"), T0);
        await inner.outbox.add(outboxMessage("e1", T0));
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await repos.accounts.load("account:u2")).toBeNull();
    expect(await repos.outbox.claimBatch(5)).toEqual([]);
  });

  it("runs shared transactions as one unit and carries on after a failure", async () => {
    const store = new MemoryStore();
    await expect(
      store.transaction(async (shared) => {
        await shared.tenants.provision(TENANT_A, T0);
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await store.repositories.tenants.list()).toEqual([]);
    await store.transaction((shared) => shared.tenants.provision(TENANT_A, T0));
    expect(await store.repositories.tenants.list()).toEqual([TENANT_A]);
  });

  it("lets a call outside a transaction wait for the one running", async () => {
    const { tenant, repos } = await setup();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const running = tenant.transaction(async (inner) => {
      await inner.accounts.save(userAccount("u1"), T0);
      await gate;
    });
    const waiting = repos.accounts.save(userAccount("u2"), T0);
    release();
    await Promise.all([running, waiting]);
    expect((await repos.accounts.all()).map((account) => account.streamId)).toEqual(["account:u1", "account:u2"]);
  });

  it("hands out copies, so changing a result or a snapshot changes nothing stored", async () => {
    const { store, repos } = await setup();
    await repos.accounts.save(userAccount("u1", { positions: { [MARKET_1]: { yesMicro: 1, noMicro: 1 } } }), T0);
    const loaded = await repos.accounts.load("account:u1");
    loaded!.balanceMicro = 999;
    loaded!.positions[MARKET_1]!.yesMicro = 999;
    store.snapshot().tenantData[TENANT_A]!.accounts.length = 0;
    expect(await repos.accounts.load("account:u1")).toMatchObject({ balanceMicro: 10, positions: { [MARKET_1]: { yesMicro: 1, noMicro: 1 } } });
  });
});
