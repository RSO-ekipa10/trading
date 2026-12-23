import { describe, expect, it } from "vitest";
import { decideDeposit, decideFunding, decision } from "../../src/domain/accounts.js";
import { DomainError } from "../../src/domain/errors.js";
import { emptyBotAccount, emptyUserAccount, holdingOf, nonEmptyPositions } from "../../src/domain/ledger.js";
import type { AccountState } from "../../src/domain/ledger.js";
import { decideBuy } from "../../src/domain/order-book.js";
import type { Offer } from "../../src/domain/order-book.js";
import { decideRefundSettlement } from "../../src/domain/settlement.js";
import type { MarketPayment, RefundInput } from "../../src/domain/settlement.js";
import type { Side } from "../../src/domain/units.js";
import { CREATOR, MARKET_1, TRADER } from "../support/fakes.js";

const CREDIT = 1_000_000;
const DEPOSIT = 1000;

const deposited = (userId: string): AccountState => decideDeposit(emptyUserAccount(userId), { depositId: `d-${userId}`, credits: DEPOSIT }).next;

/** A funded market in which trades and redemptions are played, with each user's payments counted on the side. */
function playedMarket(funding: number, userIds: readonly string[]) {
  const users = new Map([CREATOR, ...userIds].map((userId) => [userId, deposited(userId)]));
  const funded = decideFunding(users.get(CREATOR)!, emptyBotAccount(MARKET_1), { marketId: MARKET_1, creatorId: CREATOR, credits: funding });
  users.set(CREATOR, funded.creator.next);
  let bot = funded.bot.next;
  const paid = new Map<string, number>();
  const taken = new Map<string, number>();
  let trades = 0;

  const add = (book: Map<string, number>, userId: string, amount: number) => book.set(userId, (book.get(userId) ?? 0) + amount);

  const buy = (userId: string, side: Side, credits: number, priceMicro: number) => {
    const offers: Offer[] = [{ side, priceMicro, sharesMicro: 1_000_000 * CREDIT }];
    trades += 1;
    const bought = decideBuy({ marketId: MARKET_1, tradeId: `t-${trades}`, tradeSequence: trades, offers, side, credits, maxAveragePriceMicro: null, trader: users.get(userId)!, bot });
    users.set(userId, bought.trader.next);
    bot = bought.bot.next;
    add(paid, userId, credits * CREDIT);
  };

  const redeem = (userId: string, pairsMicro: number) => {
    trades += 1;
    users.set(userId, decision(users.get(userId)!, [{ type: "PairsRedeemed", data: { redemptionId: `r-${trades}`, marketId: MARKET_1, pairsMicro } }]).next);
    add(taken, userId, pairsMicro);
  };

  const input = (): RefundInput => {
    const payments: MarketPayment[] = [...new Set([...paid.keys(), ...taken.keys()])].map((userId) => ({
      streamId: `account:${userId}`,
      paidMicro: paid.get(userId) ?? 0,
      returnedMicro: taken.get(userId) ?? 0,
    }));
    return { marketId: MARKET_1, creatorId: CREATOR, fundingMicro: funding * CREDIT, bot, accounts: [...users.values()], payments };
  };

  return { users, paid, taken, buy, redeem, input, user: (userId: string) => users.get(userId)!, bot: () => bot };
}

/** The accounts as the decision leaves them; an account it did not touch stays as it was. */
function after(input: RefundInput) {
  const result = decideRefundSettlement(input);
  const accounts = new Map([...(input.bot ? [input.bot] : []), ...input.accounts].map((account) => [account.streamId, account]));
  for (const entry of result.decisions) accounts.set(entry.streamId, entry.next);
  const balance = (userId: string) => accounts.get(`account:${userId}`)!.balanceMicro;
  const refundOf = (userId: string): number => {
    const event = result.decisions.find((entry) => entry.streamId === `account:${userId}`)?.events.find((candidate) => candidate.type === "PositionRefunded");
    return event?.type === "PositionRefunded" ? event.data.refundMicro : 0;
  };
  return { ...result, accounts: [...accounts.values()], balance, refundOf };
}

function codeOf(work: () => unknown): string | undefined {
  try {
    work();
  } catch (error) {
    if (error instanceof DomainError) return error.code;
    throw error;
  }
  return undefined;
}

describe("refunding a market resolved INVALID", () => {
  it("pays back every buy of a trader on both sides and gives the creator exactly the funding", () => {
    const market = playedMarket(30, [TRADER, "trader-2"]);
    market.buy(TRADER, "YES", 13, 550_000);
    market.buy(TRADER, "NO", 7, 480_000);
    market.buy("trader-2", "NO", 9, 480_000);
    market.buy(TRADER, "YES", 1, 990_000);

    const settled = after(market.input());

    expect([settled.refundOf(TRADER), settled.refundOf("trader-2")]).toEqual([21 * CREDIT, 9 * CREDIT]);
    expect(settled.summary).toMatchObject({ payoutCount: 2, payoutTotalMicro: 30 * CREDIT, botPayoutMicro: 0, returnedToCreatorMicro: 30 * CREDIT });
    expect([settled.balance(TRADER), settled.balance("trader-2"), settled.balance(CREATOR)]).toEqual([DEPOSIT * CREDIT, DEPOSIT * CREDIT, DEPOSIT * CREDIT]);
    expect(settled.accounts.map((account) => nonEmptyPositions(account))).toEqual([{}, {}, {}, {}]);
    expect(settled.accounts[0]).toMatchObject({ kind: "bot", balanceMicro: 0 });
  });

  it("records the bot account first: its shares voided, the pairs released, the rest returned", () => {
    const market = playedMarket(30, [TRADER]);
    market.buy(TRADER, "YES", 10, 500_000);
    const held = holdingOf(market.bot(), MARKET_1);

    const { decisions } = after(market.input());

    expect(decisions[0]?.events).toEqual([
      { type: "BotVoided", data: { marketId: MARKET_1, yesMicro: held.yesMicro, noMicro: held.noMicro, releasedMicro: 30 * CREDIT, refundedMicro: 10 * CREDIT } },
      { type: "BotHoldingsReturned", data: { marketId: MARKET_1, creatorId: CREATOR, amountMicro: 30 * CREDIT } },
    ]);
  });

  it("keeps the profit of a trader who redeemed pairs, and it comes out of the creator's part", () => {
    const market = playedMarket(30, [TRADER, "trader-2"]);
    market.buy("trader-2", "NO", 5, 500_000);
    market.buy(TRADER, "YES", 2, 200_000);
    market.buy(TRADER, "NO", 2, 200_000);
    market.redeem(TRADER, 10 * CREDIT); // 4 credits paid, 10 taken out

    const settled = after(market.input());

    expect([settled.refundOf(TRADER), settled.refundOf("trader-2")]).toEqual([0, 5 * CREDIT]);
    expect(settled.summary).toMatchObject({ payoutCount: 1, returnedToCreatorMicro: 24 * CREDIT, claimedMicro: 5 * CREDIT, heldMicro: 29 * CREDIT });
    expect(settled.balance(TRADER)).toBe((DEPOSIT + 6) * CREDIT);
  });

  it("cuts every refund in proportion when profits exceed the funding, and the creator gets the rounding", () => {
    const holders = ["trader-2", "trader-3", "trader-4"];
    const market = playedMarket(10, [TRADER, ...holders]);
    for (const [index, holder] of holders.entries()) market.buy(holder, index < 2 ? "YES" : "NO", 10, 990_000);
    market.buy(TRADER, "YES", 2, 100_000);
    market.buy(TRADER, "NO", 2, 100_000);
    market.redeem(TRADER, 19 * CREDIT);

    const settled = after(market.input());

    // 10 funded + 34 paid - 19 taken out = 25 held for the 30 the holders paid.
    expect(settled.summary).toMatchObject({ heldMicro: 25 * CREDIT, claimedMicro: 30 * CREDIT, payoutCount: 3, returnedToCreatorMicro: 1 });
    expect(holders.map(settled.refundOf)).toEqual([8_333_333, 8_333_333, 8_333_333]);
    expect(settled.refundOf(TRADER)).toBe(0);
  });

  it("returns the whole funding of a market without trades", () => {
    const market = playedMarket(30, []);

    const settled = after(market.input());

    expect(settled.summary).toMatchObject({ payoutCount: 0, payoutTotalMicro: 0, returnedToCreatorMicro: 30 * CREDIT });
    expect(settled.balance(CREATOR)).toBe(DEPOSIT * CREDIT);
  });

  it("decides nothing for a market trading never saw funded", () => {
    expect(decideRefundSettlement({ marketId: MARKET_1, creatorId: CREATOR, fundingMicro: null, bot: null, accounts: [], payments: [] })).toEqual({
      decisions: [],
      summary: { payoutCount: 0, payoutTotalMicro: 0, botPayoutMicro: 0, returnedToCreatorMicro: 0, heldMicro: 0, claimedMicro: 0 },
    });
  });
});

describe("a market that does not add up is not refunded", () => {
  const traded = () => {
    const market = playedMarket(30, [TRADER]);
    market.buy(TRADER, "YES", 10, 500_000);
    return market.input();
  };
  const refused = (change: (input: RefundInput) => Partial<RefundInput>) => {
    const input = traded();
    return codeOf(() => decideRefundSettlement({ ...input, ...change(input) }));
  };

  it("passes as it was played", () => {
    expect(refused(() => ({}))).toBeUndefined();
  });

  it.each<[string, (input: RefundInput) => Partial<RefundInput>]>([
    ["a funding that differs by a microcredit", (input) => ({ fundingMicro: input.fundingMicro! + 1 })],
    ["a payment that is missing", () => ({ payments: [] })],
    ["a payment larger than what was paid", (input) => ({ payments: [{ ...input.payments[0]!, paidMicro: 11 * CREDIT }] })],
    ["a payment listed twice", (input) => ({ payments: [input.payments[0]!, input.payments[0]!] })],
    ["a negative payment", (input) => ({ payments: [{ ...input.payments[0]!, returnedMicro: -1 }] })],
    ["a payer whose account is not passed", (input) => ({ accounts: input.accounts.filter((account) => account.ownerId !== TRADER) })],
    ["no account for the creator", (input) => ({ accounts: input.accounts.filter((account) => account.ownerId !== CREATOR) })],
    ["a user listed twice", (input) => ({ accounts: [...input.accounts, input.accounts[0]!] })],
    ["no bot account", () => ({ bot: null })],
    ["the bot account of another market", () => ({ marketId: "018f3c1e-7a00-7000-8000-000000000999" })],
  ])("refuses %s", (_case, change) => {
    expect(refused(change)).toBe("invariant_violated");
  });
});

/** A small seeded generator, so that a failing history can be played again. */
function randomFrom(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}

/**
 * Up to 40 steps of a market whose YES price jumps between cheap and dear (NO costs the rest of the credit). One user
 * always takes the cheap side, so that after a jump it holds pairs it got for less than they pay; the others buy
 * either side.
 */
function randomMarket(seed: number, redeems: boolean) {
  const random = randomFrom(seed);
  const traders = [TRADER, "trader-2", "trader-3", CREATOR].slice(0, 2 + random(3));
  const funding = 1 + random(20);
  const market = playedMarket(funding, traders.filter((userId) => userId !== CREATOR));
  let yesPrice = 100_000;
  for (let step = random(40); step > 0; step -= 1) {
    if (random(4) === 0) yesPrice = [100_000, 200_000, 500_000, 800_000, 900_000][random(5)]!;
    const userId = traders[random(traders.length)]!;
    const { yesMicro, noMicro } = holdingOf(market.user(userId), MARKET_1);
    const pairs = Math.min(yesMicro, noMicro);
    if (redeems && pairs > 0 && random(2) === 0) {
      market.redeem(userId, random(2) === 0 ? pairs : 1 + random(pairs));
      continue;
    }
    const cheap: Side = yesPrice <= 500_000 ? "YES" : "NO";
    const side: Side = userId === TRADER ? cheap : random(2) === 0 ? "YES" : "NO";
    try {
      market.buy(userId, side, 1 + random(userId === TRADER ? 4 : 30), side === "YES" ? yesPrice : 1_000_000 - yesPrice);
    } catch (error) {
      // The bot cannot back every buy; such a trade does not happen.
      if (!(error instanceof DomainError) || !["insufficient_holdings", "insufficient_credits"].includes(error.code)) throw error;
    }
  }
  return { market, funding: funding * CREDIT };
}

const total = (book: Map<string, number>): number => [...book.values()].reduce((sum, amount) => sum + amount, 0);

/** Checks what holds after every refund, whatever was traded, and returns whether the refunds were cut. */
function checkConserved(seed: number, redeems: boolean): boolean {
  const { market, funding } = randomMarket(seed, redeems);
  const input = market.input();
  const settled = after(input);
  const label = `seed ${seed}`;

  const held = funding + total(market.paid) - total(market.taken);
  const refunds = input.accounts.map((account) => settled.refundOf(account.ownerId!));
  const refunded = refunds.reduce((sum, amount) => sum + amount, 0);
  expect(refunded + settled.summary.returnedToCreatorMicro, label).toBe(held);
  expect(settled.summary.payoutTotalMicro, label).toBe(refunded);

  // No microcredit appears or goes, and no share stays behind.
  expect(settled.accounts.reduce((sum, account) => sum + account.balanceMicro, 0), label).toBe(input.accounts.length * DEPOSIT * CREDIT);
  expect(settled.accounts.flatMap((account) => Object.keys(nonEmptyPositions(account))), label).toEqual([]);
  expect(settled.accounts.find((account) => account.kind === "bot")?.balanceMicro, label).toBe(0);

  const claims = input.accounts.map((account) => Math.max(0, (market.paid.get(account.ownerId!) ?? 0) - (market.taken.get(account.ownerId!) ?? 0)));
  const claimed = claims.reduce((sum, amount) => sum + amount, 0);
  if (claimed <= held) {
    expect(refunds, label).toEqual(claims);
    return false;
  }
  for (const [index, refund] of refunds.entries()) {
    // The share of the claim, rounded down: refund <= claim x held / claimed < refund + 1.
    const exact = BigInt(claims[index]!) * BigInt(held);
    expect(BigInt(refund) * BigInt(claimed) <= exact && exact < BigInt(refund + 1) * BigInt(claimed), label).toBe(true);
  }
  expect(settled.summary.returnedToCreatorMicro, label).toBeLessThan(claims.filter((claim) => claim > 0).length);
  return true;
}

describe("refunds over random trade histories", () => {
  const seeds = Array.from({ length: 1500 }, (_, index) => index + 1);

  it("make everybody whole when nothing was taken out: each trader its buys, the creator its funding", () => {
    for (const seed of seeds) {
      expect(checkConserved(seed, false), `seed ${seed}`).toBe(false);
    }
  });

  it("add up to what the market held when pairs were redeemed, cut in proportion where it fell short", () => {
    const cut = seeds.filter((seed) => checkConserved(seed, true));
    // The histories must reach the shortfall, or the test says nothing about it.
    expect(cut.length).toBeGreaterThan(10);
  });
});
