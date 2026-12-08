import type { UseCaseDeps } from "./ports.js";
import { DEFAULT_BOT_PAGE_SIZE, MAX_BOT_PAGE_SIZE, botMarketOf, decodeMarketCursor, encodeMarketCursor, pageSize } from "./support.js";
import type { BotMarket, ListOpenMarketsInput, ListOpenMarketsUseCase, PageOf } from "./use-cases.js";

/**
 * The market maker's periodic check (ADR-041): the open markets of every tenant, ordered by tenant id and then market
 * id. A page is read with one row more than it needs, which tells whether another page follows; the cursor names the
 * last market of the page, and the next page continues after it in the same tenant and then in the tenants that follow.
 */
export class ListOpenMarkets implements ListOpenMarketsUseCase {
  constructor(private readonly deps: Pick<UseCaseDeps, "store">) {}

  async execute({ limit, cursor }: ListOpenMarketsInput): Promise<PageOf<BotMarket>> {
    const size = pageSize(limit, DEFAULT_BOT_PAGE_SIZE, MAX_BOT_PAGE_SIZE);
    const after = decodeMarketCursor(cursor);
    const tenantIds = (await this.deps.store.repositories.tenants.list()).sort();

    const found: BotMarket[] = [];
    for (const tenantId of tenantIds) {
      if (found.length > size) break;
      if (after !== null && tenantId < after.tenantId) continue;
      const tenant = await this.deps.store.forTenant(tenantId);
      if (tenant === null) continue;
      const afterId = after?.tenantId === tenantId ? after.marketId : null;
      const markets = await tenant.repositories.marketStates.listByStatus("open", { limit: size + 1 - found.length, afterId });
      found.push(...markets.map((market) => botMarketOf(tenantId, market)));
    }

    const items = found.slice(0, size);
    const last = items.at(-1);
    return { items, nextCursor: found.length > size && last !== undefined ? encodeMarketCursor(last) : null };
  }
}
