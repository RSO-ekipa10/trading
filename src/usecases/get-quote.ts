import { parseMarketId } from "../domain/ledger.js";
import { quoteBuy } from "../domain/order-book.js";
import { parseCreditAmount, parseSide } from "../domain/units.js";
import { guardDomain } from "./errors.js";
import type { UseCaseDeps } from "./ports.js";
import { quoteOf } from "./support.js";
import { readQuoteBook } from "./trading.js";
import type { GetQuoteUseCase, Quote, QuoteInput } from "./use-cases.js";

/**
 * What a buy of `amount` credits would cost now: the plan of the fills from the cheapest offer up, and no change to
 * anything. The next trade moves the book, so a quote is no promise; an order that must not pay more says so with
 * maxAveragePriceMicro. Traders and tenant admins may ask.
 */
export class GetQuote implements GetQuoteUseCase {
  constructor(private readonly deps: UseCaseDeps) {}

  async execute({ marketId: rawId, side: rawSide, amount: rawAmount, actor }: QuoteInput): Promise<Quote> {
    const marketId = guardDomain(() => parseMarketId(rawId));
    const side = guardDomain(() => parseSide(rawSide));
    const amount = guardDomain(() => parseCreditAmount(rawAmount));
    const { market, offers, now } = await readQuoteBook(this.deps, actor.tenantId, marketId);
    const plan = guardDomain(() => quoteBuy(offers, side, amount));
    return quoteOf(marketId, side, amount, plan, market.tradeSequence, now);
  }
}
