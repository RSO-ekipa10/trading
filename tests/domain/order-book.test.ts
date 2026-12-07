import { describe, expect, it } from "vitest";
import { DomainError } from "../../src/domain/errors.js";
import { emptyBotAccount, emptyUserAccount, evolve, holdingOf } from "../../src/domain/ledger.js";
import type { AccountState } from "../../src/domain/ledger.js";
import { assertOffersBacked, decideBuy, liquidityMicro, offersOf, parseOffers, planBuy, quoteBuy, sortOffers } from "../../src/domain/order-book.js";
import type { Offer } from "../../src/domain/order-book.js";
import { CREATOR, MARKET_1, TRADER } from "../support/fakes.js";

const ONE = 1_000_000;

/** Runs `action`, returns the DomainError it throws and fails the test when it throws anything else or nothing. */
function thrown(action: () => unknown): DomainError {
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(DomainError);
  return caught as DomainError;
}

const offer = (side: string, priceMicro: number, sharesMicro: number) => ({ side, priceMicro, sharesMicro });

/** A bot account funded with `credits` credits: that many pairs of shares, no credits left over. */
function botWithPairs(credits: number): AccountState {
  const funding = { marketId: MARKET_1, creatorId: CREATOR, amountMicro: credits * ONE };
  return evolve(emptyBotAccount(MARKET_1), { type: "BotFunded", data: funding });
}

function botWithPairsAndCash(pairs: number, cashMicro: number): AccountState {
  return { ...botWithPairs(pairs), balanceMicro: cashMicro };
}

function userWithBalance(credits: number): AccountState {
  const deposit = { depositId: "dep-1", amountMicro: credits * ONE };
  return evolve(emptyUserAccount(TRADER), { type: "DepositCredited", data: { ...deposit } });
}

const BOOK: Offer[] = [
  { side: "YES", priceMicro: 520_000, sharesMicro: 10 * ONE },
  { side: "YES", priceMicro: 500_000, sharesMicro: 10 * ONE },
  { side: "NO", priceMicro: 520_000, sharesMicro: 10 * ONE },
];

describe("parseOffers", () => {
  it("returns a valid book sorted, YES first and cheapest first", () => {
    expect(parseOffers(BOOK.map((entry) => ({ ...entry })), 5)).toEqual(sortOffers(BOOK));
    expect(offersOf(BOOK, "YES").map((entry) => entry.priceMicro)).toEqual([500_000, 520_000]);
  });

  it("treats an empty list as cancelling every offer", () => {
    expect(parseOffers([], 5)).toEqual([]);
  });

  it.each([
    ["a price off the 0.01 grid", [offer("YES", 995_000, 1)], "invalid_price"],
    ["a price of zero", [offer("YES", 0, 1)], "invalid_price"],
    ["a price of one credit", [offer("YES", ONE, 1)], "invalid_price"],
    ["zero shares", [offer("YES", 500_000, 0)], "invalid_shares"],
    ["an unknown side", [offer("MAYBE", 500_000, 1)], "invalid_side"],
    ["a body that is not a list", {}, "invalid_offers"],
    ["an entry that is not an object", [7], "invalid_offers"],
    ["the same side and price twice", [offer("NO", 500_000, 1), offer("NO", 500_000, 2)], "invalid_offers"],
  ])("refuses %s", (_name, body, code) => {
    expect(thrown(() => parseOffers(body, 5)).code).toBe(code);
  });

  it("names the offending field", () => {
    expect(thrown(() => parseOffers([offer("YES", ONE, 1)], 5)).field).toBe("offers[0].priceMicro");
  });

  it("refuses more offers per side than the limit", () => {
    const three = [10_000, 20_000, 30_000].map((step) => offer("YES", 500_000 + step, 1));
    expect(thrown(() => parseOffers(three, 2)).code).toBe("invalid_offers");
    expect(parseOffers(three, 3)).toHaveLength(3);
  });

  it("refuses a YES and a NO that together cost less than one credit, and reports the two prices", () => {
    const error = thrown(() => parseOffers([offer("YES", 480_000, 1), offer("NO", 510_000, 1)], 5));
    expect(error.code).toBe("crossed_offers");
    expect(error.details).toEqual({ yesPriceMicro: 480_000, noPriceMicro: 510_000 });
  });

  it("accepts a YES and a NO that cost exactly one credit together", () => {
    expect(parseOffers([offer("YES", 490_000, 1), offer("NO", 510_000, 1)], 5)).toHaveLength(2);
  });
});

describe("assertOffersBacked", () => {
  const bot = botWithPairsAndCash(10, 5 * ONE);

  it("lets each side offer what the bot holds plus the pairs its credits could still create", () => {
    expect(() => assertOffersBacked([offer("YES", 500_000, 15 * ONE) as Offer], bot)).not.toThrow();
  });

  it("refuses one share more than that", () => {
    const error = thrown(() => assertOffersBacked([offer("NO", 500_000, 15 * ONE + 1) as Offer], bot));
    expect(error.code).toBe("insufficient_holdings");
    expect(error.details).toMatchObject({ side: "NO", availableMicro: 15 * ONE });
  });

  it("reports a total beyond the exact integers as insufficient_holdings rather than a range error", () => {
    const half = 5_000_000_000_000_000;
    const book = [offer("YES", 400_000, half), offer("YES", 450_000, half)] as Offer[];
    const error = thrown(() => assertOffersBacked(book, bot));
    expect(error.code).toBe("insufficient_holdings");
    expect(error.details).toMatchObject({ side: "YES", offeredMicro: 2 * half, availableMicro: 15 * ONE });
  });
});

describe("quoteBuy and planBuy", () => {
  it("takes the cheapest offers first and spends exactly the amount", () => {
    const plan = quoteBuy(BOOK, "YES", 7);
    // 10 shares at 0.50 cost 5 credits; the other 2 credits buy 3.846153 shares at 0.52.
    expect(plan.fills).toEqual([
      { priceMicro: 500_000, sharesMicro: 10 * ONE, costMicro: 5 * ONE },
      { priceMicro: 520_000, sharesMicro: 3_846_153, costMicro: 2 * ONE },
    ]);
    expect(plan).toMatchObject({ costMicro: 7 * ONE, sharesMicro: 13_846_153, averagePriceMicro: 505_556, worstPriceMicro: 520_000 });
  });

  it("leaves the unsold part of a partly filled offer in the book", () => {
    const { remaining } = quoteBuy(BOOK, "YES", 7);
    expect(remaining).toEqual([
      { side: "YES", priceMicro: 520_000, sharesMicro: 6_153_847 },
      { side: "NO", priceMicro: 520_000, sharesMicro: 10 * ONE },
    ]);
  });

  it("drops an offer that is bought out completely", () => {
    const plan = quoteBuy(BOOK, "YES", 5);
    expect(plan.fills).toEqual([{ priceMicro: 500_000, sharesMicro: 10 * ONE, costMicro: 5 * ONE }]);
    expect(offersOf(plan.remaining, "YES")).toEqual([{ side: "YES", priceMicro: 520_000, sharesMicro: 10 * ONE }]);
  });

  it("refuses more than the side holds and names the largest whole amount that would fit", () => {
    expect(liquidityMicro(BOOK, "YES")).toBe(10_200_000);
    const error = thrown(() => quoteBuy(BOOK, "YES", 11));
    expect(error.code).toBe("insufficient_liquidity");
    expect(error.details).toEqual({ maxAmount: 10 });
  });

  it("reports a maximum of zero for a side with no offers", () => {
    expect(thrown(() => quoteBuy([], "NO", 1)).details).toEqual({ maxAmount: 0 });
  });

  it("refuses an amount of zero", () => {
    expect(thrown(() => planBuy(BOOK, "YES", 0)).code).toBe("invalid_amount");
  });
});

describe("decideBuy", () => {
  const common = { marketId: MARKET_1, offers: BOOK, tradeId: "trade-1", tradeSequence: 1, maxAveragePriceMicro: null };
  const buyYes = (trader: AccountState, bot: AccountState, extra: { maxAveragePriceMicro?: number | null } = {}) =>
    decideBuy({ ...common, trader, bot, side: "YES", credits: 7, ...extra });

  it("pays the credits to the bot account and hands the shares to the trader", () => {
    const result = buyYes(userWithBalance(100), botWithPairs(50));
    expect(result.trader.next.balanceMicro).toBe(93 * ONE);
    expect(holdingOf(result.trader.next, MARKET_1)).toEqual({ yesMicro: 13_846_153, noMicro: 0 });
    expect(result.bot.next.balanceMicro).toBe(7 * ONE);
    expect(holdingOf(result.bot.next, MARKET_1)).toEqual({ yesMicro: 50 * ONE - 13_846_153, noMicro: 50 * ONE });
    expect(result.pairsCreatedMicro).toBe(0);
  });

  it("writes one event per account with the trade ids and the version it expects", () => {
    const result = buyYes(userWithBalance(100), botWithPairs(50));
    expect(result.trader.events[0]).toMatchObject({ type: "SharesBought", data: { tradeId: "trade-1", tradeSequence: 1, costMicro: 7 * ONE } });
    expect(result.bot.expectedVersion).toBe(1);
  });

  it("creates the pairs the bot is short of out of its own credits", () => {
    const result = buyYes(userWithBalance(100), botWithPairsAndCash(5, 10 * ONE));
    const created = 13_846_153 - 5 * ONE;
    expect(result.pairsCreatedMicro).toBe(created);
    expect(result.bot.next.balanceMicro).toBe(17 * ONE - created);
    expect(holdingOf(result.bot.next, MARKET_1)).toEqual({ yesMicro: 0, noMicro: 5 * ONE + created });
    expect(result.bot.events[0]).toMatchObject({ type: "BotSharesSold", data: { pairsCreatedMicro: 8_846_153 } });
  });

  it("can pay for those pairs with the credits the trader just paid", () => {
    const result = buyYes(userWithBalance(100), botWithPairs(10));
    expect(result.pairsCreatedMicro).toBe(3_846_153);
    expect(result.bot.next.balanceMicro).toBe(7 * ONE - 3_846_153);
    expect(holdingOf(result.bot.next, MARKET_1)).toEqual({ yesMicro: 0, noMicro: 13_846_153 });
  });

  it("refuses a trader who cannot pay", () => {
    expect(thrown(() => buyYes(userWithBalance(6), botWithPairs(50))).code).toBe("insufficient_credits");
  });

  it("refuses an average price above the limit and accepts one equal to it (DM-18)", () => {
    const error = thrown(() => buyYes(userWithBalance(100), botWithPairs(50), { maxAveragePriceMicro: 505_000 }));
    expect(error.code).toBe("price_limit_exceeded");
    expect(error.details).toEqual({ averagePriceMicro: 505_556, maxAveragePriceMicro: 505_000 });
    const exact = buyYes(userWithBalance(100), botWithPairs(50), { maxAveragePriceMicro: 505_556 });
    expect(exact.plan.costMicro).toBe(7 * ONE);
  });

  it("refuses a book the bot could not deliver", () => {
    const unfunded = emptyBotAccount(MARKET_1, CREATOR);
    expect(thrown(() => buyYes(userWithBalance(100), unfunded)).code).toBe("insufficient_holdings");
  });

  it("reports an invariant violation when the trader account is a bot account", () => {
    const error = thrown(() => decideBuy({ ...common, trader: botWithPairs(1), bot: botWithPairs(1), side: "YES", credits: 1 }));
    expect(error.code).toBe("invariant_violated");
  });

  it("reports an invariant violation when the bot account belongs to another market", () => {
    const elsewhere = emptyBotAccount("018f3c1e-7a00-7000-8000-000000000999", CREATOR);
    const error = thrown(() => decideBuy({ ...common, trader: userWithBalance(100), bot: elsewhere, side: "YES", credits: 1 }));
    expect(error.code).toBe("invariant_violated");
  });

  it("stays backed on both sides through four buys in a row", () => {
    let trader = userWithBalance(1000);
    let bot = botWithPairs(20);
    let offers: Offer[] = [
      { side: "YES", priceMicro: 600_000, sharesMicro: 20 * ONE },
      { side: "NO", priceMicro: 450_000, sharesMicro: 20 * ONE },
    ];
    assertOffersBacked(offers, bot);
    (["YES", "NO", "YES", "NO"] as const).forEach((side, turn) => {
      const result = decideBuy({ ...common, trader, bot, offers, side, credits: 4, tradeId: `trade-${turn}`, tradeSequence: turn + 1 });
      ({ next: trader } = result.trader);
      ({ next: bot } = result.bot);
      offers = result.plan.remaining;
      assertOffersBacked(offers, bot);
    });
    expect(trader.balanceMicro).toBe(984 * ONE);
    expect(bot.balanceMicro).toBeGreaterThanOrEqual(0);
  });
});
