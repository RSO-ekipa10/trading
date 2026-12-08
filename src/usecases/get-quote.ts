import { parseMarketId } from "../domain/ledger.js";
import { assertTradable } from "../domain/market-state.js";
import { quoteBuy } from "../domain/order-book.js";
import type { BuyPlan } from "../domain/order-book.js";
import { parseCreditAmount, parseSide } from "../domain/units.js";
import type { Side } from "../domain/units.js";
import { NotFound, TenantNotReady, guardDomain } from "./errors.js";
import type { UseCaseDeps } from "./ports.js";
import type { GetQuoteUseCase, Quote, QuoteInput } from "./use-cases.js";

/** A plan of a buy as the quote a caller sees, stamped with the sequence and time it was made on. */
export function quoteOf(marketId: string, side: Side, amount: number, plan: BuyPlan, tradeSequence: number, quotedAt: Date): Quote {
  const { sharesMicro, costMicro, averagePriceMicro, worstPriceMicro, fills } = plan;
  return { marketId, side, amount, sharesMicro, costMicro, averagePriceMicro, worstPriceMicro, fills, tradeSequence, quotedAt };
}

/**
 * What a buy of `amount` credits would cost now: the plan of the fills from the cheapest offer up, and no change to
 * anything. The next trade moves the book, so a quote is no promise; an order that must not pay more says so with
 * maxAveragePriceMicro (DM-18). Traders and tenant admins may ask.
 */
export class GetQuote implements GetQuoteUseCase {
  constructor(private readonly deps: UseCaseDeps) {}

  async execute(input: QuoteInput): Promise<Quote> {
    const marketId = guardDomain(() => parseMarketId(input.marketId));
    const side = guardDomain(() => parseSide(input.side));
    const amount = guardDomain(() => parseCreditAmount(input.amount));
    const tenant = await this.deps.store.forTenant(input.actor.tenantId);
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
