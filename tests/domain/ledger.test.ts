import { describe, expect, it } from "vitest";
import {
  BOT_EVENT_TYPES,
  LEDGER_EVENT_TYPES,
  USER_EVENT_TYPES,
  botStreamId,
  businessKeyOf,
  emptyBotAccount,
  emptyUserAccount,
  evolve,
  evolveAll,
  holdingOf,
  initialStateOf,
  isMarketId,
  isUserId,
  nonEmptyPositions,
  parseMarketId,
  parseStreamId,
  parseUserId,
  replayStream,
  userStreamId,
} from "../../src/domain/ledger.js";
import type { AccountState, LedgerEvent } from "../../src/domain/ledger.js";
import { CREATOR, MARKET_1, MARKET_2, TRADER } from "../support/fakes.js";

const refusal = (code: string) => expect.objectContaining({ name: "DomainError", code });

const USER_STREAM = userStreamId(TRADER);
const BOT_STREAM = botStreamId(MARKET_1);

function userHolding(positions: AccountState["positions"], balanceMicro = 0): AccountState {
  return { ...emptyUserAccount(TRADER), positions, balanceMicro };
}

function fundedBot(amountMicro: number): AccountState {
  return evolve(emptyBotAccount(MARKET_1), { type: "BotFunded", data: { marketId: MARKET_1, creatorId: CREATOR, amountMicro } });
}

describe("ids", () => {
  it("accept identity subjects of 1 to 255 characters without control characters or edge spaces", () => {
    for (const good of ["trader-1", "8d0c6f0e-subject", "x".repeat(255), "with space inside"]) expect(isUserId(good)).toBe(true);
    for (const bad of ["", " padded", "padded ", "line\nbreak", "tab\there", "x".repeat(256), 7, null]) expect(isUserId(bad)).toBe(false);
  });

  it("make parseUserId name the field it refused", () => {
    expect(parseUserId("8d0c6f0e-subject")).toBe("8d0c6f0e-subject");
    expect(() => parseUserId(" x", "subject")).toThrow(expect.objectContaining({ code: "invalid_user_id", field: "subject" }));
  });

  it("recognise market UUIDs in any case and return them in lower case", () => {
    expect([isMarketId(MARKET_1), isMarketId(MARKET_1.toUpperCase()), isMarketId("market-1"), isMarketId(null)]).toEqual([true, true, false, false]);
    expect(parseMarketId(MARKET_1.toUpperCase())).toBe(MARKET_1);
    expect(() => parseMarketId("market-1")).toThrow(refusal("invalid_market_id"));
  });
});

describe("stream ids", () => {
  it("name one stream per user account and one per market's bot account", () => {
    expect(USER_STREAM).toBe("account:trader-1");
    expect(BOT_STREAM).toBe(`bot:${MARKET_1}`);
    expect(botStreamId(MARKET_1.toUpperCase())).toBe(BOT_STREAM);
  });

  it("are parsed back into the kind and the owner key", () => {
    expect(parseStreamId(USER_STREAM)).toEqual({ kind: "user", userId: TRADER });
    expect(parseStreamId(BOT_STREAM)).toEqual({ kind: "bot", marketId: MARKET_1 });
  });

  it("are not parsed when they are not ours", () => {
    for (const foreign of ["other:1", "account:", "account: padded", "bot:not-a-uuid", `bot:${MARKET_1.toUpperCase()}`, ""]) {
      expect(parseStreamId(foreign)).toBeNull();
    }
  });

  it("give the empty state a replay starts from", () => {
    expect(initialStateOf(USER_STREAM)).toEqual(emptyUserAccount(TRADER));
    expect(initialStateOf(BOT_STREAM)).toMatchObject({ kind: "bot", marketId: MARKET_1, ownerId: null, version: 0, balanceMicro: 0 });
    expect(() => initialStateOf("other:1")).toThrow(refusal("invariant_violated"));
  });
});

describe("event types", () => {
  it("are listed once each, split by the kind of stream that may hold them", () => {
    expect(new Set(LEDGER_EVENT_TYPES).size).toBe(LEDGER_EVENT_TYPES.length);
    expect(LEDGER_EVENT_TYPES).toHaveLength(16);
    expect(USER_EVENT_TYPES).toContain("SharesBought");
    expect(BOT_EVENT_TYPES).toContain("BotSharesSold");
    expect(USER_EVENT_TYPES).not.toContain("BotFunded");
    expect(BOT_EVENT_TYPES).not.toContain("DepositCredited");
    expect([...USER_EVENT_TYPES, ...BOT_EVENT_TYPES].filter((type) => type === "PairsRedeemed")).toHaveLength(2);
    expect(new Set([...USER_EVENT_TYPES, ...BOT_EVENT_TYPES])).toEqual(new Set(LEDGER_EVENT_TYPES));
  });
});

describe("business keys", () => {
  const settlement = { marketId: MARKET_1, outcome: "YES" as const, yesMicro: 0, noMicro: 0, payoutMicro: 0 };
  const cases: Array<[string, string, LedgerEvent, string]> = [
    ["CreditsGranted", USER_STREAM, { type: "CreditsGranted", data: { grantId: "g-1", amountMicro: 1, reason: "seed" } }, "g-1"],
    ["DepositCredited", USER_STREAM, { type: "DepositCredited", data: { depositId: "d-1", amountMicro: 1 } }, "d-1"],
    ["WithdrawalDebited", USER_STREAM, { type: "WithdrawalDebited", data: { withdrawalId: "w-1", amountMicro: 1 } }, "w-1"],
    ["WithdrawalRefunded", USER_STREAM, { type: "WithdrawalRefunded", data: { withdrawalId: "w-1", amountMicro: 1 } }, "w-1"],
    ["MarketFundingPaid", USER_STREAM, { type: "MarketFundingPaid", data: { marketId: MARKET_1, amountMicro: 1 } }, MARKET_1],
    [
      "SharesBought",
      USER_STREAM,
      { type: "SharesBought", data: { tradeId: "t-1", marketId: MARKET_1, side: "YES", sharesMicro: 1, costMicro: 1, tradeSequence: 1, fills: [] } },
      "t-1",
    ],
    [
      "SharesSold",
      USER_STREAM,
      { type: "SharesSold", data: { tradeId: "t-1", marketId: MARKET_1, side: "YES", sharesMicro: 2, costMicro: 1, proceedsMicro: 1, tradeSequence: 2, fills: [] } },
      "t-1",
    ],
    ["PositionSettled", USER_STREAM, { type: "PositionSettled", data: settlement }, `${MARKET_1}/${USER_STREAM}`],
    ["HoldingsReturned", USER_STREAM, { type: "HoldingsReturned", data: { marketId: MARKET_1, amountMicro: 1 } }, MARKET_1],
    ["BotFunded", BOT_STREAM, { type: "BotFunded", data: { marketId: MARKET_1, creatorId: CREATOR, amountMicro: 1 } }, MARKET_1],
    [
      "BotSharesSold",
      BOT_STREAM,
      { type: "BotSharesSold", data: { tradeId: "t-1", side: "NO", sharesMicro: 1, costMicro: 1, pairsCreatedMicro: 0, tradeSequence: 1 } },
      "t-1",
    ],
    ["BotSettled", BOT_STREAM, { type: "BotSettled", data: settlement }, MARKET_1],
    ["BotHoldingsReturned", BOT_STREAM, { type: "BotHoldingsReturned", data: { marketId: MARKET_1, creatorId: CREATOR, amountMicro: 1 } }, MARKET_1],
    ["PairsRedeemed", USER_STREAM, { type: "PairsRedeemed", data: { redemptionId: "r-1", marketId: MARKET_1, pairsMicro: 1 } }, `r-1/${USER_STREAM}`],
    [
      "PositionRefunded",
      USER_STREAM,
      { type: "PositionRefunded", data: { marketId: MARKET_1, yesMicro: 0, noMicro: 0, paidMicro: 1, returnedMicro: 0, refundMicro: 1 } },
      `${MARKET_1}/${USER_STREAM}`,
    ],
    ["BotVoided", BOT_STREAM, { type: "BotVoided", data: { marketId: MARKET_1, yesMicro: 0, noMicro: 0, releasedMicro: 0, refundedMicro: 0 } }, MARKET_1],
  ];

  it.each(cases)("%s on its stream is keyed by its own id", (_type, streamId, event, key) => {
    expect(businessKeyOf(streamId, event)).toBe(key);
  });

  it("covers every event type", () => {
    expect(cases.map(([type]) => type).sort()).toEqual([...LEDGER_EVENT_TYPES].sort());
  });

  it("differs per stream for a redemption, which may write the user's and the bot's stream in one transaction", () => {
    const redeemed: LedgerEvent = { type: "PairsRedeemed", data: { redemptionId: "r-1", marketId: MARKET_1, pairsMicro: 1 } };
    expect(businessKeyOf(BOT_STREAM, redeemed)).toBe(`r-1/${BOT_STREAM}`);
    expect(businessKeyOf(BOT_STREAM, redeemed)).not.toBe(businessKeyOf(USER_STREAM, redeemed));
  });
});

describe("a user stream", () => {
  const events: LedgerEvent[] = [
    { type: "DepositCredited", data: { depositId: "d-1", amountMicro: 100_000_000 } },
    { type: "SharesBought", data: { tradeId: "t-1", marketId: MARKET_1, side: "YES", sharesMicro: 20_000_000, costMicro: 10_000_000, tradeSequence: 1, fills: [] } },
    { type: "SharesBought", data: { tradeId: "t-2", marketId: MARKET_2, side: "NO", sharesMicro: 5_000_000, costMicro: 2_000_000, tradeSequence: 1, fills: [] } },
    { type: "WithdrawalDebited", data: { withdrawalId: "w-1", amountMicro: 8_000_000 } },
    { type: "PositionSettled", data: { marketId: MARKET_1, outcome: "YES", yesMicro: 20_000_000, noMicro: 0, payoutMicro: 20_000_000 } },
    { type: "HoldingsReturned", data: { marketId: MARKET_2, amountMicro: 1 } },
  ];

  it("folds into a balance, positions and a version", () => {
    const state = evolveAll(emptyUserAccount(TRADER), events);
    expect(state.version).toBe(events.length);
    expect(state.balanceMicro).toBe(100_000_000 - 10_000_000 - 2_000_000 - 8_000_000 + 20_000_000 + 1);
    expect(nonEmptyPositions(state)).toEqual({ [MARKET_2]: { yesMicro: 0, noMicro: 5_000_000 } });
    expect(holdingOf(state, MARKET_1)).toEqual({ yesMicro: 0, noMicro: 0 });
    expect(holdingOf(state, "unknown-market")).toEqual({ yesMicro: 0, noMicro: 0 });
  });

  it("is the same when replayed from its id", () => {
    expect(replayStream(USER_STREAM, events)).toEqual(evolveAll(emptyUserAccount(TRADER), events));
  });

  it("credits grants and refunds, and debits funding", () => {
    const state = evolveAll(emptyUserAccount(TRADER), [
      { type: "CreditsGranted", data: { grantId: "g", amountMicro: 9, reason: "seed" } },
      { type: "WithdrawalRefunded", data: { withdrawalId: "w", amountMicro: 3 } },
      { type: "MarketFundingPaid", data: { marketId: MARKET_1, amountMicro: 4 } },
    ]);
    expect(state.balanceMicro).toBe(8);
  });

  it("leaves the state it was given untouched", () => {
    const before = emptyUserAccount(TRADER);
    evolve(before, events[0]!);
    expect(before).toEqual(emptyUserAccount(TRADER));
  });

  it("lists only positions that hold shares", () => {
    const state = userHolding({ [MARKET_1]: { yesMicro: 0, noMicro: 0 }, [MARKET_2]: { yesMicro: 1, noMicro: 0 } });
    expect(nonEmptyPositions(state)).toEqual({ [MARKET_2]: { yesMicro: 1, noMicro: 0 } });
  });
});

describe("a bot stream", () => {
  it("takes its owner from the funding and holds the pairs", () => {
    const funded = fundedBot(10_000_000);
    expect(funded).toMatchObject({ ownerId: CREATOR, balanceMicro: 0, version: 1 });
    expect(holdingOf(funded, MARKET_1)).toEqual({ yesMicro: 10_000_000, noMicro: 10_000_000 });
  });

  it("folds a trade that creates pairs from credits, then settlement and the return of its holdings", () => {
    // It sells 12 YES but holds 10: the 6 credits received pay for 2 new pairs.
    const sold = evolve(fundedBot(10_000_000), {
      type: "BotSharesSold",
      data: { tradeId: "t-1", side: "YES", sharesMicro: 12_000_000, costMicro: 6_000_000, pairsCreatedMicro: 2_000_000, tradeSequence: 1 },
    });
    expect(sold.balanceMicro).toBe(4_000_000);
    expect(holdingOf(sold, MARKET_1)).toEqual({ yesMicro: 0, noMicro: 12_000_000 });

    const settled = evolve(sold, { type: "BotSettled", data: { marketId: MARKET_1, outcome: "NO", yesMicro: 0, noMicro: 12_000_000, payoutMicro: 12_000_000 } });
    expect(settled.balanceMicro).toBe(16_000_000);

    const returned = evolve(settled, { type: "BotHoldingsReturned", data: { marketId: MARKET_1, creatorId: CREATOR, amountMicro: 16_000_000 } });
    expect(returned).toMatchObject({ balanceMicro: 0, version: 4 });
    expect(nonEmptyPositions(returned)).toEqual({});
  });

  it("sells NO shares as readily as YES ones", () => {
    const sold = evolve(fundedBot(10), {
      type: "BotSharesSold",
      data: { tradeId: "t-2", side: "NO", sharesMicro: 4, costMicro: 1, pairsCreatedMicro: 0, tradeSequence: 1 },
    });
    expect(holdingOf(sold, MARKET_1)).toEqual({ yesMicro: 10, noMicro: 6 });
    expect(sold.balanceMicro).toBe(1);
  });
});

describe("redeeming pairs", () => {
  const redeem: LedgerEvent = { type: "PairsRedeemed", data: { redemptionId: "r-1", marketId: MARKET_1, pairsMicro: 3 } };

  it("turns pairs back into credits on a user stream", () => {
    const next = evolve(userHolding({ [MARKET_1]: { yesMicro: 3, noMicro: 5 } }), redeem);
    expect(next.balanceMicro).toBe(3);
    expect(holdingOf(next, MARKET_1)).toEqual({ yesMicro: 0, noMicro: 2 });
  });

  it("does the same on a bot stream of that market", () => {
    const next = evolve(fundedBot(10), redeem);
    expect(next.balanceMicro).toBe(3);
    expect(holdingOf(next, MARKET_1)).toEqual({ yesMicro: 7, noMicro: 7 });
  });

  it("is refused on the bot stream of another market", () => {
    expect(() => evolve(fundedBot(10), { ...redeem, data: { ...redeem.data, marketId: MARKET_2 } })).toThrow(refusal("invariant_violated"));
  });
});

describe("voiding a market", () => {
  const refunded = { marketId: MARKET_1, yesMicro: 4, noMicro: 1, paidMicro: 3, returnedMicro: 0, refundMicro: 3 };
  const voided = { marketId: MARKET_1, yesMicro: 10, noMicro: 10, releasedMicro: 14, refundedMicro: 3 };

  it("empties a user's position and credits the refund", () => {
    const next = evolve(userHolding({ [MARKET_1]: { yesMicro: 4, noMicro: 1 } }, 2), { type: "PositionRefunded", data: refunded });
    expect(next.balanceMicro).toBe(5);
    expect(nonEmptyPositions(next)).toEqual({});
  });

  it("empties the bot account and leaves it the released credits less the refunds", () => {
    const next = evolve(fundedBot(10), { type: "BotVoided", data: voided });
    expect(next.balanceMicro).toBe(11);
    expect(nonEmptyPositions(next)).toEqual({});
  });

  it("is refused when the event does not carry exactly what the account holds, or carries a negative refund", () => {
    const holder = userHolding({ [MARKET_1]: { yesMicro: 4, noMicro: 1 } }, 10);
    expect(() => evolve(holder, { type: "PositionRefunded", data: { ...refunded, yesMicro: 3 } })).toThrow(refusal("invariant_violated"));
    expect(() => evolve(holder, { type: "PositionRefunded", data: { ...refunded, refundMicro: -1 } })).toThrow(refusal("invariant_violated"));
    expect(() => evolve(fundedBot(10), { type: "BotVoided", data: { ...voided, noMicro: 9 } })).toThrow(refusal("invariant_violated"));
    expect(() => evolve(fundedBot(10), { type: "BotVoided", data: { ...voided, marketId: MARKET_2 } })).toThrow(refusal("invariant_violated"));
  });
});

describe("events that cannot be applied", () => {
  const trader = emptyUserAccount(TRADER);

  it("never take a balance below zero", () => {
    expect(() => evolve(trader, { type: "WithdrawalDebited", data: { withdrawalId: "w", amountMicro: 1 } })).toThrow(refusal("invariant_violated"));
    expect(() => evolve(trader, { type: "MarketFundingPaid", data: { marketId: MARKET_1, amountMicro: 1 } })).toThrow(refusal("invariant_violated"));
  });

  it("never take a holding below zero", () => {
    const bot = fundedBot(10);
    const oversell: LedgerEvent = { type: "BotSharesSold", data: { tradeId: "t", side: "YES", sharesMicro: 11, costMicro: 0, pairsCreatedMicro: 0, tradeSequence: 1 } };
    expect(() => evolve(bot, oversell)).toThrow(refusal("invariant_violated"));
    expect(() => evolve(bot, { type: "PairsRedeemed", data: { redemptionId: "r", marketId: MARKET_1, pairsMicro: 11 } })).toThrow(refusal("invariant_violated"));
  });

  it("are refused on a stream of the other kind", () => {
    expect(() => evolve(trader, { type: "BotFunded", data: { marketId: MARKET_1, creatorId: CREATOR, amountMicro: 1 } })).toThrow(refusal("invariant_violated"));
    expect(() => evolve(emptyBotAccount(MARKET_1), { type: "DepositCredited", data: { depositId: "d", amountMicro: 1 } })).toThrow(refusal("invariant_violated"));
  });

  it("are refused on the bot stream of another market", () => {
    const bot = emptyBotAccount(MARKET_1);
    expect(() => evolve(bot, { type: "BotFunded", data: { marketId: MARKET_2, creatorId: CREATOR, amountMicro: 1 } })).toThrow(refusal("invariant_violated"));
    expect(() => evolve(fundedBot(5), { type: "BotHoldingsReturned", data: { marketId: MARKET_2, creatorId: CREATOR, amountMicro: 0 } })).toThrow(refusal("invariant_violated"));
  });

  it("are refused when a settlement does not carry exactly what the account holds", () => {
    const holder = userHolding({ [MARKET_1]: { yesMicro: 3, noMicro: 0 } });
    const settled = { marketId: MARKET_1, outcome: "YES" as const, yesMicro: 4, noMicro: 0, payoutMicro: 4 };
    expect(() => evolve(holder, { type: "PositionSettled", data: settled })).toThrow(refusal("invariant_violated"));
    expect(() => evolve(fundedBot(3), { type: "BotSettled", data: { ...settled, yesMicro: 2, noMicro: 3, payoutMicro: 2 } })).toThrow(refusal("invariant_violated"));
  });
});
