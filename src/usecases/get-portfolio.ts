import { withdrawableCredits } from "../domain/accounts.js";
import type { AccountState } from "../domain/ledger.js";
import { nonEmptyPositions, userStreamId } from "../domain/ledger.js";
import type { MarketState } from "../domain/market-state.js";
import { MICROS_PER_UNIT, averagePriceMicro, mulDivFloor } from "../domain/units.js";
import { TenantNotReady, guardDomain } from "./errors.js";
import type { RecordedLedgerEvent, TenantRepositories, UseCaseDeps } from "./ports.js";
import { DEFAULT_PORTFOLIO_LIMIT, MAX_PORTFOLIO_LIMIT, pageSize } from "./support.js";
import type { FundedMarket, GetPortfolioUseCase, PayoutEntry, Portfolio, PortfolioInput, PortfolioPosition, TradeEntry } from "./use-cases.js";

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function toTrade(event: RecordedLedgerEvent): TradeEntry[] {
  if (event.type !== "SharesBought" && event.type !== "SharesSold") return [];
  const { tradeId, marketId, side, sharesMicro, costMicro, tradeSequence } = event.data;
  const trade = { tradeId, marketId, side, sharesMicro, costMicro, tradeSequence, executedAt: event.recordedAt };
  if (event.type === "SharesBought") return [{ ...trade, kind: "buy", proceedsMicro: null, averagePriceMicro: averagePriceMicro(costMicro, sharesMicro) ?? 0 }];
  const { proceedsMicro } = event.data;
  return [{ ...trade, kind: "sale", proceedsMicro, averagePriceMicro: mulDivFloor(proceedsMicro, MICROS_PER_UNIT, sharesMicro) }];
}

const PAYOUT_TYPES = ["PositionSettled", "PositionRefunded", "HoldingsReturned"] as const;

type PayoutEvent = Extract<RecordedLedgerEvent, { type: (typeof PAYOUT_TYPES)[number] }>;

const isPayout = (event: RecordedLedgerEvent): event is PayoutEvent => PAYOUT_TYPES.some((type) => type === event.type);

function toPayout(event: PayoutEvent): PayoutEntry {
  const paidAt = event.recordedAt;
  if (event.type === "PositionSettled") {
    return { marketId: event.data.marketId, kind: "winnings", amountMicro: event.data.payoutMicro, outcome: event.data.outcome, paidAt };
  }
  if (event.type === "PositionRefunded") {
    return { marketId: event.data.marketId, kind: "refund", amountMicro: event.data.refundMicro, outcome: "INVALID", paidAt };
  }
  return { marketId: event.data.marketId, kind: "returned", amountMicro: event.data.amountMicro, outcome: null, paidAt };
}

/** The market copies of `marketIds` by id. */
async function copiesOf(marketStates: TenantRepositories["marketStates"], marketIds: readonly string[]): Promise<Map<string, MarketState>> {
  const copies = await marketStates.findMany(marketIds);
  return new Map(copies.map((copy) => [copy.marketId, copy]));
}

function positionsOf(account: AccountState | null, copies: Map<string, MarketState>): PortfolioPosition[] {
  const held = Object.entries(account ? nonEmptyPositions(account) : {}).sort(([a], [b]) => byText(a, b));
  return held.map(([marketId, { yesMicro, noMicro }]) => {
    const copy = copies.get(marketId);
    return { marketId, yesMicro, noMicro, question: copy?.question ?? null, status: copy?.status ?? null, closeTime: copy?.closeTime ?? null };
  });
}

/**
 * The portfolio of the caller. Reads only, so it takes no lock: the account, the trades and the payouts
 * may come from slightly different moments.
 */
export class GetPortfolio implements GetPortfolioUseCase {
  constructor(private readonly deps: UseCaseDeps) {}

  async execute({ actor, limit: askedLimit }: PortfolioInput): Promise<Portfolio> {
    const limit = pageSize(askedLimit, DEFAULT_PORTFOLIO_LIMIT, MAX_PORTFOLIO_LIMIT);
    const streamId = guardDomain(() => userStreamId(actor.userId));
    const tenant = await this.deps.store.forTenant(actor.tenantId);
    if (tenant === null) throw new TenantNotReady();
    const { accounts, marketStates, ledger } = tenant.repositories;

    const account = await accounts.load(streamId);
    const heldIds = Object.keys(account ? nonEmptyPositions(account) : {});
    const positions = positionsOf(account, await copiesOf(marketStates, heldIds));

    const newest = { order: "desc", limit } as const;
    const traded = await ledger.readStream(streamId, { types: ["SharesBought", "SharesSold"], ...newest });
    const paid = await ledger.readStream(streamId, { types: PAYOUT_TYPES, ...newest });

    return {
      balanceMicro: account?.balanceMicro ?? 0,
      withdrawableCredits: account ? withdrawableCredits(account) : 0,
      positions,
      recentTrades: traded.flatMap(toTrade),
      payouts: paid.filter(isPayout).map(toPayout),
      fundedMarkets: actor.role === "tenant-admin" ? await this.fundedBy(actor.userId, accounts, marketStates) : null,
    };
  }

  private async fundedBy(userId: string, accounts: TenantRepositories["accounts"], marketStates: TenantRepositories["marketStates"]): Promise<FundedMarket[]> {
    const funded = (await accounts.botAccountsOwnedBy(userId)).flatMap((bot) => (bot.marketId === null ? [] : [bot.marketId]));
    const copies = await copiesOf(marketStates, funded);
    // Market ids are UUIDv7, so the largest is the newest.
    return funded
      .sort((a, b) => byText(b, a))
      .map((marketId) => {
        const copy = copies.get(marketId);
        return {
          marketId,
          question: copy?.question ?? null,
          status: copy?.status ?? null,
          fundingMicro: copy?.fundingMicro ?? null,
          returnedMicro: copy?.returnedMicro ?? null,
          settledAt: copy?.settledAt ?? null,
        };
      });
  }
}
