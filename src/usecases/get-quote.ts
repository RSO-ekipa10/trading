import { parseMarketId } from "../domain/ledger.js";
import { assertTradable } from "../domain/market-state.js";
import { quoteBuy } from "../domain/order-book.js";
import { parseCreditAmount, parseSide } from "../domain/units.js";
import { NotFound, TenantNotReady, guardDomain } from "./errors.js";
import type { UseCaseDeps } from "./ports.js";
import { quoteOf } from "./support.js";
import type { GetQuoteUseCase, Quote, QuoteInput } from "./use-cases.js";

/**
 * What a buy of `amount` credits would cost now: the plan of the fills from the cheapest offer up, and no change to
 * anything. The next trade moves the book, so a quote is no promise; an order that must not pay more says so with
 * maxAveragePriceMicro (DM-18). Traders and tenant admins may ask.
 */
export class GetQuote implements GetQuoteUseCase {
  constructor(private readonly deps: UseCaseDeps) {}

  async execute({ marketId: rawId, side: rawSide, amount: rawAmount, actor }: QuoteInput): Promise<Quote> {
    const marketId = guardDomain(() => parseMarketId(rawId));
    const side = guardDomain(() => parseSide(rawSide));
    const amount = guardDomain(() => parseCreditAmount(rawAmount));
    const tenant = await this.deps.store.forTenant(actor.tenantId);
    if (tenant === null) throw new TenantNotReady();

    const { marketStates, botOrders } = tenant.repositories;
    const market = await marketStates.find(marketId);
    if (market === null) throw new NotFound();
    const now = this.deps.clock.now();
    guardDomain(() => assertTradable(market, now));

    // Sequence first, book second: a trade in between leaves the quote older than its number, never newer.
    const { offers } = await botOrders.get(marketId);
    const plan = guardDomain(() => quoteBuy(offers, side, amount));
    return quoteOf(marketId, side, amount, plan, market.tradeSequence, now);
  }
}
