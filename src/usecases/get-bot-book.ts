import { botStreamId, holdingOf, parseMarketId } from "../domain/ledger.js";
import type { AccountState } from "../domain/ledger.js";
import type { MarketState } from "../domain/market-state.js";
import { NotFound, guardDomain } from "./errors.js";
import type { BotOrderBook, RuleDeps, Store, TenantStore } from "./ports.js";
import type { BotBook, BotBookInput, BotMarket, GetBotBookUseCase } from "./use-cases.js";

export function botMarketOf(tenantId: string, market: MarketState): BotMarket {
  const { marketId, status, version, closeTime, startingPriceMicro, fundingMicro, tradeSequence } = market;
  return { marketId, tenantId, status, version, closeTime, startingPriceMicro, fundingMicro, tradeSequence };
}

/** What the market maker sees of a market: its copy, the bot account's holdings, the offers and both sequences (ADR-041). */
export function botBookOf(tenantId: string, market: MarketState, bot: AccountState | null, resting: BotOrderBook): BotBook {
  const { yesMicro, noMicro } = bot ? holdingOf(bot, market.marketId) : { yesMicro: 0, noMicro: 0 };
  const hasOffers = resting.offers.length > 0;
  return {
    market: botMarketOf(tenantId, market),
    holdings: { balanceMicro: bot?.balanceMicro ?? 0, yesMicro, noMicro },
    offers: resting.offers,
    tradeSequence: market.tradeSequence,
    // An empty list leaves no book, so no sequence either.
    offersPricedOnSequence: hasOffers ? resting.pricedOnSequence : null,
  };
}

/** The internal API names only the market: the directory says whose it is, and the store of that tenant follows. */
export async function storeOfMarket(store: Store, marketId: string): Promise<{ tenantId: string; tenant: TenantStore }> {
  const tenantId = await store.repositories.marketDirectory.tenantOf(marketId);
  const tenant = tenantId === null ? null : await store.forTenant(tenantId);
  if (tenantId === null || tenant === null) throw new NotFound();
  return { tenantId, tenant };
}

/** The bot's book in one market. Its `tradeSequence` is what the next replacement has to be based on. */
export class GetBotBook implements GetBotBookUseCase {
  constructor(private readonly deps: Pick<RuleDeps, "store">) {}

  async execute({ marketId: rawId }: BotBookInput): Promise<BotBook> {
    const marketId = guardDomain(() => parseMarketId(rawId));
    const { tenantId, tenant } = await storeOfMarket(this.deps.store, marketId);
    const { marketStates, accounts, botOrders } = tenant.repositories;

    // The sequence comes first and the book second: a trade in between makes the replacement that follows stale (409,
    // read again), and a book never ends up with a sequence older than itself.
    const market = await marketStates.find(marketId);
    if (market === null) throw new NotFound();
    const bot = await accounts.load(botStreamId(marketId), { marketIds: [marketId] });
    return botBookOf(tenantId, market, bot, await botOrders.get(marketId));
  }
}
