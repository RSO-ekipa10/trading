import { DomainError } from "./errors.js";
import { evolveAll } from "./ledger.js";
import type { AccountState, LedgerEvent } from "./ledger.js";
import { creditsToMicro, wholeCredits } from "./units.js";

// The decide side of the ledger for credit movements (DM-07). A decision looks at the streams it touches and says what
// to append (events, the version they extend) and what the stream looks like afterwards. Nothing is written here: the
// caller appends the events and saves the projection in one transaction.

/** Events for one stream: append them after `expectedVersion`, then save `next` as the projection. */
export interface StreamDecision {
  streamId: string;
  expectedVersion: number;
  events: LedgerEvent[];
  next: AccountState;
}

export function decision(state: AccountState, events: LedgerEvent[]): StreamDecision {
  const next = evolveAll(state, events);
  return { streamId: state.streamId, expectedVersion: state.version, events, next };
}

/** Credit movements belong to user accounts; a bot account only changes through funding and settlement. */
function assertUserAccount(account: AccountState): void {
  if (account.kind !== "user") throw new DomainError("invariant_violated", `${account.streamId} is not a user account`);
}

/** The account is checked before the event is built, so a bot account is refused whatever the input. */
function userDecision(account: AccountState, event: () => LedgerEvent): StreamDecision {
  assertUserAccount(account);
  return decision(account, [event()]);
}

/** The whole credits a withdrawal may take now; the fraction of a credit stays in the balance. */
export function withdrawableCredits(account: AccountState): number {
  return wholeCredits(account.balanceMicro);
}

/** Throws insufficient_credits, with the withdrawable amount as detail, when the account holds less than `needed`. */
function requireBalance(account: AccountState, neededMicro: number, message: string): void {
  if (account.balanceMicro >= neededMicro) return;
  throw new DomainError("insufficient_credits", message, "amount", { withdrawableCredits: withdrawableCredits(account) });
}

/** Test credits (seed data only). */
export function decideGrant(account: AccountState, input: { grantId: string; credits: number; reason: string }): StreamDecision {
  const { grantId, credits, reason } = input;
  return userDecision(account, () => ({ type: "CreditsGranted", data: { grantId, amountMicro: creditsToMicro(credits), reason } }));
}

/** A successful deposit (FL-B) credits exactly its amount. */
export function decideDeposit(account: AccountState, input: { depositId: string; credits: number }): StreamDecision {
  return userDecision(account, () => ({ type: "DepositCredited", data: { depositId: input.depositId, amountMicro: creditsToMicro(input.credits) } }));
}

/** A withdrawal (FL-C) debits whole credits; a balance below the amount is insufficient_credits. */
export function decideDebit(account: AccountState, input: { withdrawalId: string; credits: number }): StreamDecision {
  assertUserAccount(account);
  const amountMicro = creditsToMicro(input.credits);
  requireBalance(account, amountMicro, "The balance is lower than the amount");
  return decision(account, [{ type: "WithdrawalDebited", data: { withdrawalId: input.withdrawalId, amountMicro } }]);
}

/**
 * The refund of a failed withdrawal (FL-C) returns exactly what the debit took, whatever the consumed event says, so a
 * refund can never create credits. `debitedMicro` is read from the WithdrawalDebited event of the same withdrawal.
 */
export function decideRefund(account: AccountState, input: { withdrawalId: string; debitedMicro: number }): StreamDecision {
  return userDecision(account, () => ({ type: "WithdrawalRefunded", data: { withdrawalId: input.withdrawalId, amountMicro: input.debitedMicro } }));
}

export interface FundingDecision {
  creator: StreamDecision;
  bot: StreamDecision;
  amountMicro: number;
}

/**
 * Funding a market (FL-A, ADR-013) turns the creator's credits into pairs held by the market's bot account, one
 * microcredit per pair (amountMicro YES plus amountMicro NO microshares). A balance below the funding is
 * insufficient_credits and nothing changes.
 */
export function decideFunding(creator: AccountState, bot: AccountState, input: { marketId: string; creatorId: string; credits: number }): FundingDecision {
  const { marketId, creatorId } = input;
  assertUserAccount(creator);
  if (bot.kind !== "bot" || bot.marketId !== marketId) {
    throw new DomainError("invariant_violated", `${bot.streamId} is not the bot account of ${marketId}`);
  }
  if (bot.version > 0) throw new DomainError("invariant_violated", `The bot account of ${marketId} is funded already`);
  const amountMicro = creditsToMicro(input.credits);
  requireBalance(creator, amountMicro, "The creator's balance is lower than the funding");
  return {
    creator: decision(creator, [{ type: "MarketFundingPaid", data: { marketId, amountMicro } }]),
    bot: decision(bot, [{ type: "BotFunded", data: { marketId, creatorId, amountMicro } }]),
    amountMicro,
  };
}
