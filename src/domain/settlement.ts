import { DomainError } from "./errors.js";
import { decision } from "./accounts.js";
import { holdingOf } from "./ledger.js";
import { addMicro, isMicroQuantity, mulDivFloor, subMicro } from "./units.js";
import type { StreamDecision } from "./accounts.js";
import type { AccountState, Holding, LedgerEvent } from "./ledger.js";
import type { Side } from "./units.js";

// Settlement of a resolved market, on MarketResolved. For YES or NO each winning microshare pays one microcredit, the
// bot account's included, and losing shares vanish. For INVALID every share is voided and the traders are refunded
// (decideRefundSettlement). Either way what is left goes to the market's creator (ADR-013). The whole market settles in
// one transaction, exactly once: the ledger's business keys (one per market and owner, one per market for the bot
// account) refuse a second run.

export interface SettlementSummary {
  /** Users who received a payout (or refund) above zero. */
  payoutCount: number;
  /** Microcredits paid to users for winning shares or as refunds (the bot account's payout is not in it). */
  payoutTotalMicro: number;
  /** The bot account's own winning shares, paid to it before the return. */
  botPayoutMicro: number;
  /** What went from the bot account to the creator. */
  returnedToCreatorMicro: number;
}

export interface SettlementDecision {
  summary: SettlementSummary;
  /** The bot account first, then the user accounts ordered by stream id (the lock order). */
  decisions: StreamDecision[];
}

export interface SettlementInput {
  marketId: string;
  outcome: Side;
  /** From MarketResolved (or the market's copy): who gets the bot account's holdings back. */
  creatorId: string;
  /** The market's bot account with its holding loaded; null if trading never saw the market funded. */
  bot: AccountState | null;
  /**
   * Each user account involved, once, with this market's position loaded: every holder of a non-empty position, plus
   * the creator's account (empty, version 0, if the creator has none yet) whenever the bot account holds anything.
   */
  accounts: readonly AccountState[];
}

const winningMicro = (outcome: Side, held: Holding): number => (outcome === "YES" ? held.yesMicro : held.noMicro);

const holdsShares = (held: Holding): boolean => held.yesMicro > 0 || held.noMicro > 0;

const byStreamId = (a: AccountState, b: AccountState): number => Number(a.streamId > b.streamId) - Number(a.streamId < b.streamId);

function refuse(message: string): never {
  throw new DomainError("invariant_violated", message);
}

function assertBotOf(bot: AccountState, marketId: string): void {
  if (bot.kind !== "bot" || bot.marketId !== marketId) refuse(`${bot.streamId} is not the bot account of ${marketId}`);
}

/** The user accounts in lock order, each listed once. */
function inLockOrder(accounts: readonly AccountState[]): AccountState[] {
  const sorted = [...accounts].sort(byStreamId);
  for (const [index, account] of sorted.entries()) {
    if (account.kind !== "user") refuse(`${account.streamId} is not a user account`);
    if (account.streamId === sorted[index - 1]?.streamId) refuse(`${account.streamId} is listed twice`);
  }
  return sorted;
}

/** One decision per user with something to record: what `eventsOf` says and, for the creator, the bot account's return. */
function userDecisions(
  users: readonly AccountState[],
  market: { marketId: string; creatorId: string; returnedMicro: number },
  eventsOf: (account: AccountState) => LedgerEvent[],
): StreamDecision[] {
  const { marketId, creatorId, returnedMicro } = market;
  if (returnedMicro > 0 && !users.some((account) => account.ownerId === creatorId)) {
    refuse(`The creator's account of ${marketId} must be passed to receive the bot account's holdings`);
  }
  return users.flatMap((account) => {
    const events = eventsOf(account);
    if (account.ownerId === creatorId && returnedMicro > 0) events.push({ type: "HoldingsReturned", data: { marketId, amountMicro: returnedMicro } });
    return events.length > 0 ? [decision(account, events)] : [];
  });
}

/** The bot account is paid for its winning shares, then everything it holds is returned to the creator. */
function settleBot(bot: AccountState, input: SettlementInput) {
  const { marketId, outcome, creatorId } = input;
  assertBotOf(bot, marketId);
  const held = holdingOf(bot, marketId);
  const payoutMicro = winningMicro(outcome, held);
  const returnedMicro = addMicro(bot.balanceMicro, payoutMicro);
  const events: LedgerEvent[] = [{ type: "BotSettled", data: { marketId, outcome, yesMicro: held.yesMicro, noMicro: held.noMicro, payoutMicro } }];
  if (returnedMicro > 0) events.push({ type: "BotHoldingsReturned", data: { marketId, creatorId, amountMicro: returnedMicro } });
  return { decision: decision(bot, events), payoutMicro, returnedMicro };
}

export function decideSettlement(input: SettlementInput): SettlementDecision {
  const { marketId, outcome, creatorId } = input;
  const bot = input.bot === null ? null : settleBot(input.bot, input);
  const returnedMicro = bot?.returnedMicro ?? 0;

  let payoutTotalMicro = 0;
  let payoutCount = 0;
  const users = userDecisions(inLockOrder(input.accounts), { marketId, creatorId, returnedMicro }, (account) => {
    const held = holdingOf(account, marketId);
    if (!holdsShares(held)) return [];
    const payoutMicro = winningMicro(outcome, held);
    payoutTotalMicro = addMicro(payoutTotalMicro, payoutMicro);
    if (payoutMicro > 0) payoutCount++;
    return [{ type: "PositionSettled", data: { marketId, outcome, yesMicro: held.yesMicro, noMicro: held.noMicro, payoutMicro } }];
  });
  return {
    decisions: bot ? [bot.decision, ...users] : users,
    summary: { payoutTotalMicro, payoutCount, botPayoutMicro: bot?.payoutMicro ?? 0, returnedToCreatorMicro: returnedMicro },
  };
}

// INVALID: the market is cancelled. It holds the bot account's credits and one microcredit for every pair of shares, and
// that has to be exactly what entered it: the creator's funding plus what the traders paid, less what they took out. Each
// trader gets back that net payment, never below zero, and the creator the rest.
//
// The net payment is what the buys cost less what the sales brought in, over the whole market: a trader who sold part is
// refunded what it has not got back, whatever it still holds, and one who sold everything at a loss is refunded the loss.
//
// A trader who sold at a profit keeps it: the credits may be withdrawn already. When such
// profits exceed the funding, the market holds less than the traders are owed. Every refund is then cut in proportion,
// rounded down, and the creator gets only what the rounding leaves over (ADR-060), fewer microcredits than traders.

/** What one user's account moved into and out of a market, summed from the ledger. */
export interface MarketPayment {
  streamId: string;
  /** Paid for shares: the cost of every buy. */
  paidMicro: number;
  /** Credits taken back out: the proceeds of sales and redeemed pairs. */
  returnedMicro: number;
}

export interface RefundInput {
  marketId: string;
  creatorId: string;
  /** The funding the market's copy holds; null if trading never saw the market funded. */
  fundingMicro: number | null;
  bot: AccountState | null;
  /**
   * Each user account involved, once, with this market's position loaded: every holder of a non-empty position, every
   * stream in `payments` (it may hold nothing any more), and the creator's account (empty if there is none yet).
   */
  accounts: readonly AccountState[];
  payments: readonly MarketPayment[];
}

export interface RefundSummary extends SettlementSummary {
  /** What the market held and paid out: the refunds plus the creator's part. */
  heldMicro: number;
  /** What the traders paid and have not taken out; above `heldMicro` the refunds are cut. */
  claimedMicro: number;
}

export interface RefundDecision {
  summary: RefundSummary;
  /** The bot account first, then the user accounts ordered by stream id (the lock order). */
  decisions: StreamDecision[];
}

/** The payments by stream, and what they add up to (negative when profits outweigh the payments). */
function netPayments(payments: readonly MarketPayment[], users: readonly AccountState[]) {
  const passed = new Set(users.map((account) => account.streamId));
  const byStream = new Map<string, MarketPayment>();
  let netMicro = 0;
  let claimedMicro = 0;
  for (const payment of payments) {
    const { streamId, paidMicro, returnedMicro } = payment;
    if (byStream.has(streamId)) refuse(`The payments of ${streamId} are listed twice`);
    if (!passed.has(streamId)) refuse(`The account of ${streamId} is missing, although it has payments`);
    if (!isMicroQuantity(paidMicro) || !isMicroQuantity(returnedMicro)) refuse(`The payments of ${streamId} are not quantities`);
    byStream.set(streamId, payment);
    const net = subMicro(paidMicro, returnedMicro);
    netMicro = addMicro(netMicro, net);
    claimedMicro = addMicro(claimedMicro, Math.max(0, net));
  }
  return { byStream, netMicro, claimedMicro };
}

/** The pairs of the market: every pair has a YES and a NO share somewhere, so unequal totals mean a holder is missing. */
function pairsOf(marketId: string, accounts: readonly AccountState[]): number {
  let yesMicro = 0;
  let noMicro = 0;
  for (const account of accounts) {
    const held = holdingOf(account, marketId);
    yesMicro = addMicro(yesMicro, held.yesMicro);
    noMicro = addMicro(noMicro, held.noMicro);
  }
  if (yesMicro !== noMicro) refuse(`The market ${marketId} has ${yesMicro} YES and ${noMicro} NO microshares`);
  return yesMicro;
}

export function decideRefundSettlement(input: RefundInput): RefundDecision {
  const { marketId, creatorId, bot } = input;
  if (bot !== null) assertBotOf(bot, marketId);
  const users = inLockOrder(input.accounts);
  const { byStream, netMicro, claimedMicro } = netPayments(input.payments, users);

  const releasedMicro = pairsOf(marketId, bot ? [bot, ...users] : users);
  const heldMicro = addMicro(bot?.balanceMicro ?? 0, releasedMicro);
  const enteredMicro = addMicro(input.fundingMicro ?? 0, netMicro);
  // Refunding from a market that does not add up would create or destroy credits.
  if (heldMicro !== enteredMicro) refuse(`The market ${marketId} holds ${heldMicro} microcredits, but ${enteredMicro} entered it`);
  if (bot === null && heldMicro !== 0) refuse(`The market ${marketId} holds credits but has no bot account`);

  const refunds = new Map<string, number>();
  let refundedMicro = 0;
  let payoutCount = 0;
  for (const account of users) {
    const payment = byStream.get(account.streamId);
    if (payment === undefined && !holdsShares(holdingOf(account, marketId))) continue;
    const claim = payment ? Math.max(0, subMicro(payment.paidMicro, payment.returnedMicro)) : 0;
    const refundMicro = claimedMicro > heldMicro ? mulDivFloor(claim, heldMicro, claimedMicro) : claim;
    refunds.set(account.streamId, refundMicro);
    refundedMicro = addMicro(refundedMicro, refundMicro);
    if (refundMicro > 0) payoutCount++;
  }
  const returnedMicro = subMicro(heldMicro, refundedMicro);

  const decisions = userDecisions(users, { marketId, creatorId, returnedMicro }, (account) => {
    const refundMicro = refunds.get(account.streamId);
    if (refundMicro === undefined) return [];
    const { yesMicro, noMicro } = holdingOf(account, marketId);
    const { paidMicro = 0, returnedMicro: takenMicro = 0 } = byStream.get(account.streamId) ?? {};
    return [{ type: "PositionRefunded", data: { marketId, yesMicro, noMicro, paidMicro, returnedMicro: takenMicro, refundMicro } }];
  });
  if (bot !== null) {
    const { yesMicro, noMicro } = holdingOf(bot, marketId);
    const events: LedgerEvent[] = [{ type: "BotVoided", data: { marketId, yesMicro, noMicro, releasedMicro, refundedMicro } }];
    if (returnedMicro > 0) events.push({ type: "BotHoldingsReturned", data: { marketId, creatorId, amountMicro: returnedMicro } });
    decisions.unshift(decision(bot, events));
  }
  return {
    decisions,
    summary: { payoutTotalMicro: refundedMicro, payoutCount, botPayoutMicro: 0, returnedToCreatorMicro: returnedMicro, heldMicro, claimedMicro },
  };
}
