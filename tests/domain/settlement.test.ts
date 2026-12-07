import { describe, expect, it } from "vitest";
import { decideDeposit, decideFunding } from "../../src/domain/accounts.js";
import { DomainError } from "../../src/domain/errors.js";
import { emptyBotAccount, emptyUserAccount, holdingOf, nonEmptyPositions } from "../../src/domain/ledger.js";
import type { AccountState } from "../../src/domain/ledger.js";
import { decideBuy } from "../../src/domain/order-book.js";
import type { Offer } from "../../src/domain/order-book.js";
import { decideSettlement } from "../../src/domain/settlement.js";
import type { SettlementInput } from "../../src/domain/settlement.js";
import type { Side } from "../../src/domain/units.js";
import { CREATOR, MARKET_1, TRADER } from "../support/fakes.js";

const SHARE = 1_000_000;
const OTHER_MARKET = "018f3c1e-7a00-7000-8000-000000000999";

function codeOf(work: () => unknown): string | undefined {
  try {
    work();
  } catch (error) {
    if (error instanceof DomainError) return error.code;
    throw error;
  }
  return undefined;
}

const sumBalances = (accounts: readonly AccountState[]): number => accounts.reduce((sum, account) => sum + account.balanceMicro, 0);

const settle = (overrides: Partial<SettlementInput>) =>
  decideSettlement({ marketId: MARKET_1, outcome: "YES", creatorId: CREATOR, bot: null, accounts: [], ...overrides });

const depositedUser = (userId: string, credits: number): AccountState => decideDeposit(emptyUserAccount(userId), { depositId: `d-${userId}`, credits }).next;

/** A creator who funds 30 credits, alice who buys YES for 13 and bob who buys NO for 9, from offers at 0.55 and 0.48. */
function tradedMarket() {
  const creatorFunds = decideFunding(depositedUser(CREATOR, 5000), emptyBotAccount(MARKET_1), { marketId: MARKET_1, creatorId: CREATOR, credits: 30 });
  const offers: Offer[] = [
    { side: "YES", priceMicro: 550_000, sharesMicro: 30 * SHARE },
    { side: "NO", priceMicro: 480_000, sharesMicro: 30 * SHARE },
  ];
  const base = { marketId: MARKET_1, maxAveragePriceMicro: null };
  const aliceBuys = decideBuy({ ...base, trader: depositedUser(TRADER, 100), bot: creatorFunds.bot.next, side: "YES", credits: 13, offers, tradeId: "t-1", tradeSequence: 1 });
  const bobBuys = decideBuy({ ...base, trader: depositedUser("trader-2", 100), bot: aliceBuys.bot.next, side: "NO", credits: 9, offers: aliceBuys.plan.remaining, tradeId: "t-2", tradeSequence: 2 });
  const creator = creatorFunds.creator.next;
  const alice = aliceBuys.trader.next;
  const bob = bobBuys.trader.next;
  return { creator, alice, bob, bot: bobBuys.bot.next, creditsInPlay: sumBalances([depositedUser(CREATOR, 5000), depositedUser(TRADER, 100), depositedUser("trader-2", 100)]) };
}

const settleTraded = (outcome: Side) => {
  const market = tradedMarket();
  // Passed out of order on purpose: the decision sorts them.
  const result = settle({ outcome, bot: market.bot, accounts: [market.bob, market.creator, market.alice] });
  return { market, result };
};

describe.each([
  ["YES", 23_636_363, 22 * SHARE + 6_363_637],
  ["NO", 18_750_000, 22 * SHARE + 11_250_000],
] as const)("settling a traded market resolved %s", (outcome, payoutTotalMicro, returnedToCreatorMicro) => {
  it("pays the one winner and returns the rest of the bot account to the creator", () => {
    // Alice bought 23.636363 YES for 13 credits at 0.55, Bob 18.75 NO for 9 credits at 0.48.
    const { result } = settleTraded(outcome);
    expect(result.summary).toMatchObject({ payoutCount: 1, payoutTotalMicro, returnedToCreatorMicro });
  });

  it("leaves no shares and conserves every credit", () => {
    const { market, result } = settleTraded(outcome);
    const after = result.decisions.map((entry) => entry.next);
    const users = after.filter((account) => account.kind === "user");
    const bot = after.find((account) => account.kind === "bot");

    expect(bot?.balanceMicro).toBe(0);
    expect(bot && nonEmptyPositions(bot)).toEqual({});
    for (const user of users) expect(holdingOf(user, MARKET_1)).toEqual({ yesMicro: 0, noMicro: 0 });
    // All three users are among the decisions (the creator gets the return), so their sum is the whole money supply.
    expect(users).toHaveLength(3);
    expect(sumBalances(users)).toBe(market.creditsInPlay);
  });
});

describe("the shape of a settlement", () => {
  it("lists the bot account first, then the users by stream id", () => {
    const { result } = settleTraded("YES");
    expect(result.decisions.map((entry) => entry.streamId)).toEqual([`bot:${MARKET_1}`, "account:admin-1", "account:trader-1", "account:trader-2"]);
  });

  it("settles the bot, then returns what it holds", () => {
    const { result } = settleTraded("YES");
    expect(result.decisions[0]?.events.map((event) => event.type)).toEqual(["BotSettled", "BotHoldingsReturned"]);
  });

  it("gives the creator a return event and the losing trader a zero payout", () => {
    const { result } = settleTraded("YES");
    expect(result.decisions[1]?.events).toEqual([{ type: "HoldingsReturned", data: { marketId: MARKET_1, amountMicro: result.summary.returnedToCreatorMicro } }]);
    expect(result.decisions[3]?.events[0]).toMatchObject({ type: "PositionSettled", data: { outcome: "YES", payoutMicro: 0 } });
  });

  it("extends each stream from the version it was loaded at", () => {
    const { market, result } = settleTraded("NO");
    expect(result.decisions.map((entry) => entry.expectedVersion)).toEqual([market.bot, market.creator, market.alice, market.bob].map((account) => account.version));
  });
});

describe("a market with nothing to return", () => {
  it("settles a market trading never saw funded as no decisions at all", () => {
    expect(settle({ outcome: "NO" })).toEqual({
      decisions: [],
      summary: { payoutTotalMicro: 0, payoutCount: 0, botPayoutMicro: 0, returnedToCreatorMicro: 0 },
    });
  });

  it("settles an empty bot account without a return event and without needing the creator", () => {
    const result = settle({ bot: emptyBotAccount(MARKET_1) });
    expect(result.decisions).toHaveLength(1);
    expect(result.decisions[0]?.events.map((event) => event.type)).toEqual(["BotSettled"]);
    expect(result.summary.returnedToCreatorMicro).toBe(0);
  });
});

describe("a funded market without trades", () => {
  const funded = () => decideFunding(depositedUser(CREATOR, 100), emptyBotAccount(MARKET_1), { marketId: MARKET_1, creatorId: CREATOR, credits: 30 });

  it.each(["YES", "NO"] as const)("pays the bot its 30 winning shares for %s and returns them with no user payout", (outcome) => {
    const { creator, bot } = funded();
    const result = settle({ outcome, bot: bot.next, accounts: [creator.next] });
    expect(result.summary).toEqual({ payoutTotalMicro: 0, payoutCount: 0, botPayoutMicro: 30 * SHARE, returnedToCreatorMicro: 30 * SHARE });
    expect(sumBalances(result.decisions.map((entry) => entry.next).filter((account) => account.kind === "user"))).toBe(100 * SHARE);
  });

  it("puts a creator's own position and the return into one decision", () => {
    const { creator, bot } = funded();
    const buy = decideBuy({
      trader: creator.next,
      bot: bot.next,
      marketId: MARKET_1,
      side: "YES",
      credits: 10,
      maxAveragePriceMicro: null,
      offers: [{ side: "YES", priceMicro: 500_000, sharesMicro: 30 * SHARE }],
      tradeId: "t-1",
      tradeSequence: 1,
    });
    const result = settle({ outcome: "YES", bot: buy.bot.next, accounts: [buy.trader.next] });
    const own = result.decisions.find((entry) => entry.streamId === `account:${CREATOR}`);
    expect(own?.events.map((event) => event.type)).toEqual(["PositionSettled", "HoldingsReturned"]);
    expect(result.summary.payoutCount).toBe(1);
  });
});

describe("refusals", () => {
  const fundedBot = () => decideFunding(depositedUser(CREATOR, 100), emptyBotAccount(MARKET_1), { marketId: MARKET_1, creatorId: CREATOR, credits: 30 }).bot.next;

  it("needs the creator's account whenever the bot account holds something", () => {
    expect(codeOf(() => settle({ bot: fundedBot() }))).toBe("invariant_violated");
  });

  it("refuses the bot account of another market", () => {
    expect(codeOf(() => settle({ bot: emptyBotAccount(OTHER_MARKET) }))).toBe("invariant_violated");
  });

  it("refuses a user account passed as the bot", () => {
    expect(codeOf(() => settle({ bot: emptyUserAccount(TRADER) }))).toBe("invariant_violated");
  });

  it("refuses a bot account among the users", () => {
    expect(codeOf(() => settle({ accounts: [emptyBotAccount(MARKET_1)] }))).toBe("invariant_violated");
  });

  it("refuses the same user twice", () => {
    const alice = emptyUserAccount(TRADER);
    expect(codeOf(() => settle({ accounts: [alice, alice] }))).toBe("invariant_violated");
  });
});
