import type { UseCaseDeps } from "./ports.js";
import { DEFAULT_BOT_PAGE_SIZE, MAX_BOT_PAGE_SIZE, botMarketOf, decodeMarketCursor, encodeMarketCursor, pageSize } from "./support.js";
import type { BotMarket, ListOpenMarketsInput, ListOpenMarketsUseCase, PageOf } from "./use-cases.js";

/**
 * The market maker's periodic check (ADR-041): the open markets of every tenant, ordered by tenant id and then market
 * id. A page is read with one row more than it needs, which tells whether another page follows; the cursor names the
 * last market of the page, and the next page continues after it in the same tenant and then in the tenants that follow.
 *
 * A tenant that cannot be read is logged and left out, so it does not keep the bot from the others. When none can be
 * read, the fault is not one tenant's and the call fails: an empty list would say that no market is open.
 */
export class ListOpenMarkets implements ListOpenMarketsUseCase {
  constructor(private readonly deps: Pick<UseCaseDeps, "store" | "logger">) {}

  async execute({ limit, cursor }: ListOpenMarketsInput): Promise<PageOf<BotMarket>> {
    const size = pageSize(limit, DEFAULT_BOT_PAGE_SIZE, MAX_BOT_PAGE_SIZE);
    const after = decodeMarketCursor(cursor);
    const tenantIds = (await this.deps.store.repositories.tenants.list()).sort();

    const found: BotMarket[] = [];
    let readAny = false;
    let failure: { error: unknown } | null = null;
    for (const tenantId of tenantIds) {
      if (found.length > size) break;
      if (after !== null && tenantId < after.tenantId) continue;
      const afterId = after?.tenantId === tenantId ? after.marketId : null;
      try {
        found.push(...(await this.openMarketsOf(tenantId, { limit: size + 1 - found.length, afterId })));
        readAny = true;
      } catch (error) {
        failure ??= { error };
        this.deps.logger.error({ tenantId, err: error }, "The open markets of a tenant could not be read; the list goes on without them");
      }
    }
    if (failure !== null && !readAny) throw failure.error;

    const items = found.slice(0, size);
    const last = items.at(-1);
    return { items, nextCursor: found.length > size && last !== undefined ? encodeMarketCursor(last) : null };
  }

  private async openMarketsOf(tenantId: string, window: { limit: number; afterId: string | null }): Promise<BotMarket[]> {
    const tenant = await this.deps.store.forTenant(tenantId);
    if (tenant === null) return [];
    const markets = await tenant.repositories.marketStates.listByStatus("open", window);
    return markets.map((market) => botMarketOf(tenantId, market));
  }
}
