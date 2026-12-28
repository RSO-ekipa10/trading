import { describe, expect, it } from "vitest";
import { DomainError } from "../../src/domain/errors.js";
import { emptyBotAccount, emptyUserAccount, evolveAll, evolve, holdingOf, initialStateOf } from "../../src/domain/ledger.js";
import type { AccountState, LedgerEvent } from "../../src/domain/ledger.js";
import { decideSale, planSale } from "../../src/domain/order-book.js";
import type { Offer, SaleInput } from "../../src/domain/order-book.js";
import { CREATOR, MARKET_1, TRADER } from "../support/fakes.js";

const ONE = 1_000_000;

function refusal(action: () => unknown): DomainError {
  try {
    action();
  } catch (error) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error("Nothing was refused");
}

const BOOK: Offer[] = [
  { side: "YES", priceMicro: 500_000, sharesMicro: 10 * ONE },
  { side: "NO", priceMicro: 600_000, sharesMicro: 4 * ONE },
  { side: "NO", priceMicro: 650_000, sharesMicro: 10 * ONE },
];

/** A trader with no credits left who holds `yesMicro` YES shares. */
function holder(yesMicro: number): AccountState {
  const deposit = evolve(emptyUserAccount(TRADER), { type: "DepositCredited", data: { depositId: "dep-1", amountMicro: ONE } });
  const bought: LedgerEvent = { type: "SharesBought", data: { tradeId: "t-0", marketId: MARKET_1, side: "YES", sharesMicro: yesMicro, costMicro: ONE, tradeSequence: 1, fills: [] } };
  return evolve(deposit, bought);
}

/** A bot account with `pairs` microshares of each side and no credits. */
const botWith = (pairs: number): AccountState => evolve(emptyBotAccount(MARKET_1), { type: "BotFunded", data: { marketId: MARKET_1, creatorId: CREATOR, amountMicro: pairs } });

const sale = (patch: Partial<SaleInput> = {}): SaleInput => ({
  marketId: MARKET_1,
  tradeId: "t-1",
  tradeSequence: 2,
  offers: BOOK,
  side: "YES",
  sharesMicro: 6 * ONE,
  minProceedsMicro: null,
  trader: holder(10 * ONE),
  bot: botWith(20 * ONE),
  ...patch,
});

/** Balances plus pairs in existence, in microcredits. */
function worth(...accounts: AccountState[]): number {
  return accounts.reduce((sum, account) => sum + account.balanceMicro + holdingOf(account, MARKET_1).yesMicro, 0);
}

describe("planSale", () => {
  it("buys as many shares of the other side from its cheapest offers and pays out the rest of a credit each", () => {
    const plan = planSale(BOOK, "YES", 6 * ONE);

    expect(plan.fills).toEqual([
      { priceMicro: 600_000, sharesMicro: 4 * ONE, costMicro: 2_400_000 },
      { priceMicro: 650_000, sharesMicro: 2 * ONE, costMicro: 1_300_000 },
    ]);
    expect([plan.costMicro, plan.proceedsMicro, plan.averagePriceMicro, plan.worstPriceMicro]).toEqual([3_700_000, 2_300_000, 383_333, 650_000]);
    expect(plan.remaining).toEqual([BOOK[0], { side: "NO", priceMicro: 650_000, sharesMicro: 8 * ONE }]);
  });

  it("rounds each cost up, so that a sale never pays a microcredit too much", () => {
    // 3 x 0.6 = 1.8 microcredits cost 2.
    expect(planSale(BOOK, "YES", 3)).toMatchObject({ costMicro: 2, proceedsMicro: 1, averagePriceMicro: 333_333 });
    expect(planSale(BOOK, "YES", 1)).toMatchObject({ costMicro: 1, proceedsMicro: 0 });
  });

  it("refuses more than the offers of the other side hold and says how much that is", () => {
    const error = refusal(() => planSale(BOOK, "YES", 14 * ONE + 1));
    expect(error.code).toBe("insufficient_liquidity");
    expect(error.details).toEqual({ maxSharesMicro: 14 * ONE });
    expect(planSale(BOOK, "YES", 14 * ONE).remaining).toEqual([BOOK[0]]);
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])("refuses %s shares", (sharesMicro) => {
    expect(refusal(() => planSale(BOOK, "YES", sharesMicro)).code).toBe("invalid_shares");
  });
});

describe("decideSale", () => {
  it("takes the shares, pays the proceeds to a trader without credits and keeps every microcredit", () => {
    const input = sale();

    const result = decideSale(input);

    expect(result.trader.next.balanceMicro).toBe(2_300_000);
    expect(holdingOf(result.trader.next, MARKET_1)).toEqual({ yesMicro: 4 * ONE, noMicro: 0 });
    expect(result.trader.events).toMatchObject([{ type: "SharesSold", data: { side: "YES", sharesMicro: 6 * ONE, costMicro: 3_700_000, proceedsMicro: 2_300_000 } }]);
    // The bot gives NO shares for the trader's cost and keeps its YES.
    expect(result.bot.events).toMatchObject([{ type: "BotSharesSold", data: { side: "NO", sharesMicro: 6 * ONE, costMicro: 3_700_000, pairsCreatedMicro: 0 } }]);
    expect(holdingOf(result.bot.next, MARKET_1)).toEqual({ yesMicro: 20 * ONE, noMicro: 14 * ONE });
    // Both accounts and the pairs in existence are worth what they were: 6 pairs became 6 credits of cash.
    const pairs = holdingOf(result.trader.next, MARKET_1).yesMicro + holdingOf(result.bot.next, MARKET_1).yesMicro;
    expect(result.trader.next.balanceMicro + result.bot.next.balanceMicro + pairs).toBe(worth(input.trader, input.bot));
  });

  it("creates the pairs the bot is short of", () => {
    const result = decideSale(sale({ bot: { ...botWith(ONE), balanceMicro: 2 * ONE } }));

    expect(result.pairsCreatedMicro).toBe(5 * ONE);
    expect(result.bot.next.balanceMicro).toBe(2 * ONE + 3_700_000 - 5 * ONE);
    expect(holdingOf(result.bot.next, MARKET_1)).toEqual({ yesMicro: 6 * ONE, noMicro: 0 });
  });

  it("refuses a book that the bot account cannot back", () => {
    const error = refusal(() => decideSale(sale({ bot: botWith(ONE) })));
    expect([error.code, error.field]).toEqual(["insufficient_holdings", "sharesMicro"]);
  });

  it("sells all that is held and not a microshare more", () => {
    expect(holdingOf(decideSale(sale({ sharesMicro: 10 * ONE })).trader.next, MARKET_1).yesMicro).toBe(0);
    const error = refusal(() => decideSale(sale({ sharesMicro: 10 * ONE + 1 })));
    expect([error.code, error.details]).toEqual(["insufficient_shares", { heldMicro: 10 * ONE }]);
    expect(refusal(() => decideSale(sale({ side: "NO", sharesMicro: 1 }))).details).toEqual({ heldMicro: 0 });
  });

  it("refuses proceeds under the limit, and a sale that would return nothing", () => {
    expect(decideSale(sale({ minProceedsMicro: 2_300_000 })).plan.proceedsMicro).toBe(2_300_000);
    const below = refusal(() => decideSale(sale({ minProceedsMicro: 2_300_001 })));
    expect([below.code, below.details]).toEqual(["proceeds_below_minimum", { proceedsMicro: 2_300_000, minProceedsMicro: 2_300_001 }]);
    expect(refusal(() => decideSale(sale({ sharesMicro: 1 }))).details).toEqual({ proceedsMicro: 0, minProceedsMicro: 1 });
  });
});

describe("SharesSold", () => {
  const sold = (data: { sharesMicro: number; costMicro: number; proceedsMicro: number }): LedgerEvent => ({
    type: "SharesSold",
    data: { tradeId: "t-1", marketId: MARKET_1, side: "YES", tradeSequence: 2, fills: [], ...data },
  });

  it("replays to the state the decision gave", () => {
    const events: LedgerEvent[] = [
      { type: "DepositCredited", data: { depositId: "dep-1", amountMicro: ONE } },
      { type: "SharesBought", data: { tradeId: "t-0", marketId: MARKET_1, side: "YES", sharesMicro: 10 * ONE, costMicro: ONE, tradeSequence: 1, fills: [] } },
      ...decideSale(sale()).trader.events,
    ];
    expect(evolveAll(initialStateOf(`account:${TRADER}`), events)).toEqual(decideSale(sale()).trader.next);
  });

  it.each([
    ["more shares than are held", sold({ sharesMicro: 11 * ONE, costMicro: ONE, proceedsMicro: 10 * ONE })],
    ["proceeds that are not the shares less the cost", sold({ sharesMicro: 2, costMicro: 1, proceedsMicro: 2 })],
    ["negative proceeds", sold({ sharesMicro: 1, costMicro: 2, proceedsMicro: -1 })],
  ])("cannot take %s", (_name, event) => {
    expect(refusal(() => evolve(holder(10 * ONE), event)).code).toBe("invariant_violated");
  });
});
