import { DomainError } from "../domain/errors.js";
import { holdingOf, parseMarketId } from "../domain/ledger.js";
import { decideSale, planSale } from "../domain/order-book.js";
import type { SaleDecision } from "../domain/order-book.js";
import { averagePriceMicro, otherSide, parseShares, parseSide } from "../domain/units.js";
import type { Side } from "../domain/units.js";
import { ProceedsBelowMinimum, ValidationFailed, fromDomainError, guardDomain } from "./errors.js";
import type { RuleDeps, TenantRepositories } from "./ports.js";
import { orderScope, parseIdempotencyKey, requireTrader, saleQuoteOf } from "./support.js";
import { claimTrade, executeTrade, lockTrade, recordTrade } from "./trading.js";
import type { PlacedSale, SaleResult, SellSharesInput, SellSharesUseCase } from "./use-cases.js";

/** What a validated sale asks for, and the key it is stored under. */
type Sale = {
  input: SellSharesInput;
  key: string;
  marketId: string;
  side: Side;
  sharesMicro: number;
  minProceedsMicro: number | null;
};

/** The limit on the proceeds: a positive whole number of microcredits. */
function parseMinimum(minimum: number | undefined): number | null {
  if (minimum === undefined) return null;
  if (Number.isSafeInteger(minimum) && minimum >= 1) return minimum;
  throw new ValidationFailed([{ field: "minProceedsMicro", message: "minProceedsMicro must be a positive safe integer" }]);
}

/**
 * A trader's sale while the market is open, one transaction, under the same checks in the same order as an order (the
 * key, suspension, the pause of ORDERS_ENABLED, the market): as many shares of the other side are bought from the
 * bot's offers as the trader sells, and the pairs are redeemed for 1 credit each. ORDER_AMOUNT_MAX bounds the credits
 * of an order and does not apply.
 */
export class SellShares implements SellSharesUseCase {
  constructor(private readonly deps: RuleDeps) {}

  async execute(input: SellSharesInput): Promise<PlacedSale> {
    const { actor } = input;
    requireTrader(actor.role);
    const sale: Sale = {
      input,
      key: parseIdempotencyKey(input.idempotencyKey),
      marketId: guardDomain(() => parseMarketId(input.marketId)),
      side: guardDomain(() => parseSide(input.side)),
      sharesMicro: guardDomain(() => parseShares(input.sharesMicro)),
      minProceedsMicro: parseMinimum(input.minProceedsMicro),
    };
    const messages = { executed: "Sale executed", replayed: "Sale replayed from its Idempotency-Key" };
    return executeTrade(this.deps, { actor, marketId: sale.marketId }, messages, (repositories, suspended) => this.sell(repositories, sale, suspended));
  }

  private async sell(repositories: TenantRepositories, request: Sale, suspended: boolean): Promise<PlacedSale> {
    const { input, key, marketId, side, sharesMicro, minProceedsMicro } = request;
    const { actor } = input;
    const { userId } = actor;

    // No order's fingerprint has these members, so a key of an order is refused here and the other way round.
    const stored = await claimTrade<SaleResult>(this.deps, repositories, { userId, key, request: { marketId, side, sharesMicro, minProceedsMicro }, suspended });
    if (stored !== null) return { result: stored, replayed: true };

    const locked = await lockTrade(this.deps, repositories, userId, marketId);
    const { market, book, bot, trader, now } = locked;
    const tradeId = this.deps.ids.newId();
    const tradeSequence = market.tradeSequence + 1;
    let sale: SaleDecision;
    try {
      sale = decideSale({ trader, bot, marketId, side, sharesMicro, minProceedsMicro, offers: book.offers, tradeId, tradeSequence });
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      if (error.code !== "proceeds_below_minimum") throw fromDomainError(error);
      // Nothing is sold; the answer carries a fresh quote so the client can decide again.
      const quote = saleQuoteOf(marketId, guardDomain(() => planSale(book.offers, side, sharesMicro)), market.tradeSequence, now);
      throw new ProceedsBelowMinimum({ ...error.details, quote: { ...quote, quotedAt: now.toISOString() } });
    }

    const { plan } = sale;
    await recordTrade(this.deps, repositories, locked, {
      actor,
      decisions: [sale.bot, sale.trader],
      remaining: plan.remaining,
      // The event describes the buy of the other side, which is what moved the book and the price.
      data: {
        tradeId,
        kind: "sale",
        side: otherSide(side),
        sharesMicro,
        costMicro: plan.costMicro,
        averagePriceMicro: averagePriceMicro(plan.costMicro, sharesMicro) ?? 0,
        lastPriceMicro: plan.worstPriceMicro,
        tradeSequence,
      },
    });

    const { yesMicro, noMicro } = holdingOf(sale.trader.next, marketId);
    const result: SaleResult = {
      tradeId,
      marketId,
      side,
      sharesMicro,
      proceedsMicro: plan.proceedsMicro,
      averagePriceMicro: plan.averagePriceMicro,
      costMicro: plan.costMicro,
      fills: plan.fills,
      tradeSequence,
      executedAt: now,
      balanceMicro: sale.trader.next.balanceMicro,
      position: { marketId, yesMicro, noMicro },
    };
    await repositories.idempotency.complete(orderScope(userId), key, result);
    return { result, replayed: false };
  }
}
