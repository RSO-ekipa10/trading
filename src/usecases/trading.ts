import { tradeExecutedEvent } from "../domain/events.js";
import type { TradeExecutedInput } from "../domain/events.js";
import { botStreamId, emptyUserAccount, userStreamId } from "../domain/ledger.js";
import type { AccountState } from "../domain/ledger.js";
import { assertTradable, withTrade } from "../domain/market-state.js";
import type { MarketState } from "../domain/market-state.js";
import type { Offer } from "../domain/order-book.js";
import type { StreamDecision } from "../domain/accounts.js";
import { IdempotencyKeyReused, MarketNotOpen, NotFound, OrdersPaused, TenantNotReady, TenantSuspended, guardDomain } from "./errors.js";
import type { Actor, BotOrderBook, RuleDeps, TenantRepositories, UseCaseDeps } from "./ports.js";
import { eventContext, orderScope, outboxMessage, requestHash, userMeta, withConflictRetry } from "./support.js";

// What a buy and a sale share: what their quotes read, and for the trade itself the one transaction, its key, locks
// and writes. Lock order: the market row, the bot account, the trader's account.

/** What a quote is made from: a market that takes trades, the offers resting in it and the time. Changes nothing. */
export async function readQuoteBook(deps: UseCaseDeps, tenantId: string, marketId: string) {
  const tenant = await deps.store.forTenant(tenantId);
  if (tenant === null) throw new TenantNotReady();
  const { marketStates, botOrders } = tenant.repositories;
  const market = await marketStates.find(marketId);
  if (market === null) throw new NotFound();
  const now = deps.clock.now();
  guardDomain(() => assertTradable(market, now));
  // Sequence first, book second: a trade in between leaves the quote older than its number, never newer.
  const { offers } = await botOrders.get(marketId);
  return { market, offers, now };
}

/**
 * Runs the transaction of a trade whose request is well formed: in the caller's tenant, decided again after a lost
 * race, and logged under `executed` or, for a repeated key, `replayed`.
 */
export async function executeTrade<Placed extends { result: { tradeId: string }; replayed: boolean }>(
  deps: RuleDeps,
  { actor, marketId }: { actor: Actor; marketId: string },
  messages: { executed: string; replayed: string },
  trade: (repositories: TenantRepositories, suspended: boolean) => Promise<Placed>,
): Promise<Placed> {
  const tenant = await deps.store.forTenant(actor.tenantId);
  if (tenant === null) throw new TenantNotReady();
  // Read here, not in the transaction: the shared repositories are not part of the tenant's.
  const suspended = await deps.store.repositories.tenants.isSuspended(actor.tenantId);

  const placed = await withConflictRetry(() => tenant.transaction((repositories) => trade(repositories, suspended)));

  const fields = { tenantId: actor.tenantId, marketId, tradeId: placed.result.tradeId, correlationId: actor.correlationId };
  deps.logger.info(fields, placed.replayed ? messages.replayed : messages.executed);
  return placed;
}

/**
 * Takes the Idempotency-Key, one namespace for the orders and sales of a user. A completed key returns its stored
 * result, whatever the rules say by now; a new one is refused while the organization is suspended or trading paused.
 */
export async function claimTrade<Result extends { executedAt: Date }>(
  deps: RuleDeps,
  { idempotency }: TenantRepositories,
  { userId, key, request, suspended }: { userId: string; key: string; request: unknown; suspended: boolean },
): Promise<Result | null> {
  // The claim waits for a concurrent holder of the same key, so this time only dates the key; the trade is stamped
  // once the row locks are held.
  const claim = await idempotency.claim({ scope: orderScope(userId), key, requestHash: requestHash(request), now: deps.clock.now() });
  if (claim.kind === "mismatch") throw new IdempotencyKeyReused();
  // Stored as JSON, so only its date needs reviving.
  if (claim.kind === "replay") {
    const stored = claim.result as Result & { executedAt: string };
    return { ...stored, executedAt: new Date(stored.executedAt) };
  }
  if (suspended) throw new TenantSuspended();
  if (!deps.rules.current().ordersEnabled) throw new OrdersPaused();
  return null;
}

/** A market that takes a trade, with everything the decision needs, held until the transaction ends. */
export type LockedTrade = {
  market: MarketState;
  book: BotOrderBook;
  bot: AccountState;
  trader: AccountState;
  /** The instant of the trade. */
  now: Date;
};

export async function lockTrade(deps: RuleDeps, repositories: TenantRepositories, userId: string, marketId: string): Promise<LockedTrade> {
  const market = await repositories.marketStates.find(marketId, { lock: true });
  if (market === null) throw new NotFound();
  // A market that is not open answers before the bot account is looked at.
  guardDomain(() => assertTradable(market, deps.clock.now()));
  // Read under the market lock: an earlier read could offer what a concurrent trade has taken.
  const book = await repositories.botOrders.get(marketId);
  const bot = await repositories.accounts.load(botStreamId(marketId), { lock: true, marketIds: [marketId] });
  if (bot === null) throw new MarketNotOpen("The market has no bot account yet");
  const trader = (await repositories.accounts.load(userStreamId(userId), { lock: true, marketIds: [marketId] })) ?? emptyUserAccount(userId);

  // The instant of the trade is read only now: waiting for the locks (concurrent trades, a settlement, a replay) can
  // take seconds, and an earlier reading would let a trade run past the close time or be stamped before trades that
  // hold a lower sequence.
  const now = deps.clock.now();
  guardDomain(() => assertTradable(market, now));
  return { market, book, bot, trader, now };
}

/**
 * Writes a decided trade: the appends on both streams, the projections, the offers that remain, the trade sequence
 * plus one and TradeExecuted in the outbox.
 */
export async function recordTrade(
  deps: RuleDeps,
  repositories: TenantRepositories,
  { market, book, now }: LockedTrade,
  { actor, decisions, remaining, data }: { actor: Actor; decisions: readonly StreamDecision[]; remaining: readonly Offer[]; data: Omit<TradeExecutedInput, "marketId" | "userId" | "executedAt"> },
): Promise<void> {
  const { marketId } = market;
  const meta = userMeta(actor);
  for (const part of decisions) {
    await repositories.ledger.append({ streamId: part.streamId, expectedVersion: part.expectedVersion, events: part.events, meta, recordedAt: now });
    await repositories.accounts.save(part.next, now);
  }
  await repositories.botOrders.replace(marketId, remaining, book.pricedOnSequence, now);
  await repositories.marketStates.update(withTrade(market, now));
  const event = tradeExecutedEvent({ ...data, marketId, userId: actor.userId, executedAt: now.toISOString() }, eventContext(deps, actor.tenantId, actor, now));
  await repositories.outbox.add(outboxMessage("TradeExecuted", event, marketId, now));
}
