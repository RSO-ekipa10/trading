import { DomainError } from "./errors.js";
import { decision } from "./accounts.js";
import { holdingOf } from "./ledger.js";
import { addMicro } from "./units.js";
import type { StreamDecision } from "./accounts.js";
import type { AccountState, LedgerEvent } from "./ledger.js";
import type { Side } from "./units.js";

// Settlement of a resolved market (FL-A, on MarketResolved). Each winning microshare pays one microcredit, the bot
// account's included; losing shares vanish; then everything the bot account holds goes to the market's creator
// (ADR-013). The whole market settles in one transaction, exactly once: the ledger's business keys (PositionSettled per
// market and owner, BotSettled per market) refuse a second run (DM-10).

export interface SettlementSummary {
  /** Users who received a payout above zero. */
  payoutCount: number;
  /** Microcredits paid to users for winning shares (the bot account's payout is not in it). */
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

interface Holding {
  yesMicro: number;
  noMicro: number;
}

const winningMicro = (outcome: Side, held: Holding): number => (outcome === "YES" ? held.yesMicro : held.noMicro);

const byStreamId = (a: AccountState, b: AccountState): number => Number(a.streamId > b.streamId) - Number(a.streamId < b.streamId);

/** The bot account is paid for its winning shares, then everything it holds is returned to the creator. */
function settleBot(bot: AccountState, input: SettlementInput) {
  const { marketId, outcome, creatorId } = input;
  if (bot.kind !== "bot" || bot.marketId !== marketId) {
    throw new DomainError("invariant_violated", `${bot.streamId} is not the bot account of ${marketId}`);
  }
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
  const returnedToCreatorMicro = bot?.returnedMicro ?? 0;
  const decisions: StreamDecision[] = bot ? [bot.decision] : [];

  let payoutTotalMicro = 0;
  let payoutCount = 0;
  let creatorPresent = false;
  const listed = new Set<string>();
  for (const account of [...input.accounts].sort(byStreamId)) {
    if (account.kind !== "user") throw new DomainError("invariant_violated", `${account.streamId} is not a user account`);
    if (listed.has(account.streamId)) throw new DomainError("invariant_violated", `${account.streamId} is listed twice`);
    listed.add(account.streamId);

    const events: LedgerEvent[] = [];
    const held = holdingOf(account, marketId);
    if (held.yesMicro > 0 || held.noMicro > 0) {
      const payoutMicro = winningMicro(outcome, held);
      events.push({ type: "PositionSettled", data: { marketId, outcome, yesMicro: held.yesMicro, noMicro: held.noMicro, payoutMicro } });
      payoutTotalMicro = addMicro(payoutTotalMicro, payoutMicro);
      if (payoutMicro > 0) payoutCount++;
    }
    if (account.ownerId === creatorId) {
      creatorPresent = true;
      if (returnedToCreatorMicro > 0) events.push({ type: "HoldingsReturned", data: { marketId, amountMicro: returnedToCreatorMicro } });
    }
    if (events.length > 0) decisions.push(decision(account, events));
  }

  if (returnedToCreatorMicro > 0 && !creatorPresent) {
    throw new DomainError("invariant_violated", `The creator's account of ${marketId} must be passed to receive the bot account's holdings`);
  }
  return {
    decisions,
    summary: { payoutTotalMicro, payoutCount, botPayoutMicro: bot?.payoutMicro ?? 0, returnedToCreatorMicro },
  };
}
