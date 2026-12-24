import { DomainError } from "../domain/errors.js";
import { holdingOf, parseMarketId } from "../domain/ledger.js";
import { decideBuy, quoteBuy } from "../domain/order-book.js";
import type { BuyDecision } from "../domain/order-book.js";
import { parseCreditAmount, parseSide } from "../domain/units.js";
import type { Side } from "../domain/units.js";
import { PriceLimitExceeded, ValidationFailed, fromDomainError, guardDomain } from "./errors.js";
import type { RuleDeps, TenantRepositories } from "./ports.js";
import { MAX_LIMIT_PRICE_MICRO, orderScope, parseIdempotencyKey, quoteOf, requireTrader } from "./support.js";
import { claimTrade, executeTrade, lockTrade, recordTrade } from "./trading.js";
import type { OrderResult, PlaceOrderInput, PlaceOrderUseCase, PlacedOrder } from "./use-cases.js";

/** What a validated order asks for, and the key it is stored under. */
type Order = {
  input: PlaceOrderInput;
  key: string;
  marketId: string;
  side: Side;
  amount: number;
  maxAveragePriceMicro: number | null;
};

/** The price limit, as the contract bounds it: a whole number of microcredits per share from 1 to 999 999. */
function parseLimit(limit: number | undefined): number | null {
  if (limit === undefined) return null;
  if (Number.isInteger(limit) && limit >= 1 && limit <= MAX_LIMIT_PRICE_MICRO) return limit;
  throw new ValidationFailed([{ field: "maxAveragePriceMicro", message: `maxAveragePriceMicro must be an integer from 1 to ${MAX_LIMIT_PRICE_MICRO}` }]);
}

/**
 * A trader's buy, one transaction: the idempotency key, the market copy (open, before its close time), the
 * balance, fills from the cheapest offer up with the pairs the bot lacks made first, the appends on both streams, the
 * projections, the offers that remain, the trade sequence plus one and TradeExecuted in the outbox. A lost
 * race (LedgerConflict) decides the whole order again. A refusal rolls everything back, the claimed key too, so a
 * refused order can be sent again.
 *
 * The checks come in this order: role, the shape of the request, the tenant, the key (a completed one answers with its
 * stored result even after ORDER_AMOUNT_MAX was lowered, orders were paused or the tenant was suspended), the
 * tenant's suspension and the runtime rules (for a newly claimed key only), the market.
 */
export class PlaceOrder implements PlaceOrderUseCase {
  constructor(private readonly deps: RuleDeps) {}

  async execute(input: PlaceOrderInput): Promise<PlacedOrder> {
    const { actor } = input;
    requireTrader(actor.role);
    const order: Order = {
      input,
      key: parseIdempotencyKey(input.idempotencyKey),
      marketId: guardDomain(() => parseMarketId(input.marketId)),
      side: guardDomain(() => parseSide(input.side)),
      amount: guardDomain(() => parseCreditAmount(input.amount)),
      maxAveragePriceMicro: parseLimit(input.maxAveragePriceMicro),
    };
    const messages = { executed: "Order executed", replayed: "Order replayed from its Idempotency-Key" };
    return executeTrade(this.deps, { actor, marketId: order.marketId }, messages, (repositories, suspended) => this.place(repositories, order, suspended));
  }

  private async place(repositories: TenantRepositories, order: Order, suspended: boolean): Promise<PlacedOrder> {
    const { input, key, marketId, side, amount, maxAveragePriceMicro } = order;
    const { actor } = input;
    const { userId } = actor;

    const request = { marketId, side, amount, maxAveragePriceMicro };
    const stored = await claimTrade<OrderResult>(this.deps, repositories, { userId, key, request, suspended });
    if (stored !== null) return { result: stored, replayed: true };
    const { orderAmountMax } = this.deps.rules.current();
    if (amount > orderAmountMax) {
      throw new ValidationFailed([{ field: "amount", message: `amount must not be more than ${orderAmountMax} credits` }]);
    }

    const locked = await lockTrade(this.deps, repositories, userId, marketId);
    const { market, book, bot, trader, now } = locked;
    const tradeId = this.deps.ids.newId();
    const tradeSequence = market.tradeSequence + 1;
    let buy: BuyDecision;
    try {
      buy = decideBuy({ trader, bot, marketId, side, credits: amount, maxAveragePriceMicro, offers: book.offers, tradeId, tradeSequence });
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      if (error.code !== "price_limit_exceeded") throw fromDomainError(error);
      // Nothing is bought; the answer carries a fresh quote so the client can decide again.
      const plan = guardDomain(() => quoteBuy(book.offers, side, amount));
      const quote = quoteOf(marketId, side, amount, plan, market.tradeSequence, now);
      throw new PriceLimitExceeded({ ...error.details, quote: { ...quote, quotedAt: now.toISOString() } });
    }

    const { plan } = buy;
    await recordTrade(this.deps, repositories, locked, {
      actor,
      decisions: [buy.bot, buy.trader],
      remaining: plan.remaining,
      data: {
        tradeId,
        kind: "buy",
        side,
        sharesMicro: plan.sharesMicro,
        costMicro: plan.costMicro,
        averagePriceMicro: plan.averagePriceMicro,
        lastPriceMicro: plan.worstPriceMicro,
        tradeSequence,
      },
    });

    const { yesMicro, noMicro } = holdingOf(buy.trader.next, marketId);
    const result: OrderResult = {
      tradeId,
      marketId,
      side,
      amount,
      sharesMicro: plan.sharesMicro,
      costMicro: plan.costMicro,
      averagePriceMicro: plan.averagePriceMicro,
      worstPriceMicro: plan.worstPriceMicro,
      fills: plan.fills,
      tradeSequence,
      executedAt: now,
      balanceMicro: buy.trader.next.balanceMicro,
      position: { marketId, yesMicro, noMicro },
    };
    await repositories.idempotency.complete(orderScope(userId), key, result);
    return { result, replayed: false };
  }
}
