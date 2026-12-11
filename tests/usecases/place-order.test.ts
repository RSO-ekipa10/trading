import { describe, expect, it } from "vitest";
import { Forbidden, IdempotencyKeyReused, InsufficientCredits, LedgerConflict, MarketNotOpen, NotFound, OrdersPaused, PriceLimitExceeded, TenantNotReady, UseCaseError, ValidationFailed } from "../../src/usecases/errors.js";
import { PlaceOrder } from "../../src/usecases/place-order.js";
import { CREATOR, CREDIT, MARKET_1, TENANT_A, TENANT_B, TRADER, accountsOf, balanceOf, createCore, expectReplayEqual, fundInput, grant, marketClosed, marketOpened, marketResolved, openMarket, order, putOffers, systemValue, tenantAdmin, trader, wrapRepositories } from "./core.js";
import type { Core } from "./core.js";

const SECOND_TRADER = "trader-2";
const UNKNOWN_MARKET = "018f3c1e-7a00-7000-8000-000000000999";
const UNREGISTERED_TENANT = "018f3c1e-7a00-7000-8000-0000000000cc";
const HOUR_MS = 3_600_000;

/** An open market funded with 1000 credits and quoted with the default book, and a trader who holds 500 credits. */
async function marketWithTrader(): Promise<Core> {
  const core = await createCore();
  await openMarket(core);
  await grant(core, TRADER, 500);
  return core;
}

const tenantData = (core: Core) => core.store.snapshot().tenantData[TENANT_A];
const copyOf = (core: Core) => tenantData(core)?.marketStates.find((market) => market.marketId === MARKET_1);
const bookOf = (core: Core) => tenantData(core)?.botOrders[0];
const streamOf = (core: Core, streamId: string) => accountsOf(core).find((account) => account.streamId === streamId);
const ledgerOf = (core: Core) => tenantData(core)?.ledger ?? [];
const publishedTrades = (core: Core) => core.store.snapshot().outbox.filter((row) => row.type === "si.chance.trading.TradeExecuted.v1");
const orderKeys = (core: Core) => (tenantData(core)?.idempotency ?? []).filter((row) => row.scope.startsWith("order:"));

/** The error a promise ends with; the test fails when it resolves. */
async function failure(attempt: Promise<unknown>): Promise<UseCaseError> {
  const outcome = await attempt.then(
    () => null,
    (error: unknown) => error,
  );
  expect(outcome).toBeInstanceOf(UseCaseError);
  return outcome as UseCaseError;
}

describe("GetQuote", () => {
  const quote = (core: Core, input: { marketId?: string; side?: string; amount?: number; tenantId?: string; admin?: boolean } = {}) =>
    core.useCases.getQuote.execute({
      actor: input.admin ? tenantAdmin() : trader(TRADER, input.tenantId),
      marketId: input.marketId ?? MARKET_1,
      side: input.side ?? "YES",
      amount: input.amount ?? 8,
    });

  it("plans the fills from the cheapest offer and changes nothing", async () => {
    const core = await marketWithTrader();
    const before = core.store.snapshot();

    const answer = await quote(core, { amount: 8 });

    expect(answer).toEqual({
      marketId: MARKET_1,
      side: "YES",
      amount: 8,
      sharesMicro: 20 * CREDIT,
      costMicro: 8 * CREDIT,
      averagePriceMicro: 400_000,
      worstPriceMicro: 400_000,
      fills: [{ priceMicro: 400_000, sharesMicro: 20 * CREDIT, costMicro: 8 * CREDIT }],
      tradeSequence: 0,
      quotedAt: core.clock.now(),
    });
    expect(core.store.snapshot()).toEqual(before);
  });

  it("goes up a level when the cheapest is used up, and prices NO from the NO offers", async () => {
    const core = await marketWithTrader();

    const yes = await quote(core, { amount: 50 });
    const no = await quote(core, { amount: 24, side: "NO" });

    expect(yes.fills).toEqual([
      { priceMicro: 400_000, sharesMicro: 100 * CREDIT, costMicro: 40 * CREDIT },
      { priceMicro: 450_000, sharesMicro: 22_222_222, costMicro: 10 * CREDIT },
    ]);
    expect(yes).toMatchObject({ sharesMicro: 122_222_222, costMicro: 50 * CREDIT, worstPriceMicro: 450_000, averagePriceMicro: 409_091 });
    expect(no).toMatchObject({ side: "NO", sharesMicro: 40 * CREDIT, averagePriceMicro: 600_000 });
  });

  it("is open to a tenant admin", async () => {
    const core = await marketWithTrader();

    expect(await quote(core, { admin: true, amount: 40 })).toMatchObject({ sharesMicro: 100 * CREDIT, costMicro: 40 * CREDIT });
  });

  it("refuses more than the offers can absorb and says how much they can", async () => {
    const core = await marketWithTrader();

    const refused = await failure(quote(core, { amount: 131 }));

    expect(refused).toMatchObject({ kind: "conflict", code: "insufficient_liquidity", details: { maxAmount: 130 } });
    expect(await quote(core, { amount: 130 })).toMatchObject({ costMicro: 130 * CREDIT, tradeSequence: 0 });
  });

  it.each<[string, { marketId?: string; side?: string; amount?: number }, string]>([
    ["a market id that is no UUID", { marketId: "x" }, "marketId"],
    ["a side that is neither YES nor NO", { side: "MAYBE" }, "side"],
    ["an amount of zero", { amount: 0 }, "amount"],
  ])("refuses %s", async (_what, input, field) => {
    const core = await marketWithTrader();

    const refused = await failure(quote(core, input));

    expect(refused).toBeInstanceOf(ValidationFailed);
    expect(refused.fields.map((error) => error.field)).toEqual([field]);
  });

  it("does not know a market that does not exist or belongs to another tenant, and waits for a tenant that is not set up", async () => {
    const core = await marketWithTrader();

    expect(await failure(quote(core, { marketId: UNKNOWN_MARKET }))).toBeInstanceOf(NotFound);
    expect(await failure(quote(core, { tenantId: TENANT_B }))).toBeInstanceOf(NotFound);
    expect(await failure(quote(core, { tenantId: UNREGISTERED_TENANT }))).toBeInstanceOf(TenantNotReady);
  });

  it("refuses a market until it is open and again once its close time has come", async () => {
    const core = await createCore();
    await grant(core, CREATOR, 1000);
    await core.useCases.fundMarket.execute(fundInput());

    expect(await failure(quote(core))).toMatchObject({ code: "market_not_open", details: { marketStatus: "funded" } });
    await core.useCases.recordMarketEvent.execute(marketOpened(core, { closeTime: new Date(core.clock.now().getTime() + HOUR_MS) }));
    await putOffers(core, MARKET_1, [{ side: "YES", priceMicro: 500_000, sharesMicro: 100 * CREDIT }]);
    expect(await quote(core, { amount: 10 })).toMatchObject({ costMicro: 10 * CREDIT });

    core.clock.advanceMs(HOUR_MS);
    expect(await failure(quote(core))).toBeInstanceOf(MarketNotOpen);
  });
});

describe("PlaceOrder: buying", () => {
  it("spends exactly the amount: shares and credits move, the sequence advances and one TradeExecuted is queued", async () => {
    const core = await marketWithTrader();
    const worth = systemValue(core);

    const { result, replayed } = await order(core, TRADER, { amount: 16, key: "first-order-1" });

    expect(replayed).toBe(false);
    expect(result).toEqual({
      tradeId: expect.any(String) as string,
      marketId: MARKET_1,
      side: "YES",
      amount: 16,
      sharesMicro: 40 * CREDIT,
      costMicro: 16 * CREDIT,
      averagePriceMicro: 400_000,
      worstPriceMicro: 400_000,
      fills: [{ priceMicro: 400_000, sharesMicro: 40 * CREDIT, costMicro: 16 * CREDIT }],
      tradeSequence: 1,
      executedAt: core.clock.now(),
      balanceMicro: 484 * CREDIT,
      position: { marketId: MARKET_1, yesMicro: 40 * CREDIT, noMicro: 0 },
    });
    expect(streamOf(core, `account:${TRADER}`)?.positions).toEqual({ [MARKET_1]: { yesMicro: 40 * CREDIT, noMicro: 0 } });
    expect(streamOf(core, `bot:${MARKET_1}`)).toMatchObject({ balanceMicro: 16 * CREDIT, positions: { [MARKET_1]: { yesMicro: 960 * CREDIT, noMicro: 1000 * CREDIT } } });
    expect(copyOf(core)?.tradeSequence).toBe(1);
    expect(systemValue(core)).toBe(worth);
    await expectReplayEqual(core);
  });

  it("leaves what the offers have left in the book, still priced on the sequence they were quoted on", async () => {
    const core = await marketWithTrader();

    await order(core, TRADER, { amount: 16 });

    expect(bookOf(core)).toMatchObject({ pricedOnSequence: 0 });
    expect(bookOf(core)?.offers).toEqual([
      { side: "YES", priceMicro: 400_000, sharesMicro: 60 * CREDIT },
      { side: "YES", priceMicro: 450_000, sharesMicro: 200 * CREDIT },
      { side: "NO", priceMicro: 600_000, sharesMicro: 100 * CREDIT },
      { side: "NO", priceMicro: 650_000, sharesMicro: 200 * CREDIT },
    ]);
  });

  it("publishes the trade with the ids of the request and the YES-equivalent price", async () => {
    const core = await marketWithTrader();

    const { result } = await order(core, TRADER, { side: "NO", amount: 24 });

    const [row, ...others] = publishedTrades(core);
    expect(others).toEqual([]);
    expect(row).toMatchObject({
      subject: `chance.trading.TradeExecuted.${TENANT_A}`,
      aggregateId: MARKET_1,
      payload: {
        subject: `market/${MARKET_1}`,
        correlationid: `corr-${TRADER}`,
        causationid: `req-${TRADER}`,
        data: {
          tradeId: result.tradeId,
          marketId: MARKET_1,
          userId: TRADER,
          side: "NO",
          sharesMicro: 40 * CREDIT,
          costMicro: 24 * CREDIT,
          averagePriceMicro: 600_000,
          lastPriceMicro: 600_000,
          yesPriceMicro: 400_000,
          tradeSequence: 1,
          executedAt: core.clock.now().toISOString(),
        },
      },
    });
    expect(streamOf(core, `bot:${MARKET_1}`)?.positions[MARKET_1]).toEqual({ yesMicro: 1000 * CREDIT, noMicro: 960 * CREDIT });
  });

  it("records one event on each stream, as the user, in contiguous versions", async () => {
    const core = await marketWithTrader();

    const first = await order(core, TRADER, { amount: 10 });
    const second = await order(core, TRADER, { amount: 10 });

    const versions = (streamId: string) => ledgerOf(core).filter((event) => event.streamId === streamId).map((event) => `${event.type}@${event.version}`);
    expect(versions(`account:${TRADER}`)).toEqual(["CreditsGranted@1", "SharesBought@2", "SharesBought@3"]);
    expect(versions(`bot:${MARKET_1}`)).toEqual(["BotFunded@1", "BotSharesSold@2", "BotSharesSold@3"]);
    const bought = ledgerOf(core).find((event) => event.type === "SharesBought");
    expect(bought).toMatchObject({ businessKey: first.result.tradeId, meta: { actor: TRADER, correlationId: `corr-${TRADER}`, causationId: `req-${TRADER}` } });
    expect(ledgerOf(core).filter((event) => event.type === "BotSharesSold").at(-1)).toMatchObject({ businessKey: second.result.tradeId, data: { pairsCreatedMicro: 0, tradeSequence: 2 } });
  });

  it("goes up the levels and drops a level the order used up", async () => {
    const core = await marketWithTrader();
    const worth = systemValue(core);

    const { result } = await order(core, TRADER, { amount: 50 });

    expect(result.fills).toHaveLength(2);
    expect(result).toMatchObject({ sharesMicro: 122_222_222, worstPriceMicro: 450_000, balanceMicro: 450 * CREDIT });
    expect(bookOf(core)?.offers.filter((offer) => offer.side === "YES")).toEqual([{ side: "YES", priceMicro: 450_000, sharesMicro: 177_777_778 }]);
    expect(systemValue(core)).toBe(worth);
  });

  it("can take everything the offers of a side hold", async () => {
    const core = await marketWithTrader();

    const { result } = await order(core, TRADER, { amount: 130 });

    expect(result.costMicro).toBe(130 * CREDIT);
    expect(bookOf(core)?.offers.map((offer) => offer.side)).toEqual(["NO", "NO"]);
  });

  it("makes the pairs the bot lacks from its credits, so no account goes below zero", async () => {
    const core = await createCore();
    const halves = (yes: number) => [
      { side: "YES" as const, priceMicro: 500_000, sharesMicro: yes * CREDIT },
      { side: "NO" as const, priceMicro: 500_000, sharesMicro: 100 * CREDIT },
    ];
    await openMarket(core, { credits: 100, offers: halves(100) });
    await grant(core, TRADER, 100);
    await grant(core, SECOND_TRADER, 100);
    const worth = systemValue(core);

    await order(core, TRADER, { amount: 50 });
    // The bot sold all its YES shares; the 50 credits it was paid back another 50 offered ones.
    await putOffers(core, MARKET_1, halves(50));
    await order(core, SECOND_TRADER, { amount: 25 });

    expect(streamOf(core, `bot:${MARKET_1}`)).toMatchObject({ balanceMicro: 25 * CREDIT, positions: { [MARKET_1]: { yesMicro: 0, noMicro: 150 * CREDIT } } });
    expect(streamOf(core, `account:${SECOND_TRADER}`)?.positions).toEqual({ [MARKET_1]: { yesMicro: 50 * CREDIT, noMicro: 0 } });
    const created = ledgerOf(core).flatMap((event) => (event.type === "BotSharesSold" ? [event.data.pairsCreatedMicro] : []));
    expect(created).toEqual([0, 50 * CREDIT]);
    expect(systemValue(core)).toBe(worth);
    await expectReplayEqual(core);
  });

  it("buys nothing and stores no key when the offers cannot absorb the amount", async () => {
    const core = await marketWithTrader();
    const before = core.store.snapshot();

    const refused = await failure(order(core, TRADER, { amount: 131, key: "too-much-key" }));

    expect(refused).toMatchObject({ code: "insufficient_liquidity", details: { maxAmount: 130 } });
    expect(core.store.snapshot()).toEqual(before);
  });

  it("refuses an amount above the balance and says what the balance is worth, also for a user with no account", async () => {
    const core = await marketWithTrader();
    const before = core.store.snapshot();

    const poor = await failure(order(core, TRADER, { amount: 501 }));
    const stranger = await failure(order(core, "nobody", { amount: 5 }));

    expect(poor).toBeInstanceOf(InsufficientCredits);
    expect(poor.details).toEqual({ withdrawableCredits: 500 });
    expect(stranger.details).toEqual({ withdrawableCredits: 0 });
    expect(core.store.snapshot()).toEqual(before);
  });

  it("sells an offer once when two orders reach for it", async () => {
    const core = await createCore();
    await openMarket(core, { offers: [{ side: "YES", priceMicro: 400_000, sharesMicro: 100 * CREDIT }, { side: "NO", priceMicro: 600_000, sharesMicro: 100 * CREDIT }] });
    await grant(core, TRADER, 100);
    await grant(core, SECOND_TRADER, 100);

    const [won, lost] = await Promise.allSettled([order(core, TRADER, { amount: 30 }), order(core, SECOND_TRADER, { amount: 30 })]);

    expect(won?.status).toBe("fulfilled");
    expect(lost).toMatchObject({ status: "rejected", reason: { code: "insufficient_liquidity", details: { maxAmount: 10 } } });
    expect(copyOf(core)?.tradeSequence).toBe(1);
    expect(balanceOf(core, SECOND_TRADER)).toBe(100 * CREDIT);
  });
});

describe("PlaceOrder: the price limit (DM-18)", () => {
  // 50 credits buy 100 shares at 0.40 and 22.222222 at 0.45: 409091 per share on average, rounded up.
  const AVERAGE = 409_091;

  it("refuses an order whose average price is above the limit and sends a fresh quote along", async () => {
    const core = await marketWithTrader();
    const before = core.store.snapshot();

    const refused = await failure(order(core, TRADER, { amount: 50, key: "limit-key-1", maxAveragePriceMicro: 400_000 }));

    expect(refused).toBeInstanceOf(PriceLimitExceeded);
    expect(refused.details).toMatchObject({
      averagePriceMicro: AVERAGE,
      maxAveragePriceMicro: 400_000,
      quote: { marketId: MARKET_1, side: "YES", amount: 50, sharesMicro: 122_222_222, costMicro: 50 * CREDIT, tradeSequence: 0, quotedAt: core.clock.now().toISOString() },
    });
    expect(core.store.snapshot()).toEqual(before);
  });

  it("does not keep the key of a refused order, so it can be used again with a limit that holds", async () => {
    const core = await marketWithTrader();
    await failure(order(core, TRADER, { amount: 50, key: "limit-key-2", maxAveragePriceMicro: 400_000 }));

    const retried = await order(core, TRADER, { amount: 50, key: "limit-key-2", maxAveragePriceMicro: 450_000 });

    expect(retried.replayed).toBe(false);
    expect(orderKeys(core)).toHaveLength(1);
  });

  it("compares exactly: a limit equal to the average passes and one below it does not", async () => {
    const core = await marketWithTrader();

    expect(await failure(order(core, TRADER, { amount: 50, maxAveragePriceMicro: AVERAGE - 1 }))).toMatchObject({ code: "price_limit_exceeded" });
    expect((await order(core, TRADER, { amount: 50, maxAveragePriceMicro: AVERAGE })).replayed).toBe(false);
  });

  it("accepts the upper bound of the limit, 999999", async () => {
    const core = await marketWithTrader();

    expect((await order(core, TRADER, { amount: 5, maxAveragePriceMicro: 999_999 })).replayed).toBe(false);
  });

  it("accepts the lower bound of the limit, 1, and refuses the order by its price, not as an invalid value", async () => {
    const core = await marketWithTrader();

    expect(await failure(order(core, TRADER, { amount: 5, maxAveragePriceMicro: 1 }))).toBeInstanceOf(PriceLimitExceeded);
  });

  it.each([0, 1_000_000, 400_000.5, -1])("refuses the limit %s", async (limit) => {
    const core = await marketWithTrader();

    const refused = await failure(order(core, TRADER, { amount: 5, maxAveragePriceMicro: limit }));

    expect(refused.fields).toEqual([{ field: "maxAveragePriceMicro", message: "maxAveragePriceMicro must be an integer from 1 to 999999" }]);
  });
});

describe("PlaceOrder: the Idempotency-Key (REL-03)", () => {
  it("answers a repeat with the stored result and buys nothing again", async () => {
    const core = await marketWithTrader();
    const first = await order(core, TRADER, { amount: 16, key: "repeat-key-1" });
    const before = core.store.snapshot();
    core.clock.advanceMs(60_000);

    const again = await order(core, TRADER, { amount: 16, key: "repeat-key-1" });

    expect(again.replayed).toBe(true);
    expect(again.result).toEqual(first.result);
    expect(again.result.executedAt).toBeInstanceOf(Date);
    expect(core.store.snapshot()).toEqual(before);
  });

  it("keeps answering after other trades have moved the market", async () => {
    const core = await marketWithTrader();
    await grant(core, SECOND_TRADER, 100);
    const first = await order(core, TRADER, { amount: 16, key: "repeat-key-2" });
    await order(core, SECOND_TRADER, { amount: 16 });

    const again = await order(core, TRADER, { amount: 16, key: "repeat-key-2" });

    expect(again).toEqual({ result: first.result, replayed: true });
    expect(copyOf(core)?.tradeSequence).toBe(2);
  });

  it("answers a completed key although the maximum was lowered and orders were paused since, but holds a new key to the rules", async () => {
    const core = await marketWithTrader();
    const first = await order(core, TRADER, { amount: 16, key: "repeat-key-3" });
    core.rules.rules = { ...core.rules.rules, orderAmountMax: 5, ordersEnabled: false };

    const again = await order(core, TRADER, { amount: 16, key: "repeat-key-3" });

    expect(again.replayed).toBe(true);
    expect(again.result).toEqual(first.result);
    expect(await failure(order(core, TRADER, { amount: 16, key: "new-key-123" }))).toBeInstanceOf(OrdersPaused);
  });

  it("refuses a key that comes with another body, but not another user's use of the same key", async () => {
    const core = await marketWithTrader();
    await grant(core, SECOND_TRADER, 100);
    await order(core, TRADER, { amount: 16, key: "shared-key-1" });
    const before = core.store.snapshot();
    const key = "shared-key-1";

    for (const changed of [{ amount: 17 }, { amount: 16, side: "NO" as const }, { amount: 16, maxAveragePriceMicro: 900_000 }, { amount: 16, marketId: UNKNOWN_MARKET }]) {
      expect(await failure(order(core, TRADER, { key, ...changed }))).toBeInstanceOf(IdempotencyKeyReused);
    }
    expect(core.store.snapshot()).toEqual(before);

    expect((await order(core, SECOND_TRADER, { amount: 16, key })).replayed).toBe(false);
  });

  it("stores a key only for an order that went through", async () => {
    const core = await createCore();
    await openMarket(core);

    expect(await failure(order(core, TRADER, { amount: 30, key: "retry-key-001" }))).toBeInstanceOf(InsufficientCredits);
    expect(orderKeys(core)).toEqual([]);
    await grant(core, TRADER, 100);

    const { result } = await order(core, TRADER, { amount: 30, key: "retry-key-001" });

    expect(result.balanceMicro).toBe(70 * CREDIT);
    expect(orderKeys(core).map((row) => [row.scope, row.key])).toEqual([[`order:${TRADER}`, "retry-key-001"]]);
  });

  it.each([
    ["is missing", undefined],
    ["is too short", "short"],
    ["has a space", "has a space in it"],
    ["is too long", "k".repeat(129)],
  ])("refuses a key that %s", async (_what, key) => {
    const core = await marketWithTrader();
    const before = core.store.snapshot();

    const refused = await failure(core.useCases.placeOrder.execute({ actor: trader(), idempotencyKey: key, marketId: MARKET_1, side: "YES", amount: 5 }));

    expect(refused).toBeInstanceOf(ValidationFailed);
    expect(refused.fields.map((error) => error.field)).toEqual(["Idempotency-Key"]);
    expect(core.store.snapshot()).toEqual(before);
  });
});

describe("PlaceOrder: who may order and under which rules", () => {
  it("pauses new orders while ORDERS_ENABLED is false and takes them again afterwards", async () => {
    const core = await marketWithTrader();
    core.rules.rules = { ...core.rules.rules, ordersEnabled: false };

    const paused = await failure(order(core, TRADER, { amount: 5, key: "paused-key-1" }));
    core.rules.rules = { ...core.rules.rules, ordersEnabled: true };

    expect(paused).toBeInstanceOf(OrdersPaused);
    expect(paused).toMatchObject({ kind: "unavailable", retryAfterSeconds: 30 });
    expect((await order(core, TRADER, { amount: 5, key: "paused-key-1" })).replayed).toBe(false);
  });

  it("refuses an amount above ORDER_AMOUNT_MAX on the field amount and accepts the maximum itself", async () => {
    const core = await marketWithTrader();
    core.rules.rules = { ...core.rules.rules, orderAmountMax: 10 };
    const before = core.store.snapshot();

    const refused = await failure(order(core, TRADER, { amount: 11 }));

    expect(refused.fields.map((error) => error.field)).toEqual(["amount"]);
    expect(core.store.snapshot()).toEqual(before);
    expect((await order(core, TRADER, { amount: 10 })).result.amount).toBe(10);
  });

  it("refuses a tenant admin before it looks at anything else", async () => {
    const core = await marketWithTrader();
    const before = core.store.snapshot();

    const refused = await failure(core.useCases.placeOrder.execute({ actor: tenantAdmin(), idempotencyKey: undefined, marketId: "not-a-uuid", side: "?", amount: 0 }));

    expect(refused).toBeInstanceOf(Forbidden);
    expect(core.store.snapshot()).toEqual(before);
  });

  it.each<[string, { marketId?: string; side?: string; amount?: number }, string]>([
    ["a market id that is no UUID", { marketId: "x" }, "marketId"],
    ["a side that is neither YES nor NO", { side: "MAYBE" }, "side"],
    ["an amount of zero", { amount: 0 }, "amount"],
    ["an amount with a fraction", { amount: 1.5 }, "amount"],
    ["an amount above a million credits", { amount: 1_000_001 }, "amount"],
  ])("refuses %s", async (_what, input, field) => {
    const core = await marketWithTrader();

    const refused = await failure(core.useCases.placeOrder.execute({ actor: trader(), idempotencyKey: "shape-key-123", marketId: MARKET_1, side: "YES", amount: 5, ...input }));

    expect(refused.fields.map((error) => error.field)).toEqual([field]);
  });

  it("does not know a market that does not exist or is another tenant's, and waits for a tenant that is not set up", async () => {
    const core = await marketWithTrader();

    expect(await failure(order(core, TRADER, { amount: 5, marketId: UNKNOWN_MARKET }))).toBeInstanceOf(NotFound);
    expect(await failure(order(core, TRADER, { amount: 5 }, TENANT_B))).toBeInstanceOf(NotFound);
    expect(await failure(order(core, TRADER, { amount: 5 }, UNREGISTERED_TENANT))).toBeInstanceOf(TenantNotReady);
  });
});

describe("PlaceOrder: the state of the market", () => {
  it("turns an order away until MarketOpened has arrived, although the bot may quote on a funded copy", async () => {
    const core = await createCore();
    await grant(core, CREATOR, 1000);
    await grant(core, TRADER, 100);
    await core.useCases.fundMarket.execute(fundInput());
    await putOffers(core, MARKET_1, [{ side: "YES", priceMicro: 500_000, sharesMicro: 100 * CREDIT }]);

    expect(await failure(order(core, TRADER, { amount: 10 }))).toMatchObject({ code: "market_not_open", details: { marketStatus: "funded" } });
    await core.useCases.recordMarketEvent.execute(marketOpened(core));

    expect((await order(core, TRADER, { amount: 10 })).result.sharesMicro).toBe(20 * CREDIT);
  });

  it("refuses a market that was opened but never funded", async () => {
    const core = await createCore();
    await grant(core, TRADER, 100);
    await core.useCases.recordMarketEvent.execute(marketOpened(core));

    expect(await failure(order(core, TRADER, { amount: 10 }))).toMatchObject({ code: "market_not_open", message: "The market is not funded yet" });
  });

  it("refuses a market past its close time, a closed one and a resolved one, and the close took the offers away", async () => {
    const core = await marketWithTrader();

    core.clock.advanceMs(25 * HOUR_MS);
    expect(await failure(order(core, TRADER, { amount: 5 }))).toMatchObject({ code: "market_not_open", message: "The market is past its close time" });
    core.clock.advanceMs(-25 * HOUR_MS);
    await core.useCases.recordMarketEvent.execute(marketClosed(core));
    expect(await failure(order(core, TRADER, { amount: 5 }))).toMatchObject({ code: "market_not_open", details: { marketStatus: "closed" } });
    await core.useCases.recordMarketEvent.execute(marketResolved(core, "YES"));
    expect(await failure(order(core, TRADER, { amount: 5 }))).toMatchObject({ code: "market_not_open", details: { marketStatus: "resolved" } });

    expect(publishedTrades(core)).toEqual([]);
    expect(tenantData(core)?.botOrders).toEqual([]);
  });

  it("answers an empty book with no liquidity at all", async () => {
    const core = await createCore();
    await openMarket(core, { offers: [] });
    await grant(core, TRADER, 100);

    expect(await failure(order(core, TRADER, { amount: 5 }))).toMatchObject({ code: "insufficient_liquidity", details: { maxAmount: 0 } });
  });

  it("does not sell from a market whose bot account is missing", async () => {
    const core = await marketWithTrader();
    const tenant = await core.store.forTenant(TENANT_A);
    await tenant?.transaction(({ accounts }) => accounts.clear());

    expect(await failure(order(core, TRADER, { amount: 5 }))).toMatchObject({ code: "market_not_open", message: "The market has no bot account yet" });
  });

  it("answers after the resolution only with a refusal and leaves the paid balances alone", async () => {
    const core = await marketWithTrader();
    await order(core, TRADER, { amount: 40 });
    await core.useCases.recordMarketEvent.execute(marketResolved(core, "YES"));
    const paid = balanceOf(core, TRADER);

    expect(await failure(order(core, TRADER, { amount: 5 }))).toMatchObject({ details: { marketStatus: "resolved" } });

    expect(paid).toBe((460 + 100) * CREDIT);
    expect(balanceOf(core, TRADER)).toBe(paid);
  });
});

describe("PlaceOrder: the instant of the trade", () => {
  /** An order whose locked reads wait: the clock moves while it queues for the market row or the trader's account. */
  function queuedBehind(core: Core, waitMs: { forMarket?: number; forTrader?: number }) {
    const store = wrapRepositories(core.store, (repositories) => ({
      ...repositories,
      marketStates: {
        ...repositories.marketStates,
        find: (marketId, mode) => {
          if (mode?.lock === true) core.clock.advanceMs(waitMs.forMarket ?? 0);
          return repositories.marketStates.find(marketId, mode);
        },
      },
      accounts: {
        ...repositories.accounts,
        load: (streamId, mode) => {
          if (mode?.lock === true && streamId === `account:${TRADER}`) core.clock.advanceMs(waitMs.forTrader ?? 0);
          return repositories.accounts.load(streamId, mode);
        },
      },
    }));
    return new PlaceOrder({ ...core.deps, store, rules: core.rules });
  }
  const request = { actor: trader(), idempotencyKey: "queued-key-123", marketId: MARKET_1, side: "YES", amount: 16 };

  it("stamps the trade, its ledger events and its outbox row with the time the locks were held", async () => {
    const core = await marketWithTrader();
    const start = core.clock.now().getTime();

    const { result } = await queuedBehind(core, { forMarket: 600, forTrader: 100 }).execute(request);

    const stamp = new Date(start + 700);
    expect(result.executedAt).toEqual(stamp);
    expect(publishedTrades(core).map((row) => row.createdAt)).toEqual([stamp]);
    expect(ledgerOf(core).slice(-2).map((event) => event.recordedAt)).toEqual([stamp, stamp]);
    expect(copyOf(core)?.updatedAt).toEqual(stamp);
  });

  it.each([
    ["the market row", { forMarket: 25 * HOUR_MS }],
    ["the trader's account", { forTrader: 25 * HOUR_MS }],
  ])("refuses an order that waited for %s until after the close time, and keeps no key for it", async (_what, wait) => {
    const core = await marketWithTrader();

    const refused = await failure(queuedBehind(core, wait).execute(request));

    expect(refused).toMatchObject({ code: "market_not_open", message: "The market is past its close time" });
    expect(publishedTrades(core)).toEqual([]);
    expect(orderKeys(core)).toEqual([]);
    expect(balanceOf(core, TRADER)).toBe(500 * CREDIT);
  });
});

describe("PlaceOrder: a lost race on the ledger", () => {
  /** The first `losses` appends are lost to a concurrent writer. */
  function losing(core: Core, losses: number) {
    let left = losses;
    const store = wrapRepositories(core.store, (repositories) => ({
      ...repositories,
      ledger: {
        ...repositories.ledger,
        append: (batch) => {
          if (left === 0) return repositories.ledger.append(batch);
          left -= 1;
          return Promise.reject(new LedgerConflict("version", batch.streamId));
        },
      },
    }));
    return new PlaceOrder({ ...core.deps, store, rules: core.rules });
  }
  const request = { actor: trader(), idempotencyKey: "race-key-123", marketId: MARKET_1, side: "YES", amount: 16 };

  it("decides the whole order again and buys once", async () => {
    const core = await marketWithTrader();

    const { replayed } = await losing(core, 1).execute(request);

    expect(replayed).toBe(false);
    expect(copyOf(core)?.tradeSequence).toBe(1);
    expect(publishedTrades(core)).toHaveLength(1);
    expect(balanceOf(core, TRADER)).toBe(484 * CREDIT);
    await expectReplayEqual(core);
  });

  it("gives up with a 503 when the accounts keep changing, with nothing bought", async () => {
    const core = await marketWithTrader();
    const before = core.store.snapshot();

    const refused = await failure(losing(core, 50).execute(request));

    expect(refused).toMatchObject({ kind: "unavailable", code: "concurrent_update", retryAfterSeconds: 1 });
    expect(core.store.snapshot()).toEqual(before);
  });
});
