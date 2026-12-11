import { describe, expect, it } from "vitest";
import { TenantNotReady, ValidationFailed } from "../../src/usecases/errors.js";
import type { Actor } from "../../src/usecases/ports.js";
import { CREATOR, CREDIT, MARKET_1, MARKET_2, TENANT_B, TRADER, createCore, grant, marketClosed, marketResolved, openMarket, order, tenantAdmin, trader } from "./core.js";
import type { Core } from "./core.js";

const SECOND_TRADER = "trader-2";
const QUESTION = "Will the bridge open before 2027?";
const UNREGISTERED_TENANT = "018f3c1e-7a00-7000-8000-0000000000cc";
const DAY_MS = 24 * 3_600_000;

/** One market, a trader who bought 40 credits of YES (100 shares) and another who bought 30 credits of NO (50 shares). */
async function marketWithTwoBuyers(): Promise<Core> {
  const core = await createCore();
  await openMarket(core);
  await grant(core, TRADER, 200);
  await grant(core, SECOND_TRADER, 100);
  await order(core, TRADER, { amount: 40 });
  await order(core, SECOND_TRADER, { side: "NO", amount: 30 });
  return core;
}

const portfolio = (core: Core, actor: Actor, limit?: number) => core.useCases.getPortfolio.execute({ actor, limit });

describe("GetPortfolio", () => {
  it("is all zeros and lists for a user who never had an account", async () => {
    const core = await createCore();

    expect(await portfolio(core, trader("nobody"))).toEqual({
      balanceMicro: 0,
      withdrawableCredits: 0,
      positions: [],
      recentTrades: [],
      payouts: [],
      fundedMarkets: null,
    });
  });

  it("lists the positions with the market's copy and the buys newest first", async () => {
    const core = await marketWithTwoBuyers();
    core.clock.advanceMs(1000);
    await order(core, TRADER, { side: "NO", amount: 12 });

    const { positions, recentTrades, ...rest } = await portfolio(core, trader());

    expect(rest).toEqual({ balanceMicro: 148 * CREDIT, withdrawableCredits: 148, payouts: [], fundedMarkets: null });
    expect(positions).toEqual([
      { marketId: MARKET_1, yesMicro: 100 * CREDIT, noMicro: 20 * CREDIT, question: QUESTION, status: "open", closeTime: new Date(Date.parse("2026-11-01T10:00:00.000Z") + DAY_MS) },
    ]);
    expect(recentTrades.map(({ side, costMicro, tradeSequence }) => ({ side, costMicro, tradeSequence }))).toEqual([
      { side: "NO", costMicro: 12 * CREDIT, tradeSequence: 3 },
      { side: "YES", costMicro: 40 * CREDIT, tradeSequence: 1 },
    ]);
    expect(recentTrades[0]).toMatchObject({ marketId: MARKET_1, sharesMicro: 20 * CREDIT, averagePriceMicro: 600_000, executedAt: new Date("2026-11-01T10:00:01.000Z") });
  });

  it("returns at most `limit` trades and refuses a limit outside 1 to 100", async () => {
    const core = await marketWithTwoBuyers();
    await order(core, TRADER, { amount: 10 });
    await order(core, TRADER, { amount: 10 });

    const { recentTrades } = await portfolio(core, trader(), 2);
    expect(recentTrades.map((trade) => trade.tradeSequence)).toEqual([4, 3]);

    for (const limit of [0, 101]) {
      const refusal = await portfolio(core, trader(), limit).catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(ValidationFailed);
      expect((refusal as ValidationFailed).fields.map((field) => field.field)).toEqual(["limit"]);
    }
  });

  it("pays winnings at the resolution and leaves the fraction of a credit out of what a withdrawal can take", async () => {
    const core = await createCore();
    await openMarket(core, { offers: [{ side: "YES", priceMicro: 450_000, sharesMicro: 200 * CREDIT }, { side: "NO", priceMicro: 550_000, sharesMicro: 200 * CREDIT }] });
    await grant(core, TRADER, 100);
    await order(core, TRADER, { amount: 20 });
    await core.useCases.recordMarketEvent.execute(marketClosed(core));
    await core.useCases.recordMarketEvent.execute(marketResolved(core, "YES"));

    const result = await portfolio(core, trader());

    // 20 credits at 0.45 buy 44 444 444 microshares, and each winning microshare pays one microcredit.
    expect(result.balanceMicro).toBe(80 * CREDIT + 44_444_444);
    expect(result.withdrawableCredits).toBe(124);
    expect(result.positions).toEqual([]);
    expect(result.payouts).toEqual([{ marketId: MARKET_1, kind: "winnings", amountMicro: 44_444_444, outcome: "YES", paidAt: core.clock.now() }]);
  });

  it("shows a position on the losing side as a payout of zero", async () => {
    const core = await marketWithTwoBuyers();
    await core.useCases.recordMarketEvent.execute(marketResolved(core, "YES"));

    const { payouts } = await portfolio(core, trader(SECOND_TRADER));

    expect(payouts).toEqual([{ marketId: MARKET_1, kind: "winnings", amountMicro: 0, outcome: "YES", paidAt: core.clock.now() }]);
  });

  it("gives a tenant admin the markets funded, newest first, and what came back; a trader gets null", async () => {
    const core = await marketWithTwoBuyers();
    await openMarket(core, { marketId: MARKET_2, credits: 100, creatorId: CREATOR, offers: [] });

    const { fundedMarkets: whileOpen } = await portfolio(core, tenantAdmin());
    expect(whileOpen).toEqual([
      { marketId: MARKET_2, question: QUESTION, status: "open", fundingMicro: 100 * CREDIT, returnedMicro: null, settledAt: null },
      { marketId: MARKET_1, question: QUESTION, status: "open", fundingMicro: 1000 * CREDIT, returnedMicro: null, settledAt: null },
    ]);

    await core.useCases.recordMarketEvent.execute(marketResolved(core, "YES"));

    const settled = await portfolio(core, tenantAdmin());
    expect(settled.fundedMarkets?.find(({ marketId }) => marketId === MARKET_1)).toMatchObject({ status: "resolved", returnedMicro: 970 * CREDIT, settledAt: core.clock.now() });
    expect(settled.payouts).toEqual([{ marketId: MARKET_1, kind: "returned", amountMicro: 970 * CREDIT, outcome: null, paidAt: core.clock.now() }]);
    expect((await portfolio(core, trader())).fundedMarkets).toBeNull();
  });

  it("keeps tenants apart and reports a tenant that is not registered as not ready", async () => {
    const core = await marketWithTwoBuyers();

    const elsewhere = await portfolio(core, trader(TRADER, TENANT_B));
    expect(elsewhere).toMatchObject({ balanceMicro: 0, positions: [], recentTrades: [] });
    await expect(portfolio(core, trader(TRADER, UNREGISTERED_TENANT))).rejects.toBeInstanceOf(TenantNotReady);
  });
});
