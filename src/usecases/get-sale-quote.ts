import { parseMarketId } from "../domain/ledger.js";
import { planSale } from "../domain/order-book.js";
import { parseShares, parseSide } from "../domain/units.js";
import { guardDomain } from "./errors.js";
import type { UseCaseDeps } from "./ports.js";
import { saleQuoteOf } from "./support.js";
import { readQuoteBook } from "./trading.js";
import type { GetSaleQuoteUseCase, SaleQuote, SaleQuoteInput } from "./use-cases.js";

/**
 * What a sale of `sharesMicro` of `side` would return now, with no change to anything. It is about the book only: the
 * caller's position is checked by the sale. Traders and tenant admins may ask.
 */
export class GetSaleQuote implements GetSaleQuoteUseCase {
  constructor(private readonly deps: UseCaseDeps) {}

  async execute({ marketId: rawId, side: rawSide, sharesMicro: rawShares, actor }: SaleQuoteInput): Promise<SaleQuote> {
    const marketId = guardDomain(() => parseMarketId(rawId));
    const side = guardDomain(() => parseSide(rawSide));
    const sharesMicro = guardDomain(() => parseShares(rawShares));
    const { market, offers, now } = await readQuoteBook(this.deps, actor.tenantId, marketId);
    const plan = guardDomain(() => planSale(offers, side, sharesMicro));
    return saleQuoteOf(marketId, plan, market.tradeSequence, now);
  }
}
