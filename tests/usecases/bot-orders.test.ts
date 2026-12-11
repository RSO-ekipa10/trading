import { describe, expect, it } from "vitest";
import type { Offer } from "../../src/domain/order-book.js";
import { serviceCaller } from "../support/fakes.js";
import { CREDIT, DEFAULT_OFFERS, MARKET_1, TENANT_A, TRADER, createCore, grant, marketClosed, openMarket, order, putOffers } from "./core.js";
import type { Core } from "./core.js";

// Orders change what the bot account holds and which sequence the market is at; the book tests that need no trade live
// in bot-book.test.ts.

const caller = serviceCaller("market-maker");
const readBook = (core: Core) => core.useCases.getBotBook.execute({ caller, marketId: MARKET_1 });
const replaceWith = (core: Core, basedOnSequence: number, offers: readonly Offer[]) =>
  core.useCases.replaceBotOrders.execute({ caller, marketId: MARKET_1, basedOnSequence, offers });
const halfPriced = (side: "YES" | "NO", sharesMicro: number): Offer => ({ side, priceMicro: 500_000, sharesMicro });

/** A market with the default book and a trader who holds 100 credits. */
async function tradingMarket(): Promise<Core> {
  const core = await createCore();
  await openMarket(core);
  await grant(core, TRADER, 100);
  return core;
}

describe("the bot's book after orders", () => {
  it("shows what a fill did to the account and to the sequences", async () => {
    const core = await tradingMarket();
    const untouched = await readBook(core);

    await order(core, TRADER, { amount: 20 });

    const book = await readBook(core);
    expect(untouched).toMatchObject({ tradeSequence: 0, holdings: { balanceMicro: 0, yesMicro: 1000 * CREDIT } });
    expect(book).toMatchObject({
      tradeSequence: 1,
      market: { tradeSequence: 1 },
      holdings: { balanceMicro: 20 * CREDIT, yesMicro: 950 * CREDIT, noMicro: 1000 * CREDIT },
    });
    // A fill leaves the offers priced on the sequence they were quoted on.
    expect(book.offersPricedOnSequence).toBe(0);
    expect(book.offers[0]).toEqual({ side: "YES", priceMicro: 400_000, sharesMicro: 50 * CREDIT });
  });

  it("shows every trade in the sequence, one for each order", async () => {
    const core = await tradingMarket();

    for (const amount of [5, 6, 7]) await order(core, TRADER, { amount });

    expect(await readBook(core)).toMatchObject({ tradeSequence: 3, offersPricedOnSequence: 0 });
  });
});

describe("replacing the book after orders", () => {
  it("refuses a book priced on the sequence it was quoted on once a trade has moved the market on", async () => {
    const core = await tradingMarket();
    await order(core, TRADER, { amount: 20 });
    const { offersPricedOnSequence } = await readBook(core);

    const stale = replaceWith(core, offersPricedOnSequence ?? -1, DEFAULT_OFFERS);
    const ahead = replaceWith(core, 2, DEFAULT_OFFERS);

    await expect(stale).rejects.toMatchObject({ kind: "conflict", code: "stale_sequence", details: { tradeSequence: 1 } });
    await expect(ahead).rejects.toMatchObject({ code: "stale_sequence", details: { tradeSequence: 1 } });
  });

  it("takes the market's own sequence after a trade and prices the new book on it", async () => {
    const core = await tradingMarket();
    await order(core, TRADER, { amount: 20 });
    const { tradeSequence } = await readBook(core);

    const replaced = await replaceWith(core, tradeSequence, [halfPriced("YES", 10 * CREDIT), halfPriced("NO", 10 * CREDIT)]);

    expect(replaced).toMatchObject({ tradeSequence: 1, offersPricedOnSequence: 1 });
    expect(replaced.offers).toHaveLength(2);
  });

  it("lets the bot offer shares that its credits can turn into pairs, which only a fill has given it", async () => {
    const core = await createCore();
    await openMarket(core, { credits: 100, offers: [halfPriced("YES", 100 * CREDIT), halfPriced("NO", 100 * CREDIT)] });
    await grant(core, TRADER, 100);
    const tooMany = [halfPriced("YES", 100 * CREDIT + 1)];
    await expect(replaceWith(core, 0, tooMany)).rejects.toMatchObject({
      code: "insufficient_holdings",
      details: { side: "YES", offeredMicro: 100 * CREDIT + 1, availableMicro: 100 * CREDIT },
    });

    await order(core, TRADER, { amount: 50 });

    // 100 YES shares held before; the trader took all 100 of them for 50 credits, which now back 50 new pairs.
    expect(await replaceWith(core, 1, [halfPriced("YES", 50 * CREDIT)])).toMatchObject({ offers: [{ side: "YES", sharesMicro: 50 * CREDIT }] });
    await expect(replaceWith(core, 1, [halfPriced("YES", 50 * CREDIT + 1)])).rejects.toMatchObject({ code: "insufficient_holdings" });
  });

  it("is what orders buy from afterwards", async () => {
    const core = await tradingMarket();
    await putOffers(core, MARKET_1, [halfPriced("YES", 30 * CREDIT), halfPriced("NO", 30 * CREDIT)]);

    const { result } = await order(core, TRADER, { amount: 10 });

    expect(result).toMatchObject({ sharesMicro: 20 * CREDIT, averagePriceMicro: 500_000, tradeSequence: 1 });
    expect((await readBook(core)).offers).toEqual([halfPriced("YES", 10 * CREDIT), halfPriced("NO", 30 * CREDIT)]);
  });

  it("can be sent again after an order emptied one side, and an empty book leaves nothing to buy", async () => {
    const core = await tradingMarket();
    await putOffers(core, MARKET_1, [halfPriced("YES", 20 * CREDIT), halfPriced("NO", 20 * CREDIT)]);
    await order(core, TRADER, { amount: 10 });

    const left = await readBook(core);
    expect(left.offers).toEqual([halfPriced("NO", 20 * CREDIT)]);
    expect(await replaceWith(core, left.tradeSequence, [])).toMatchObject({ offers: [], offersPricedOnSequence: null });
    await expect(order(core, TRADER, { amount: 5 })).rejects.toMatchObject({ code: "insufficient_liquidity", details: { maxAmount: 0 } });
  });

  it("is refused once the market is closed, however recent the trades were", async () => {
    const core = await tradingMarket();
    await order(core, TRADER, { amount: 20 });
    await core.useCases.recordMarketEvent.execute(marketClosed(core));

    await expect(replaceWith(core, 1, DEFAULT_OFFERS)).rejects.toMatchObject({ code: "market_not_open", details: { marketStatus: "closed" } });
    expect(core.store.snapshot().tenantData[TENANT_A]?.botOrders).toEqual([]);
  });
});
