import { botStreamId, holdingOf, parseMarketId } from "../domain/ledger.js";
import type { AccountState } from "../domain/ledger.js";
import type { MarketState } from "../domain/market-state.js";
import { NotFound, guardDomain } from "./errors.js";
import type { BotOrderBook, RuleDeps } from "./ports.js";
import { botMarketOf, storeOfMarket } from "./support.js";
import type { BotBook, BotBookInput, GetBotBookUseCase } from "./use-cases.js";

/** What the market maker sees of a market: its copy, the bot account's holdings, the offers, both sequences and the offer limit (ADR-041). */
export function botBookOf(tenantId: string, market: MarketState, bot: AccountState | null, resting: BotOrderBook, maxOffersPerSide: number): BotBook {
  const { yesMicro, noMicro } = bot ? holdingOf(bot, market.marketId) : { yesMicro: 0, noMicro: 0 };
  const hasOffers = resting.offers.length > 0;
  return {
    market: botMarketOf(tenantId, market),
    holdings: { balanceMicro: bot?.balanceMicro ?? 0, yesMicro, noMicro },
    offers: resting.offers,
    tradeSequence: market.tradeSequence,
    // An empty list leaves no book, so no sequence either.
    offersPricedOnSequence: hasOffers ? resting.pricedOnSequence : null,
    maxOffersPerSide,
  };
}

/**
 * The bot's book in one market. Its `tradeSequence` is what the next replacement has to be based on, and its
 * `maxOffersPerSide` is the limit that replacement is checked against, read from the rules on every call.
 */
export class GetBotBook implements GetBotBookUseCase {
  constructor(private readonly deps: Pick<RuleDeps, "store" | "rules">) {}

  async execute({ marketId: rawId }: BotBookInput): Promise<BotBook> {
    const marketId = guardDomain(() => parseMarketId(rawId));
    const { tenantId, tenant } = await storeOfMarket(this.deps.store, marketId);
    const { marketStates, accounts, botOrders } = tenant.repositories;

    // The sequence comes first and the book second: a trade in between makes the replacement that follows stale (409,
    // read again), and a book never ends up with a sequence older than itself.
    const market = await marketStates.find(marketId);
    if (market === null) throw new NotFound();
    const botAccount = await accounts.load(botStreamId(marketId), { marketIds: [marketId] });
    return botBookOf(tenantId, market, botAccount, await botOrders.get(marketId), this.deps.rules.current().maxOffersPerSide);
  }
}
