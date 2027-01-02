import { createHash } from "node:crypto";
import type { LedgerMeta } from "../domain/ledger.js";
import { natsSubject } from "../domain/events.js";
import { isMarketId } from "../domain/ledger.js";
import type { MarketState } from "../domain/market-state.js";
import type { BuyPlan, SalePlan } from "../domain/order-book.js";
import type { Side } from "../domain/units.js";
import { isTenantId } from "../domain/tenant.js";
import type { CloudEvent, EventContext, EventName } from "../domain/events.js";
import { ConcurrentUpdate, Forbidden, LedgerConflict, NotFound, ValidationFailed } from "./errors.js";
import type { Caller, IdGenerator, Logger, OutboxMessage, ServiceCaller, Store, TenantStore, TradingRole } from "./ports.js";
import type { BotMarket, Quote, SaleQuote } from "./use-cases.js";

// --- Names: inbox consumers and idempotency scopes ---

/** One inbox consumer name per kind of consumed event. */
export const TENANT_CREATED_CONSUMER = "tenant-created";
/** TenantSuspended and TenantReactivated; their event ids are UUIDs, so one name serves both. */
export const TENANT_STATUS_CONSUMER = "tenant-status";
export const MARKET_EVENTS_CONSUMER = "market-events";
export const PAYMENT_EVENTS_CONSUMER = "payment-events";

/**
 * A consumed event that fails at this delivery or a later one is parked and acknowledged. A failure because the database
 * is away or a lock is taken does not park it, at whichever delivery: the event then stays on the broker, which never
 * drops it (max_deliver is unlimited).
 */
export const PARK_AFTER_DELIVERIES = 20;

/** How many unacknowledged messages one consumer holds; the version guards make market events order-free. */
export const CONSUMER_MAX_ACK_PENDING = 10;

/** Idempotency scope of market funding; the key is the market id. */
export const FUNDING_SCOPE = "funding";

/** Idempotency scope of the withdrawal debits; the key is the withdrawal id and is kept for good. */
export const DEBIT_SCOPE = "debit";

/** An order key belongs to its user, so two users may pick the same one; sales share it. */
export const ORDER_SCOPE_PREFIX = "order:";

export const DAY_MS = 86_400_000;

/** How long the key of an order is kept; funding and debit keys are business keys and stay for good. */
export const ORDER_KEY_RETENTION_MS = 7 * DAY_MS;

export const orderScope = (userId: string): string => ORDER_SCOPE_PREFIX + userId;

/** The Idempotency-Key of an order or a sale: 8 to 128 visible ASCII characters, which a UUID fits. */
const IDEMPOTENCY_KEY_FORM = /^[!-~]{8,128}$/;

export function parseIdempotencyKey(header: string | undefined): string {
  if (header !== undefined && IDEMPOTENCY_KEY_FORM.test(header)) return header;
  throw new ValidationFailed([{ field: "Idempotency-Key", message: "An Idempotency-Key header of 8 to 128 visible ASCII characters is required" }]);
}

// --- Pages ---

/** The entries of the portfolio's trade and payout lists. */
export const DEFAULT_PORTFOLIO_LIMIT = 20;
export const MAX_PORTFOLIO_LIMIT = 100;

/** The market maker walks the open markets of every tenant every 30 to 60 seconds (ADR-041), hence larger pages. */
export const DEFAULT_BOT_PAGE_SIZE = 100;
export const MAX_BOT_PAGE_SIZE = 500;

/** The page size asked for, an integer from 1 to `max`; `fallback` when none was asked for. */
export function pageSize(limit: number | undefined, fallback: number, max: number): number {
  const size = limit ?? fallback;
  if (Number.isInteger(size) && size >= 1 && size <= max) return size;
  throw new ValidationFailed([{ field: "limit", message: `limit must be an integer from 1 to ${max}` }]);
}

/** Where a page of open markets ended: the last market and its tenant. */
interface MarketCursor {
  tenantId: string;
  marketId: string;
}

// A cursor is opaque to clients (base64url of a small JSON object) and checked completely, so a made-up one is a 400
// and never reaches the database.
export function encodeMarketCursor({ tenantId, marketId }: MarketCursor): string {
  return Buffer.from(JSON.stringify({ t: tenantId, m: marketId }), "utf8").toString("base64url");
}

/** The position a cursor names; null when there is no cursor. */
export function decodeMarketCursor(cursor: string | undefined): MarketCursor | null {
  if (cursor === undefined) return null;
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    // Not JSON: refused below like any other bad cursor.
  }
  const { t, m } = (parsed ?? {}) as { t?: unknown; m?: unknown };
  if (isTenantId(t) && isMarketId(m) && t === t.toLowerCase() && m === m.toLowerCase()) return { tenantId: t, marketId: m };
  throw new ValidationFailed([{ field: "cursor", message: "The cursor is not valid" }]);
}

// --- Request fingerprints ---

/** JSON with the keys of every object in order and undefined members left out: equal requests give equal text. */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (typeof value !== "object" || value === null) return JSON.stringify(value) ?? "null";
  const members = Object.entries(value)
    .filter(([, member]) => member !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, member]) => `${JSON.stringify(key)}:${stableStringify(member)}`);
  return `{${members.join(",")}}`;
}

/** The fingerprint kept with an Idempotency-Key, so the same key with another request can be told apart. */
export function requestHash(request: unknown): string {
  return createHash("sha256").update(stableStringify(request)).digest("hex");
}

// --- Ledger meta: who and what caused an append ---

/** Ledger meta of a user's request: the user is the actor. */
export function userMeta({ correlationId, causationId, userId }: Caller): LedgerMeta {
  return { correlationId, causationId, actor: userId };
}

/** Ledger meta of a call from another service: the actor is "client:<name>". */
export function serviceMeta({ correlationId, causationId, client }: ServiceCaller): LedgerMeta {
  return { correlationId, causationId, actor: `client:${client}` };
}

/** Ledger meta of a consumed event: the event is the cause, and its correlation id continues (or the event id starts one). */
export function eventMeta({ eventId, correlationId }: { eventId: string; correlationId: string | null }): LedgerMeta {
  return { correlationId: correlationId ?? eventId, causationId: eventId, actor: "system" };
}

// --- Events to publish ---

/** The ids an event carries: its own, and the correlation and causation it continues. */
export function eventContext(deps: { ids: IdGenerator }, tenantId: string, trace: { correlationId: string; causationId: string }, now: Date): EventContext {
  const { correlationId, causationId } = trace;
  return { eventId: deps.ids.newId(), tenantId, now, correlationId, causationId };
}

/** The outbox row that publishes `event`; the row id is the event id, which the broker deduplicates on. */
export function outboxMessage(name: EventName, event: CloudEvent<unknown>, aggregateId: string, now: Date): OutboxMessage {
  return { id: event.id, aggregateId, subject: natsSubject(name, event.tenantid), type: event.type, payload: event, createdAt: now };
}

/** The highest maxAveragePriceMicro an order may name: just under one credit a share. */
export const MAX_LIMIT_PRICE_MICRO = 999_999;

// --- Roles ---

/** What a caller who is not a trader is told, on the route and in the use case alike. */
export const TRADERS_ONLY_MESSAGE = "Only traders buy and sell shares";

/** Orders and sales are for traders; a tenant admin resolves markets and does not trade in them. */
export function requireTrader(role: TradingRole): void {
  if (role !== "trader") throw new Forbidden(TRADERS_ONLY_MESSAGE);
}

// --- Concurrent writers ---

/** How often a request is decided afresh after losing an append before it answers ConcurrentUpdate. */
export const CONFLICT_ATTEMPTS = 3;

/**
 * Runs one whole transaction again when its append lost to a concurrent one. The next attempt reads the new state and
 * usually finds the work done already (a completed key) and answers from it. Any other error passes through.
 */
export async function withConflictRetry<T>(transaction: () => Promise<T>, attempts = CONFLICT_ATTEMPTS): Promise<T> {
  for (let tried = 1; ; tried += 1) {
    try {
      return await transaction();
    } catch (error) {
      if (!(error instanceof LedgerConflict)) throw error;
      if (tried >= attempts) throw new ConcurrentUpdate();
    }
  }
}

// --- What only a person can put right ---

/** What handling an event came to, and the log line for a person when only a person can put something right. */
export type Handled<Result> = { result: Result; forPerson?: { fields: object; message: string } };

/**
 * Runs the transaction of an event and logs its line for a person after the commit: a transaction that is decided again
 * or rolled back writes none, so the alert on `needsPerson` counts each case once. When the answer to the commit is lost
 * or the process ends right after it, there is no line: the event comes again as a duplicate, which has none.
 */
export async function handledOnce<Result>(logger: Logger, transaction: () => Promise<Handled<Result>>): Promise<Result> {
  const { result, forPerson } = await withConflictRetry(transaction);
  if (forPerson !== undefined) logger.error({ ...forPerson.fields, needsPerson: true }, forPerson.message);
  return result;
}

// --- Shapes shared by several use cases ---

export function botMarketOf(tenantId: string, market: MarketState): BotMarket {
  const { marketId, status, version, closeTime, startingPriceMicro, fundingMicro, tradeSequence } = market;
  return { marketId, tenantId, status, version, closeTime, startingPriceMicro, fundingMicro, tradeSequence };
}

/**
 * The tenant of a consumed event, set up first when it is unknown; null when the event was handled before. Its tenant was
 * then removed, and an event that is read again must not bring it back.
 */
export async function tenantOfEvent(store: Store, consumer: string, { tenantId, eventId }: { tenantId: string; eventId: string }, now: Date): Promise<TenantStore | null> {
  const known = await store.forTenant(tenantId);
  if (known !== null) return known;
  if (await store.repositories.inbox.wasProcessed(consumer, eventId)) return null;
  return store.ensureTenant(tenantId, now);
}

/** The internal API names only the market: the directory says whose it is, and the store of that tenant follows. */
export async function storeOfMarket(store: Store, marketId: string): Promise<{ tenantId: string; tenant: TenantStore }> {
  const tenantId = await store.repositories.marketDirectory.tenantOf(marketId);
  const tenant = tenantId === null ? null : await store.forTenant(tenantId);
  if (tenantId === null || tenant === null) throw new NotFound();
  return { tenantId, tenant };
}

/** A plan of a buy as the quote a caller sees, stamped with the sequence and time it was made on. */
export function quoteOf(marketId: string, side: Side, amount: number, plan: BuyPlan, tradeSequence: number, quotedAt: Date): Quote {
  const { sharesMicro, costMicro, averagePriceMicro, worstPriceMicro, fills } = plan;
  return { marketId, side, amount, sharesMicro, costMicro, averagePriceMicro, worstPriceMicro, fills, tradeSequence, quotedAt };
}

export function saleQuoteOf(marketId: string, plan: SalePlan, tradeSequence: number, quotedAt: Date): SaleQuote {
  const { side, sharesMicro, proceedsMicro, averagePriceMicro, costMicro, fills } = plan;
  return { marketId, side, sharesMicro, proceedsMicro, averagePriceMicro, costMicro, fills, tradeSequence, quotedAt };
}
