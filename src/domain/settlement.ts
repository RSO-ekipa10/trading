import { decision } from "./accounts.js";
import type { StreamDecision } from "./accounts.js";
import { DomainError } from "./errors.js";
import { holdingOf } from "./ledger.js";
import type { AccountState, LedgerEvent } from "./ledger.js";
import { addMicro } from "./units.js";
import type { Side } from "./units.js";

// Settlement of a resolved market (FL-A, on MarketResolved): every winning microshare pays one microcredit (the bot
// account's included), losing shares vanish, and then everything the bot account holds goes to the market's creator
// (ADR-013). One transaction for the whole market, exactly once: the ledger's business keys (PositionSettled per market
// and owner, BotSettled per market) refuse a second settlement (DM-10).

export interface SettlementInput {
  marketId: string;
  outcome: Side;
  /** From MarketResolved (or the market's copy): who gets the bot account's holdings back. */
  creatorId: string;
  /** The market's bot account with its holding loaded; null when the market was never funded in trading. */
  bot: AccountState | null;
  /**
   * Every user account involved, each once, with this market's position loaded: all holders of a non-empty position,
   * and the creator's account (empty, version 0, when the creator has none yet) whenever the bot account holds anything.
   */
  accounts: readonly AccountState[];
}

export interface SettlementSummary {
  /** Microcredits paid to users for winning shares (the bot account's payout is not in it). */
  payoutTotalMicro: number;
  /** Users who received a payout above zero. */
  payoutCount: number;
  /** The bot account's own winning shares, paid to it before the return. */
  botPayoutMicro: number;
  /** What went from the bot account to the creator. */
  returnedToCreatorMicro: number;
}

export interface SettlementDecision {
  /** The bot account first, then the user accounts by stream id (the lock order of the use case). */
  decisions: StreamDecision[];
  summary: SettlementSummary;
}

function winning(outcome: Side, yesMicro: number, noMicro: number): number {
  return outcome === "YES" ? yesMicro : noMicro;
}

export function decideSettlement(input: SettlementInput): SettlementDecision {
  const { marketId, outcome, creatorId } = input;
  const decisions: StreamDecision[] = [];
  let botPayoutMicro = 0;
  let returnedToCreatorMicro = 0;

  if (input.bot !== null) {
    const bot = input.bot;
    if (bot.kind !== "bot" || bot.marketId !== marketId) throw new DomainError("invariant_violated", `${bot.streamId} is not the bot account of ${marketId}`);
    const holding = holdingOf(bot, marketId);
    botPayoutMicro = winning(outcome, holding.yesMicro, holding.noMicro);
    returnedToCreatorMicro = addMicro(bot.balanceMicro, botPayoutMicro);
    const events: LedgerEvent[] = [{ type: "BotSettled", data: { marketId, outcome, yesMicro: holding.yesMicro, noMicro: holding.noMicro, payoutMicro: botPayoutMicro } }];
    if (returnedToCreatorMicro > 0) events.push({ type: "BotHoldingsReturned", data: { marketId, creatorId, amountMicro: returnedToCreatorMicro } });
    decisions.push(decision(bot, events));
  }

  let payoutTotalMicro = 0;
  let payoutCount = 0;
  let creatorSeen = false;
  const seen = new Set<string>();
  const users = [...input.accounts].sort((a, b) => (a.streamId < b.streamId ? -1 : a.streamId > b.streamId ? 1 : 0));
  for (const account of users) {
    if (account.kind !== "user") throw new DomainError("invariant_violated", `${account.streamId} is not a user account`);
    if (seen.has(account.streamId)) throw new DomainError("invariant_violated", `${account.streamId} is listed twice`);
    seen.add(account.streamId);
    const events: LedgerEvent[] = [];
    const holding = holdingOf(account, marketId);
    if (holding.yesMicro > 0 || holding.noMicro > 0) {
      const payoutMicro = winning(outcome, holding.yesMicro, holding.noMicro);
      events.push({ type: "PositionSettled", data: { marketId, outcome, yesMicro: holding.yesMicro, noMicro: holding.noMicro, payoutMicro } });
      payoutTotalMicro = addMicro(payoutTotalMicro, payoutMicro);
      if (payoutMicro > 0) payoutCount += 1;
    }
    if (account.ownerId === creatorId) {
      creatorSeen = true;
      if (returnedToCreatorMicro > 0) events.push({ type: "HoldingsReturned", data: { marketId, amountMicro: returnedToCreatorMicro } });
    }
    if (events.length > 0) decisions.push(decision(account, events));
  }
  if (returnedToCreatorMicro > 0 && !creatorSeen) {
    throw new DomainError("invariant_violated", `The creator's account of ${marketId} must be passed to receive the bot account's holdings`);
  }
  return { decisions, summary: { payoutTotalMicro, payoutCount, botPayoutMicro, returnedToCreatorMicro } };
}
