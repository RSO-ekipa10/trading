import { DomainError } from "../domain/errors.js";
import { tradeExecutedEvent } from "../domain/events.js";
import { botStreamId, emptyUserAccount, holdingOf, parseMarketId, userStreamId } from "../domain/ledger.js";
import { assertTradable, withTrade } from "../domain/market-state.js";
import { decideBuy, quoteBuy } from "../domain/order-book.js";
import type { BuyDecision } from "../domain/order-book.js";
import { parseCreditAmount, parseSide } from "../domain/units.js";
import type { Side } from "../domain/units.js";
import { IdempotencyKeyReused, MarketNotOpen, NotFound, OrdersPaused, PriceLimitExceeded, TenantNotReady, TenantSuspended, ValidationFailed, fromDomainError, guardDomain } from "./errors.js";
import type { RuleDeps, TenantRepositories } from "./ports.js";
import { MAX_LIMIT_PRICE_MICRO, eventContext, orderScope, outboxMessage, parseIdempotencyKey, quoteOf, requestHash, requireTrader, userMeta, withConflictRetry } from "./support.js";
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

/** DM-18's limit, as the contract bounds it: a whole number of microcredits per share from 1 to 999 999. */
function parseLimit(limit: number | undefined): number | null {
  if (limit === undefined) return null;
  if (Number.isInteger(limit) && limit >= 1 && limit <= MAX_LIMIT_PRICE_MICRO) return limit;
  throw new ValidationFailed([{ field: "maxAveragePriceMicro", message: `maxAveragePriceMicro must be an integer from 1 to ${MAX_LIMIT_PRICE_MICRO}` }]);
}

/** The result of a completed key is stored as JSON, so only its date needs reviving. */
function storedResult(stored: unknown): OrderResult {
  const { executedAt, ...rest } = stored as Omit<OrderResult, "executedAt"> & { executedAt: string };
  return { ...rest, executedAt: new Date(executedAt) };
}

/**
 * A trader's buy (FL-A), one transaction: the idempotency key, the market copy (open, before its close time), the
 * balance, fills from the cheapest offer up with the pairs the bot lacks made first, the appends on both streams, the
 * projections, the offers that remain, the trade sequence plus one and TradeExecuted in the outbox (REL-01). A lost
 * race (LedgerConflict) decides the whole order again. A refusal rolls everything back, the claimed key too, so a
 * refused order can be sent again.
 *
 * The checks come in this order: role, the shape of the request, the tenant, the key (a completed one answers with its
 * stored result even after ORDER_AMOUNT_MAX was lowered, orders were paused or the tenant was suspended, REL-03), the
 * tenant's suspension and the runtime rules (for a newly claimed key only), the market.
 * Lock order: the market row, the bot account, the trader's account.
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
    const tenant = await this.deps.store.forTenant(actor.tenantId);
    if (tenant === null) throw new TenantNotReady();
    // Read here, not in the transaction: the shared repositories are not part of the tenant's.
    const suspended = await this.deps.store.repositories.tenants.isSuspended(actor.tenantId);

    const placed = await withConflictRetry(() => tenant.transaction((repositories) => this.place(repositories, order, suspended)));

    const { marketId } = order;
    const fields = { tenantId: actor.tenantId, marketId, tradeId: placed.result.tradeId, correlationId: actor.correlationId };
    this.deps.logger.info(fields, placed.replayed ? "Order replayed from its Idempotency-Key" : "Order executed");
    return placed;
  }

  private async place(repositories: TenantRepositories, order: Order, suspended: boolean): Promise<PlacedOrder> {
    const { clock, rules } = this.deps;
    const { input, key, marketId, side, amount, maxAveragePriceMicro } = order;
    const { actor } = input;

    // The claim waits for a concurrent holder of the same key, so this time only dates the key; the trade is stamped
    // once the row locks are held.
    const scope = orderScope(actor.userId);
    const claim = await repositories.idempotency.claim({ scope, key, requestHash: requestHash({ marketId, side, amount, maxAveragePriceMicro }), now: clock.now() });
    if (claim.kind === "mismatch") throw new IdempotencyKeyReused();
    if (claim.kind === "replay") return { result: storedResult(claim.result), replayed: true };

    if (suspended) throw new TenantSuspended();
    const { ordersEnabled, orderAmountMax } = rules.current();
    if (!ordersEnabled) throw new OrdersPaused();
    if (amount > orderAmountMax) {
      throw new ValidationFailed([{ field: "amount", message: `amount must not be more than ${orderAmountMax} credits` }]);
    }

    const market = await repositories.marketStates.find(marketId, { lock: true });
    if (market === null) throw new NotFound();
    // A market that is not open answers before the bot account is looked at.
    guardDomain(() => assertTradable(market, clock.now()));
    // Read under the market lock: an earlier read could offer what a concurrent order has taken.
    const book = await repositories.botOrders.get(marketId);
    const bot = await repositories.accounts.load(botStreamId(marketId), { lock: true, marketIds: [marketId] });
    if (bot === null) throw new MarketNotOpen("The market has no bot account yet");
    const trader = (await repositories.accounts.load(userStreamId(actor.userId), { lock: true, marketIds: [marketId] })) ?? emptyUserAccount(actor.userId);

    // The instant of the trade is read only now: waiting for the locks (concurrent orders, a settlement, a replay) can
    // take seconds, and an earlier reading would let an order run past the close time or be stamped before trades that
    // hold a lower sequence.
    const now = clock.now();
    guardDomain(() => assertTradable(market, now));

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

    const meta = userMeta(actor);
    for (const part of [buy.bot, buy.trader]) {
      await repositories.ledger.append({ streamId: part.streamId, expectedVersion: part.expectedVersion, events: part.events, meta, recordedAt: now });
      await repositories.accounts.save(part.next, now);
    }
    const { plan } = buy;
    await repositories.botOrders.replace(marketId, plan.remaining, book.pricedOnSequence, now);
    await repositories.marketStates.update(withTrade(market, now));
    const event = tradeExecutedEvent(
      {
        tradeId,
        marketId,
        userId: actor.userId,
        side,
        sharesMicro: plan.sharesMicro,
        costMicro: plan.costMicro,
        averagePriceMicro: plan.averagePriceMicro,
        lastPriceMicro: plan.worstPriceMicro,
        tradeSequence,
        executedAt: now.toISOString(),
      },
      eventContext(this.deps, actor.tenantId, actor, now),
    );
    await repositories.outbox.add(outboxMessage("TradeExecuted", event, marketId, now));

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
    await repositories.idempotency.complete(scope, key, result);
    return { result, replayed: false };
  }
}
