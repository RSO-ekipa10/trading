import { describe, expect, it } from "vitest";
import { decideDebit, decideDeposit, decideFunding, decideGrant, decideRefund, withdrawableCredits } from "../../src/domain/accounts.js";
import { DomainError } from "../../src/domain/errors.js";
import { emptyBotAccount, emptyUserAccount, holdingOf } from "../../src/domain/ledger.js";
import type { AccountState } from "../../src/domain/ledger.js";
import { CREATOR, MARKET_1, TRADER } from "../support/fakes.js";

const OTHER_MARKET = "018f3c1e-7a00-7000-8000-000000000999";

function userWith(userId: string, balanceMicro: number, version = 1): AccountState {
  return { ...emptyUserAccount(userId), balanceMicro, version };
}

function refusalOf(work: () => unknown): DomainError {
  try {
    work();
  } catch (error) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error("expected a DomainError");
}

describe("grants, deposits, debits and refunds", () => {
  it("move credits along one stream and extend its version", () => {
    const granted = decideGrant(emptyUserAccount(TRADER), { grantId: "g-1", credits: 3, reason: "seed" });
    expect(granted).toMatchObject({ streamId: `account:${TRADER}`, expectedVersion: 0 });
    expect(granted.next).toMatchObject({ balanceMicro: 3_000_000, version: 1 });

    const deposited = decideDeposit(granted.next, { depositId: "d-1", credits: 7 });
    expect(deposited.expectedVersion).toBe(1);
    expect(deposited.next).toMatchObject({ balanceMicro: 10_000_000, version: 2 });

    const debited = decideDebit(deposited.next, { withdrawalId: "w-1", credits: 4 });
    expect(debited.events).toEqual([{ type: "WithdrawalDebited", data: { withdrawalId: "w-1", amountMicro: 4_000_000 } }]);
    expect(debited.next.balanceMicro).toBe(6_000_000);

    const refunded = decideRefund(debited.next, { withdrawalId: "w-1", debitedMicro: 4_000_000 });
    expect(refunded.events).toEqual([{ type: "WithdrawalRefunded", data: { withdrawalId: "w-1", amountMicro: 4_000_000 } }]);
    expect(refunded.next.balanceMicro).toBe(10_000_000);
  });

  it("record a grant with its reason and a deposit with its id", () => {
    const account = emptyUserAccount(TRADER);
    expect(decideGrant(account, { grantId: "g-9", credits: 1, reason: "welcome" }).events).toEqual([
      { type: "CreditsGranted", data: { grantId: "g-9", amountMicro: 1_000_000, reason: "welcome" } },
    ]);
    expect(decideDeposit(account, { depositId: "d-9", credits: 2 }).events).toEqual([
      { type: "DepositCredited", data: { depositId: "d-9", amountMicro: 2_000_000 } },
    ]);
  });

  it("let a debit take the whole balance but not a credit more", () => {
    const account = userWith(TRADER, 3_000_000);
    expect(decideDebit(account, { withdrawalId: "w", credits: 3 }).next.balanceMicro).toBe(0);
    expect(refusalOf(() => decideDebit(account, { withdrawalId: "w", credits: 4 })).code).toBe("insufficient_credits");
  });

  it("report the withdrawable whole credits when a debit is refused", () => {
    const account = userWith(TRADER, 2_500_000, 3);
    expect(withdrawableCredits(account)).toBe(2);
    const refusal = refusalOf(() => decideDebit(account, { withdrawalId: "w-2", credits: 3 }));
    expect(refusal).toMatchObject({ code: "insufficient_credits", field: "amount", details: { withdrawableCredits: 2 } });
  });

  it("refund the debited amount whatever the balance is", () => {
    const next = decideRefund(userWith(TRADER, 5), { withdrawalId: "w-3", debitedMicro: 7 }).next;
    expect(next.balanceMicro).toBe(12);
  });

  it("never apply to a bot account", () => {
    const bot = emptyBotAccount(MARKET_1);
    const attempts = [
      () => decideGrant(bot, { grantId: "g", credits: 1, reason: "seed" }),
      () => decideDeposit(bot, { depositId: "d", credits: 1 }),
      () => decideDebit(bot, { withdrawalId: "w", credits: 1 }),
      () => decideRefund(bot, { withdrawalId: "w", debitedMicro: 1 }),
    ];
    for (const attempt of attempts) expect(refusalOf(attempt).code).toBe("invariant_violated");
  });

  it("refuse a bot account before they look at the amount", () => {
    const bot = emptyBotAccount(MARKET_1);
    expect(refusalOf(() => decideGrant(bot, { grantId: "g", credits: -1, reason: "seed" })).code).toBe("invariant_violated");
    expect(refusalOf(() => decideDeposit(bot, { depositId: "d", credits: -1 })).code).toBe("invariant_violated");
  });
});

describe("funding a market", () => {
  const input = { marketId: MARKET_1, creatorId: CREATOR, credits: 1000 };

  it("turns the creator's credits into pairs in the bot account", () => {
    const result = decideFunding(userWith(CREATOR, 5_000_000_000), emptyBotAccount(MARKET_1), input);
    expect(result.amountMicro).toBe(1_000_000_000);
    expect(result.creator).toMatchObject({ expectedVersion: 1, next: { balanceMicro: 4_000_000_000 } });
    expect(result.bot).toMatchObject({ streamId: `bot:${MARKET_1}`, expectedVersion: 0, next: { ownerId: CREATOR, balanceMicro: 0, version: 1 } });
    expect(holdingOf(result.bot.next, MARKET_1)).toEqual({ yesMicro: 1_000_000_000, noMicro: 1_000_000_000 });
  });

  it("is refused for a balance below the funding, with the withdrawable credits as detail", () => {
    const refusal = refusalOf(() => decideFunding(userWith(CREATOR, 999_999_999), emptyBotAccount(MARKET_1), input));
    expect(refusal).toMatchObject({ code: "insufficient_credits", details: { withdrawableCredits: 999 } });
  });

  it("is refused for a bot account that is funded already", () => {
    const funded = { ...emptyBotAccount(MARKET_1, CREATOR), version: 1 };
    expect(refusalOf(() => decideFunding(userWith(CREATOR, 5_000_000_000), funded, input)).code).toBe("invariant_violated");
  });

  it("is refused for the bot account of another market or for an account that is not a bot's", () => {
    const rich = userWith(CREATOR, 5_000_000_000);
    expect(refusalOf(() => decideFunding(rich, emptyBotAccount(OTHER_MARKET), input)).code).toBe("invariant_violated");
    expect(refusalOf(() => decideFunding(rich, emptyUserAccount(TRADER), input)).code).toBe("invariant_violated");
  });

  it("is refused when the creator's account is a bot account", () => {
    expect(refusalOf(() => decideFunding(emptyBotAccount(OTHER_MARKET), emptyBotAccount(MARKET_1), input)).code).toBe("invariant_violated");
  });
});
