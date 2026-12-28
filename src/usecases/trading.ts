import { tradeExecutedEvent } from "../domain/events.js";
import type { TradeExecutedInput } from "../domain/events.js";
import { botStreamId, emptyUserAccount, userStreamId } from "../domain/ledger.js";
import type { AccountState } from "../domain/ledger.js";
import { assertTradable, withTrade } from "../domain/market-state.js";
import type { MarketState } from "../domain/market-state.js";
import type { Offer } from "../domain/order-book.js";
import type { StreamDecision } from "../domain/accounts.js";
import { IdempotencyKeyReused, MarketNotOpen, NotFound, OrdersPaused, TenantNotReady, TenantSuspended, TooManyTrades, guardDomain } from "./errors.js";
import type { Actor, BotOrderBook, RuleDeps, TenantRepositories, UseCaseDeps } from "./ports.js";
import { eventContext, orderScope, outboxMessage, requestHash, userMeta, withConflictRetry } from "./support.js";

// What a buy and a sale share: what their quotes read, and for the trade itself the one transaction, its key, locks,
// limits and writes. Lock order: the market row, the bot account, the trader's account, and close to the limit of the
// organization its trade count.

const DAY_MS = 86_400_000;

/**
 * With at most this many trades left, the trades of an organization take turns. It is far more than run at once, which a
 * count does not see before they commit: two Pods with four connections each run eight.
 */
export const TRADES_IN_FLIGHT_MAX = 100;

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

  const placed = await withConflictRetry(() => tenant.transaction((repositories) => trade(repositories, tenant.suspended)));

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
  await checkTradeLimits(deps, repositories, userId, now);
  return { market, book, bot, trader, now };
}

/**
 * Refuses the trade that would be one too many in 24 hours: every trade is an event in a stream all organizations
 * share, so nobody may fill it with tiny ones. Called under the lock of the trader's account, which the trades of one
 * user take in turn in every market and Pod, so the user's count is exact.
 *
 * Trades of one organization in different markets run at the same time and stay that way: the organization's count takes
 * no lock until at most TRADES_IN_FLIGHT_MAX trades are left, and the last ones of the day take turns until each has
 * committed. Its limit is therefore not exact: a trade that counted without the lock and then stalls can commit after the
 * others have used up the rest. The organization passes the limit by no more than the trades that were in flight like
 * that, a few in a thousand, which the room in the stream allows for.
 */
async function checkTradeLimits(deps: RuleDeps, { ledger }: TenantRepositories, userId: string, now: Date): Promise<void> {
  const { userTradesPerDayMax, tenantTradesPerDayMax } = deps.rules.current();
  const since = new Date(now.getTime() - DAY_MS);
  const refuseAt = async (max: number, whose: "user" | "organization", streamId: string | null): Promise<void> => {
    const oldest = await ledger.nthNewestTrade(max, { streamId, since });
    if (oldest !== null) throw new TooManyTrades(whose, max, Math.max(1, Math.ceil((oldest.getTime() - since.getTime()) / 1000)));
  };

  await refuseAt(userTradesPerDayMax, "user", userStreamId(userId));
  const unguarded = tenantTradesPerDayMax - TRADES_IN_FLIGHT_MAX;
  if (unguarded > 0 && (await ledger.nthNewestTrade(unguarded, { streamId: null, since })) === null) return;
  // Without the lock first: an organization that has reached its limit is refused without a queue.
  await refuseAt(tenantTradesPerDayMax, "organization", null);
  await ledger.lockTradeCount();
  await refuseAt(tenantTradesPerDayMax, "organization", null);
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
