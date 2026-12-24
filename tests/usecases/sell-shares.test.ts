import { describe, expect, it } from "vitest";
import { TENANT_SUSPENDED_TYPE } from "../../src/domain/tenant.js";
import type { Side } from "../../src/domain/units.js";
import { Forbidden, IdempotencyKeyReused, LedgerConflict, UseCaseError, ValidationFailed } from "../../src/usecases/errors.js";
import type { SellSharesInput } from "../../src/usecases/use-cases.js";
import { SellShares } from "../../src/usecases/sell-shares.js";
import { CREATOR, CREDIT, MARKET_1, TENANT_A, TENANT_B, TRADER, accountsOf, balanceOf, createCore, expectReplayEqual, grant, marketClosed, marketResolved, openMarket, order, putOffers, sell, systemValue, tenantAdmin, trader, wrapRepositories } from "./core.js";
import type { Core } from "./core.js";

const UNKNOWN_MARKET = "018f3c1e-7a00-7000-8000-000000000999";
const UNREGISTERED_TENANT = "018f3c1e-7a00-7000-8000-0000000000cc";
const HOUR_MS = 3_600_000;

/** The default market and a trader who spent 10 of 100 credits on 25 YES shares at 0.40. */
async function marketWithHolder(): Promise<Core> {
  const core = await createCore();
  await openMarket(core);
  await grant(core, TRADER, 100);
  await order(core, TRADER, { amount: 10 });
  return core;
}

const tenantData = (core: Core) => core.store.snapshot().tenantData[TENANT_A];
const ledgerOf = (core: Core) => tenantData(core)?.ledger ?? [];
const copyOf = (core: Core) => tenantData(core)?.marketStates.find((market) => market.marketId === MARKET_1);
const heldBy = (core: Core, userId: string) => accountsOf(core).find((account) => account.streamId === `account:${userId}`)?.positions[MARKET_1];
const salesIn = (core: Core) => ledgerOf(core).filter((event) => event.type === "SharesSold");

async function failure(attempt: Promise<unknown>): Promise<UseCaseError> {
  const outcome = await attempt.then(
    () => null,
    (error: unknown) => error,
  );
  expect(outcome).toBeInstanceOf(UseCaseError);
  return outcome as UseCaseError;
}

/** A refused request leaves the store exactly as it was, its key included. */
async function refusedWithoutTrace(core: Core, attempt: () => Promise<unknown>): Promise<UseCaseError> {
  const before = core.store.snapshot();
  const error = await failure(attempt());
  expect(core.store.snapshot()).toEqual(before);
  return error;
}

const quote = (core: Core, sharesMicro: number, actor = trader()) => core.useCases.getSaleQuote.execute({ actor, marketId: MARKET_1, side: "YES", sharesMicro });
const request = (patch: Partial<SellSharesInput> = {}): SellSharesInput => ({ actor: trader(), idempotencyKey: "sale-key-1", marketId: MARKET_1, side: "YES", sharesMicro: 10 * CREDIT, ...patch });

describe("GetSaleQuote", () => {
  it("prices the sale from the other side's offers, for traders and tenant admins, and changes nothing", async () => {
    const core = await marketWithHolder();
    const before = core.store.snapshot();

    const answer = await quote(core, 10 * CREDIT, tenantAdmin());

    expect(answer).toMatchObject({ side: "YES", sharesMicro: 10 * CREDIT, costMicro: 6 * CREDIT, proceedsMicro: 4 * CREDIT, averagePriceMicro: 400_000, tradeSequence: 1 });
    expect(answer.fills).toEqual([{ priceMicro: 600_000, sharesMicro: 10 * CREDIT, costMicro: 6 * CREDIT }]);
    expect(core.store.snapshot()).toEqual(before);
  });

  it("refuses what the offers cannot take, an unknown market, a closed one and shares that are no quantity", async () => {
    const core = await marketWithHolder();
    expect(await failure(quote(core, 300 * CREDIT + 1))).toMatchObject({ code: "insufficient_liquidity", details: { maxSharesMicro: 300 * CREDIT } });
    expect(await failure(core.useCases.getSaleQuote.execute({ ...request(), marketId: UNKNOWN_MARKET }))).toMatchObject({ code: "not_found" });
    for (const sharesMicro of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(await failure(quote(core, sharesMicro))).toBeInstanceOf(ValidationFailed);
    }
    await core.useCases.recordMarketEvent.execute(marketClosed(core));
    expect(await failure(quote(core, CREDIT))).toMatchObject({ code: "market_not_open" });
  });
});

describe("SellShares", () => {
  it("takes the shares, pays the proceeds, moves the book and publishes the buy of the other side as a sale", async () => {
    const core = await marketWithHolder();
    const value = systemValue(core);

    const { result, replayed } = await sell(core, TRADER, { sharesMicro: 10 * CREDIT });

    expect(replayed).toBe(false);
    expect(result).toMatchObject({ side: "YES", proceedsMicro: 4 * CREDIT, costMicro: 6 * CREDIT, tradeSequence: 2, balanceMicro: 94 * CREDIT });
    expect(result.position).toEqual({ marketId: MARKET_1, yesMicro: 15 * CREDIT, noMicro: 0 });
    expect(balanceOf(core, TRADER)).toBe(94 * CREDIT);
    expect(systemValue(core)).toBe(value);
    expect(copyOf(core)?.tradeSequence).toBe(2);
    expect(tenantData(core)?.botOrders[0]?.offers).toContainEqual({ side: "NO", priceMicro: 600_000, sharesMicro: 90 * CREDIT });
    const published = core.store.snapshot().outbox.filter((row) => row.type === "si.chance.trading.TradeExecuted.v1");
    expect(published.at(-1)?.payload.data).toMatchObject({ kind: "sale", side: "NO", sharesMicro: 10 * CREDIT, costMicro: 6 * CREDIT, lastPriceMicro: 600_000, yesPriceMicro: 400_000, tradeSequence: 2, userId: TRADER });
    await expectReplayEqual(core);
  });

  it("lets a trader without credits sell everything, to the last microshare", async () => {
    const core = await createCore();
    await openMarket(core);
    await grant(core, TRADER, 10);
    await order(core, TRADER, { amount: 10 });

    const { result } = await sell(core, TRADER, { sharesMicro: 25 * CREDIT });

    expect(result.balanceMicro).toBe(10 * CREDIT);
    expect(heldBy(core, TRADER)).toBeUndefined();
    expect(await failure(sell(core, TRADER, { sharesMicro: 1 }))).toMatchObject({ code: "insufficient_shares", details: { heldMicro: 0 } });
    await expectReplayEqual(core);
  });

  it("never sells more than is held, of either side", async () => {
    const core = await marketWithHolder();
    const tooMany = await refusedWithoutTrace(core, () => sell(core, TRADER, { sharesMicro: 25 * CREDIT + 1 }));
    expect(tooMany).toMatchObject({ kind: "conflict", code: "insufficient_shares", details: { heldMicro: 25 * CREDIT } });
    expect(await refusedWithoutTrace(core, () => sell(core, TRADER, { side: "NO", sharesMicro: 1 }))).toMatchObject({ details: { heldMicro: 0 } });
    expect(await refusedWithoutTrace(core, () => sell(core, "stranger", { sharesMicro: 1 }))).toMatchObject({ code: "insufficient_shares" });
  });

  it("refuses proceeds below the minimum with a fresh quote, sells at the minimum, and never for nothing", async () => {
    const core = await marketWithHolder();

    const below = await refusedWithoutTrace(core, () => sell(core, TRADER, { sharesMicro: 10 * CREDIT, minProceedsMicro: 4 * CREDIT + 1 }));
    expect(below).toMatchObject({ code: "proceeds_below_minimum", details: { proceedsMicro: 4 * CREDIT, quote: { proceedsMicro: 4 * CREDIT, tradeSequence: 1 } } });
    expect(await refusedWithoutTrace(core, () => sell(core, TRADER, { sharesMicro: 1 }))).toMatchObject({ details: { proceedsMicro: 0, minProceedsMicro: 1 } });
    expect((await sell(core, TRADER, { sharesMicro: 10 * CREDIT, minProceedsMicro: 4 * CREDIT })).result.proceedsMicro).toBe(4 * CREDIT);
  });

  it("is refused like an order: a tenant admin, a bad request, an unknown tenant or market, too few offers", async () => {
    const core = await marketWithHolder();
    const refused = (patch: Partial<SellSharesInput>) => refusedWithoutTrace(core, () => core.useCases.sellShares.execute(request(patch)));

    expect(await refused({ actor: tenantAdmin() })).toBeInstanceOf(Forbidden);
    for (const patch of [{ idempotencyKey: undefined }, { idempotencyKey: "short" }, { idempotencyKey: "k".repeat(129) }, { side: "MAYBE" }, { marketId: "nope" }, { sharesMicro: 0 }, { sharesMicro: 1.5 }, { minProceedsMicro: 0 }, { minProceedsMicro: Number.MAX_SAFE_INTEGER + 1 }]) {
      expect(await refused(patch), JSON.stringify(patch)).toBeInstanceOf(ValidationFailed);
    }
    expect(await refused({ actor: trader(TRADER, UNREGISTERED_TENANT) })).toMatchObject({ code: "tenant_not_ready" });
    expect(await refused({ actor: trader(TRADER, TENANT_B) })).toMatchObject({ code: "not_found" });
    expect(await refused({ marketId: UNKNOWN_MARKET })).toMatchObject({ code: "not_found" });
    await putOffers(core, MARKET_1, [{ side: "NO", priceMicro: 600_000, sharesMicro: CREDIT }]);
    expect(await refused({})).toMatchObject({ code: "insufficient_liquidity", details: { maxSharesMicro: CREDIT } });
  });

  it("is refused while trading is paused and once the market's close time has come or it is closed or resolved", async () => {
    const core = await marketWithHolder();
    const attempt = () => refusedWithoutTrace(core, () => core.useCases.sellShares.execute(request()));

    core.rules.rules = { ...core.rules.rules, ordersEnabled: false };
    expect(await attempt()).toMatchObject({ code: "orders_paused" });
    core.rules.rules = { ...core.rules.rules, ordersEnabled: true };
    core.clock.advanceMs(24 * HOUR_MS);
    expect(await attempt()).toMatchObject({ code: "market_not_open" });
    await core.useCases.recordMarketEvent.execute(marketClosed(core));
    expect(await attempt()).toMatchObject({ code: "market_not_open" });
    await core.useCases.recordMarketEvent.execute(marketResolved(core, "YES"));
    expect(await attempt()).toMatchObject({ code: "market_not_open" });
  });

  it("is not limited by the largest order amount", async () => {
    const core = await marketWithHolder();
    core.rules.rules = { ...core.rules.rules, orderAmountMax: 1 };

    expect((await sell(core, TRADER, { sharesMicro: 25 * CREDIT })).result.proceedsMicro).toBe(10 * CREDIT);
  });

  it("is refused in a suspended organization, where a completed key still answers", async () => {
    const core = await marketWithHolder();
    const first = await core.useCases.sellShares.execute(request());
    await core.useCases.changeTenantStatus.execute({ eventId: "status-1", eventType: TENANT_SUSPENDED_TYPE, tenantId: TENANT_A, correlationId: null, status: "suspended", statusVersion: 1 });

    expect(await refusedWithoutTrace(core, () => sell(core, TRADER, { sharesMicro: CREDIT }))).toMatchObject({ kind: "forbidden", code: "tenant_suspended" });
    expect(await core.useCases.sellShares.execute(request())).toEqual({ result: first.result, replayed: true });
  });

  it("shows in the portfolio with its proceeds and the price received per share", async () => {
    const core = await marketWithHolder();
    await sell(core, TRADER, { sharesMicro: 10 * CREDIT });

    const { recentTrades, positions } = await core.useCases.getPortfolio.execute({ actor: trader() });

    expect(recentTrades.map(({ kind, side, sharesMicro, costMicro, proceedsMicro, averagePriceMicro }) => ({ kind, side, sharesMicro, costMicro, proceedsMicro, averagePriceMicro }))).toEqual([
      { kind: "sale", side: "YES", sharesMicro: 10 * CREDIT, costMicro: 6 * CREDIT, proceedsMicro: 4 * CREDIT, averagePriceMicro: 400_000 },
      { kind: "buy", side: "YES", sharesMicro: 25 * CREDIT, costMicro: 10 * CREDIT, proceedsMicro: null, averagePriceMicro: 400_000 },
    ]);
    expect(positions).toMatchObject([{ yesMicro: 15 * CREDIT, noMicro: 0 }]);
  });
});

describe("SellShares: repeated keys and concurrent requests", () => {
  it("sells once for one key, whether the repeat comes later or at the same time", async () => {
    const core = await marketWithHolder();

    const [first, second] = await Promise.all([core.useCases.sellShares.execute(request()), core.useCases.sellShares.execute(request())]);
    core.rules.rules = { ...core.rules.rules, ordersEnabled: false };
    const later = await core.useCases.sellShares.execute(request());

    expect([first.replayed, second.replayed, later.replayed]).toEqual([false, true, true]);
    expect([second.result, later.result]).toEqual([first.result, first.result]);
    expect(salesIn(core)).toHaveLength(1);
    expect(balanceOf(core, TRADER)).toBe(94 * CREDIT);
  });

  it("refuses a key that named another sale or an order, and takes another user's use of it", async () => {
    const core = await marketWithHolder();
    await order(core, TRADER, { amount: 5, key: "order-key-1" });
    await core.useCases.sellShares.execute(request());

    expect(await refusedWithoutTrace(core, () => core.useCases.sellShares.execute(request({ sharesMicro: CREDIT })))).toBeInstanceOf(IdempotencyKeyReused);
    expect(await refusedWithoutTrace(core, () => core.useCases.sellShares.execute(request({ idempotencyKey: "order-key-1" })))).toBeInstanceOf(IdempotencyKeyReused);
    expect(await refusedWithoutTrace(core, () => order(core, TRADER, { amount: 5, key: "sale-key-1" }))).toBeInstanceOf(IdempotencyKeyReused);
    await grant(core, "trader-2", 10);
    await order(core, "trader-2", { amount: 10 });
    expect((await core.useCases.sellShares.execute(request({ actor: trader("trader-2") }))).replayed).toBe(false);
  });

  it("lets only one of two sales have the same shares", async () => {
    const core = await marketWithHolder();
    const value = systemValue(core);

    const outcomes = await Promise.allSettled([sell(core, TRADER, { sharesMicro: 25 * CREDIT }), sell(core, TRADER, { sharesMicro: 25 * CREDIT })]);

    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(salesIn(core)).toHaveLength(1);
    expect(balanceOf(core, TRADER)).toBe(100 * CREDIT);
    expect(systemValue(core)).toBe(value);
    await expectReplayEqual(core);
  });

  it("keeps every microcredit when buys, sales and the resolution arrive together", async () => {
    const core = await marketWithHolder();
    await grant(core, "trader-2", 100);
    const value = systemValue(core);

    const outcomes = await Promise.allSettled([
      sell(core, TRADER, { sharesMicro: 10 * CREDIT }),
      order(core, "trader-2", { side: "NO", amount: 20 }),
      order(core, TRADER, { amount: 7 }),
      core.useCases.recordMarketEvent.execute(marketResolved(core, "INVALID")),
      sell(core, TRADER, { sharesMicro: CREDIT }),
    ]);

    expect(outcomes[3]?.status).toBe("fulfilled");
    expect(systemValue(core)).toBe(value);
    expect([balanceOf(core, TRADER), balanceOf(core, "trader-2")]).toEqual([100 * CREDIT, 100 * CREDIT]);
    await expectReplayEqual(core);
  });

  it("decides the whole sale again after a lost append and gives up without selling when it keeps losing", async () => {
    const losing = (core: Core, losses: number) => {
      let left = losses;
      const store = wrapRepositories(core.store, (repositories) => ({
        ...repositories,
        ledger: {
          ...repositories.ledger,
          append: (batch) => (left-- > 0 ? Promise.reject(new LedgerConflict("version", batch.streamId)) : repositories.ledger.append(batch)),
        },
      }));
      return new SellShares({ ...core.deps, store, rules: core.rules });
    };
    const once = await marketWithHolder();
    await losing(once, 1).execute(request());
    expect(salesIn(once)).toHaveLength(1);
    expect(balanceOf(once, TRADER)).toBe(94 * CREDIT);
    await expectReplayEqual(once);

    const always = await marketWithHolder();
    expect(await refusedWithoutTrace(always, () => losing(always, 50).execute(request()))).toMatchObject({ code: "concurrent_update" });
  });
});

describe("settlement after sales", () => {
  it("pays YES only for the shares still held", async () => {
    const core = await marketWithHolder();
    await sell(core, TRADER, { sharesMicro: 10 * CREDIT });
    const value = systemValue(core);

    await core.useCases.recordMarketEvent.execute(marketResolved(core, "YES"));

    expect(balanceOf(core, TRADER)).toBe((94 + 15) * CREDIT);
    expect(systemValue(core)).toBe(value);
  });

  it("refunds a trader who sold a part what it paid less what the sale brought, not the cost of the shares it kept", async () => {
    const core = await marketWithHolder();
    await sell(core, TRADER, { sharesMicro: 10 * CREDIT });

    await core.useCases.recordMarketEvent.execute(marketResolved(core, "INVALID"));

    // 10 paid and 4 back.
    expect(balanceOf(core, TRADER)).toBe(100 * CREDIT);
    expect(ledgerOf(core).find((event) => event.type === "PositionRefunded")).toMatchObject({ data: { paidMicro: 10 * CREDIT, returnedMicro: 4 * CREDIT, refundMicro: 6 * CREDIT, yesMicro: 15 * CREDIT } });
    await expectReplayEqual(core);
  });

  it.each([
    ["a part", 10 * CREDIT, 7 * CREDIT],
    ["everything", 25 * CREDIT, 2_500_000],
  ])("refunds the loss of a trader who sold %s after the price had fallen", async (_name, sharesMicro, refundMicro) => {
    const core = await marketWithHolder();
    await putOffers(core, MARKET_1, [{ side: "NO", priceMicro: 700_000, sharesMicro: 100 * CREDIT }]);
    const { result } = await sell(core, TRADER, { sharesMicro });

    await core.useCases.recordMarketEvent.execute(marketResolved(core, "INVALID"));

    expect(10 * CREDIT - result.proceedsMicro).toBe(refundMicro);
    expect(balanceOf(core, TRADER)).toBe(100 * CREDIT);
  });

  it("leaves a trader who sold at a profit what it made and refunds it nothing", async () => {
    const core = await marketWithHolder();
    await putOffers(core, MARKET_1, [{ side: "NO", priceMicro: 100_000, sharesMicro: 100 * CREDIT }]);
    await sell(core, TRADER, { sharesMicro: 25 * CREDIT });
    const value = systemValue(core);

    await core.useCases.recordMarketEvent.execute(marketResolved(core, "INVALID"));

    expect(balanceOf(core, TRADER)).toBe((90 + 22.5) * CREDIT);
    expect(ledgerOf(core).find((event) => event.type === "PositionRefunded")).toMatchObject({ data: { refundMicro: 0, returnedMicro: 22_500_000 } });
    expect(systemValue(core)).toBe(value);
    await expectReplayEqual(core);
  });

  it("cuts the refunds in proportion when a profitable sale left the market with less than is owed", async () => {
    const core = await createCore();
    const only = (side: Side, priceMicro: number, shares: number) => putOffers(core, MARKET_1, [{ side, priceMicro, sharesMicro: shares * CREDIT }]);
    await openMarket(core, { credits: 100, offers: [] });
    await grant(core, "loser", 90);
    await grant(core, "holder", 70);
    await grant(core, "winner", 15);
    // The loser pays 90 and gets 1 back.
    await only("YES", 900_000, 100);
    await order(core, "loser", { amount: 90 });
    await only("NO", 990_000, 100);
    await sell(core, "loser", { sharesMicro: 100 * CREDIT });
    await only("YES", 700_000, 100);
    await order(core, "holder", { amount: 70 });
    // The winner pays 15 and takes out 148.5: 133.5 of profit against 100 of funding.
    await only("YES", 100_000, 150);
    await order(core, "winner", { amount: 15 });
    await only("NO", 10_000, 150);
    await sell(core, "winner", { sharesMicro: 150 * CREDIT });
    const value = systemValue(core);

    await core.useCases.recordMarketEvent.execute(marketResolved(core, "INVALID"));

    // 125.5 is left for claims of 89 and 70: each is paid 125.5 / 159 of its claim, rounded down.
    expect(["loser", "holder", "winner", CREATOR].map((userId) => balanceOf(core, userId))).toEqual([CREDIT + 70_248_427, 55_251_572, 148_500_000, 1]);
    expect(systemValue(core)).toBe(value);
    await expectReplayEqual(core);
  });
});
