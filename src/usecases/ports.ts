import type { CloudEvent } from "../domain/events.js";
import type { AccountState, LedgerEvent, LedgerEventType, LedgerMeta } from "../domain/ledger.js";
import type { MarketState, MarketStatus } from "../domain/market-state.js";
import type { Offer } from "../domain/order-book.js";
import type { MarketPayment } from "../domain/settlement.js";
import type { TenantStatus } from "../domain/tenant.js";

// What the use cases ask of the outside world. Adapters implement these interfaces (ADR-001); a use case never sees
// a driver.

// --- Small services: logs, time, ids, runtime limits ---

export interface Logger {
  info(fields: object, message?: string): void;
  warn(fields: object, message?: string): void;
  error(fields: object, message?: string): void;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  /** A UUIDv7. */
  newId(): string;
}

/** Limits that may change while the service runs. */
export type TradingRules = {
  /** Largest order in whole credits. */
  orderAmountMax: number;
  /** Most offers the bot may rest on one side. */
  maxOffersPerSide: number;
  /** False pauses new orders and sales; everything else goes on. */
  ordersEnabled: boolean;
  /** Most trades, buys and sales together, of one trader in 24 hours. */
  userTradesPerDayMax: number;
  /** Most trades of a whole organization in 24 hours. */
  tenantTradesPerDayMax: number;
};

export interface TradingRulesSource {
  current(): TradingRules;
}

// --- Tables shared by all tenants: outbox, inbox, registry, directories ---

export type OutboxMessage = {
  /** The id of the event; the broker deduplicates on it. */
  id: string;
  aggregateId: string;
  subject: string;
  type: string;
  createdAt: Date;
  /** The complete CloudEvent. */
  payload: CloudEvent<unknown>;
};

export type OutboxRow = OutboxMessage & {
  /** The trace of the work that wrote it (the W3C header); null without one. The store keeps it by itself. */
  traceparent: string | null;
  publishedAt: Date | null;
  attempts: number;
  lastError: string | null;
};

export interface OutboxRepository {
  add(message: OutboxMessage): Promise<void>;
  /**
   * The oldest unpublished rows in the order they were written. Takes no lock: call it from `Store.withRelayLock`, which
   * keeps a second relay away from the same rows.
   */
  claimBatch(max: number): Promise<OutboxRow[]>;
  /** When the first of the unpublished rows was written; null when none waits. */
  oldestWaiting(): Promise<Date | null>;
  markPublished(id: string, when: Date): Promise<void>;
  markFailed(id: string, reason: string): Promise<void>;
  purgePublished(before: Date): Promise<number>;
}

export type InboxEntry = {
  /** One consumer per kind of event: "tenant-created", "tenant-status", "market-events" or "payment-events". */
  consumer: string;
  eventId: string;
  eventType: string;
  processedAt: Date;
};

export interface InboxRepository {
  /** True when the event is new to the consumer, false when it was processed before. */
  record(entry: InboxEntry): Promise<boolean>;
  /** Only asks; `record`, in the transaction of the effect, decides. */
  wasProcessed(consumer: string, eventId: string): Promise<boolean>;
  purge(before: Date): Promise<number>;
}

/**
 * A consumed event that failed at delivery PARK_AFTER_DELIVERIES or later, and not because the service was busy
 * (shared.parked_events). The consumer stores it and acknowledges the message, so one failing event does not hold back
 * the rest of its stream; `npm run parked` lists the rows and runs them again through the same handler.
 */
export type ParkedEvent = {
  /** "tenant-created", "market-events" or "payment-events". */
  consumer: string;
  /** The stream sequence of the message: unique per stream, known even when the body is not JSON. */
  streamSequence: number;
  subject: string;
  /** The raw body as UTF-8 text. */
  payload: string;
  /** The last error, never a token. */
  reason: string;
  deliveries: number;
  parkedAt: Date;
};

export interface ParkedEventRepository {
  /**
   * Stores the event, or updates reason, deliveries and time when the same message is parked again. A different message
   * under the same consumer and sequence (a stream made anew restarts its sequences) is refused with an error, so an
   * event nobody has handled is never overwritten.
   */
  park(event: ParkedEvent): Promise<void>;
  /** Oldest first; `consumer` null lists all of them. */
  list(consumer: string | null, limit: number): Promise<ParkedEvent[]>;
  remove(consumer: string, streamSequence: number): Promise<void>;
}

export interface TenantRegistry {
  isRegistered(tenantId: string): Promise<boolean>;
  list(): Promise<string[]>;
  /** Makes the tenant's tables and registers it; safe to repeat, and part of the surrounding transaction. */
  provision(tenantId: string, when: Date): Promise<void>;
  /**
   * Moves the tenant to `status` only when `statusVersion` is above the version it holds; a late or repeated
   * event changes nothing. True if it was applied. The tenant must be registered. A tenant no event has changed is
   * active at version 0.
   */
  applyStatus(tenantId: string, status: TenantStatus, statusVersion: number): Promise<boolean>;
  /** Whether the tenant is suspended; null for one that is not registered. */
  isSuspended(tenantId: string): Promise<boolean | null>;
}

/**
 * Which tenant owns a market. Endpoints that name only a market take the tenant from here, never from a token or a
 * request body.
 */
export interface MarketDirectory {
  tenantOf(marketId: string): Promise<string | null>;
  /** Remembers the first tenant seen for the market and returns it, whichever tenant asked. */
  register(marketId: string, tenantId: string, when: Date): Promise<string>;
}

/**
 * Which tenant a withdrawal was debited for. The debit's idempotency key lives inside one tenant's tables, so only
 * this directory can notice the same withdrawal id arriving for another tenant.
 */
export interface WithdrawalDirectory {
  /** Remembers the first tenant seen for the withdrawal and returns it, whichever tenant asked. */
  register(withdrawalId: string, tenantId: string, when: Date): Promise<string>;
}

export interface SharedRepositories {
  tenants: TenantRegistry;
  inbox: InboxRepository;
  outbox: OutboxRepository;
  parkedEvents: ParkedEventRepository;
  marketDirectory: MarketDirectory;
  withdrawalDirectory: WithdrawalDirectory;
}

// --- One tenant's tables: the ledger and the projections built from it ---

/** An appended event together with where the store put it. */
export type RecordedLedgerEvent = LedgerEvent & {
  streamId: string;
  /** 1, 2, 3 ... inside the stream. */
  version: number;
  /** Position in the tenant's whole ledger, ascending in the order of appending. */
  position: number;
  /** Equals businessKeyOf(streamId, event). */
  businessKey: string;
  recordedAt: Date;
  meta: LedgerMeta;
};

export type AppendRequest = {
  streamId: string;
  /** The version of the stream the decision was based on; the events take the versions after it. */
  expectedVersion: number;
  events: readonly LedgerEvent[];
  recordedAt: Date;
  meta: LedgerMeta;
};

export type ReadStreamOptions = {
  types?: readonly LedgerEventType[];
  limit?: number;
  /** Ascending unless told otherwise. */
  order?: "asc" | "desc";
};

export interface LedgerRepository {
  /**
   * Adds the events behind `expectedVersion`. When another writer took one of the versions or one of the business
   * keys first, it throws LedgerConflict and the caller rolls back and decides again. The ledger is append-only: no
   * method changes or removes an event.
   */
  append(batch: AppendRequest): Promise<RecordedLedgerEvent[]>;
  /** The event of this type with this business key (a deposit, a debit, a funding ...), or null. */
  findByKey(type: LedgerEventType, key: string): Promise<RecordedLedgerEvent | null>;
  readStream(streamId: string, filter?: ReadStreamOptions): Promise<RecordedLedgerEvent[]>;
  /**
   * What each user paid into one market and took back out, one entry per user stream that did either, ordered by
   * stream id. Read it under the market's lock, which every trade takes first.
   */
  marketPayments(marketId: string): Promise<MarketPayment[]>;
  /**
   * When the `nth` newest trade (a buy or a sale) after `since` was made: by the user of `streamId`, or with null by
   * anybody in the organization. Null when there are fewer.
   */
  nthNewestTrade(nth: number, range: { streamId: string | null; since: Date }): Promise<Date | null>;
  /**
   * From here until the transaction ends no other one passes this call in the same organization, so the trades counted
   * next include every one that passed it before. Take it after every other lock.
   */
  lockTradeCount(): Promise<void>;
  /** At most `limit` events behind `afterPosition`, in ledger order. */
  readAll(after: number, limit: number): Promise<RecordedLedgerEvent[]>;
  /**
   * Called first in a replay transaction: from here until the commit no other transaction may append or write
   * projections, so the replay compares and rewrites one consistent state. Reads are not held up.
   */
  lockForReplay(): Promise<void>;
}

export type AccountLoadOptions = {
  /** Hold the account until the transaction ends. */
  lock?: boolean;
  /** Only these markets' positions are loaded; every position when omitted. */
  marketIds?: readonly string[];
};

export type HoldersOptions = {
  lock?: boolean;
  /** User streams to include even when they hold no position in the market (the creator). */
  alsoStreamIds?: readonly string[];
};

export interface AccountRepository {
  /** The stored projection, or null while the stream has no events. */
  load(streamId: string, how?: AccountLoadOptions): Promise<AccountState | null>;
  /**
   * Stores balance, version and owner, and the absolute value of every position in `state.positions`; a position
   * that holds no shares is removed. Call it in the transaction that appended the events.
   */
  save(account: AccountState, now: Date): Promise<void>;
  /**
   * The user accounts a settlement has to touch: those with a position in the market and those named in
   * `alsoStreamIds`, each once, ordered by stream id, with only this market's position. Bot accounts are never part
   * of it. A named stream without a stored account is left out; the caller supplies an empty one.
   */
  holdersOf(marketId: string, include?: HoldersOptions): Promise<AccountState[]>;
  /** The bot accounts of the markets this user funded. */
  botAccountsOwnedBy(userId: string): Promise<AccountState[]>;
  /** Every account with all its positions. */
  all(): Promise<AccountState[]>;
  /** Removes every account and position; only a rebuild from the ledger does this. */
  clear(): Promise<void>;
}

export interface MarketStateRepository {
  find(marketId: string, mode?: { lock?: boolean }): Promise<MarketState | null>;
  /** The copies of the given markets; unknown ids are skipped. */
  findMany(marketIds: readonly string[]): Promise<MarketState[]>;
  /** False when a row with this market id exists already; read it again with the lock and decide anew. */
  insert(market: MarketState): Promise<boolean>;
  update(market: MarketState): Promise<void>;
  /** The markets in a status by id, after `afterId` (null starts at the beginning). */
  listByStatus(status: MarketStatus, window: { limit: number; afterId: string | null }): Promise<MarketState[]>;
}

export type BotOrderBook = {
  marketId: string;
  /** YES offers before NO offers, the cheapest first. */
  offers: Offer[];
  placedAt: Date | null;
  /** The trade sequence the offers were priced on; null for a book that was never placed. A fill leaves it as it was. */
  pricedOnSequence: number | null;
};

export interface BotOrderRepository {
  get(marketId: string): Promise<BotOrderBook>;
  /** Swaps the whole book, also with the leftovers after a fill. */
  replace(marketId: string, offers: readonly Offer[], pricedOn: number | null, now: Date): Promise<void>;
  /** Cancels all offers of the market. */
  clear(marketId: string): Promise<void>;
}

// --- Idempotency keys ---

/** How a claim of a key ended. */
export type IdempotencyClaim =
  | { kind: "claimed" } // first use of the key; this transaction holds it
  | { kind: "replay"; result: unknown; createdAt: Date } // finished before with the same request: answer from `result`
  | { kind: "mismatch" }; // finished before with a different request

export type IdempotencyClaimInput = {
  scope: string;
  key: string;
  requestHash: string;
  now: Date;
};

export interface IdempotencyRepository {
  /**
   * Takes the key or reports how it ended before. A transaction that rolls back leaves no key behind, so a refused
   * request is decided afresh when it comes again; only a key that `complete` stored and the transaction committed
   * counts.
   */
  claim(input: IdempotencyClaimInput): Promise<IdempotencyClaim>;
  /** Stores the answer of a claimed key, in the same transaction as the work. */
  complete(scope: string, key: string, answer: unknown): Promise<void>;
  /** Drops keys of scopes starting with `scopePrefix` that are older than `olderThan`; returns how many. */
  purge(scopePrefix: string, before: Date): Promise<number>;
}

// --- Stores: the entry points to all of the above ---

/** Everything one tenant's transaction reaches: the shared tables and the tenant's own. */
export interface TenantRepositories extends SharedRepositories {
  ledger: LedgerRepository;
  accounts: AccountRepository;
  idempotency: IdempotencyRepository;
  marketStates: MarketStateRepository;
  botOrders: BotOrderRepository;
}

export interface TenantStore {
  readonly tenantId: string;
  /** All writes through the given repositories commit together or not at all. */
  transaction<T>(body: (repositories: TenantRepositories) => Promise<T>): Promise<T>;
  /** Each call on its own, outside any transaction. */
  readonly repositories: TenantRepositories;
}

/** A tenant found in the registry, with its status as it was at that moment. */
export interface RegisteredTenant extends TenantStore {
  readonly suspended: boolean;
}

export interface Store {
  readonly repositories: SharedRepositories;
  transaction<T>(body: (repositories: SharedRepositories) => Promise<T>): Promise<T>;
  /**
   * The tenant's store, or null while the tenant is not registered (the caller answers "not ready"). The registry is read
   * at every call, since an operator can remove a tenant while the service runs.
   */
  forTenant(tenantId: string): Promise<RegisteredTenant | null>;
  /**
   * The tenant's store, provisioning the tenant first when it is unknown. Only for tenant ids that come from services
   * we trust, never from a user's token.
   */
  ensureTenant(tenantId: string, when: Date): Promise<TenantStore>;
  /**
   * Runs `work` on the outbox while this instance holds the relay lock, with no transaction open, so a slow broker holds
   * nothing in the database. One instance publishes at a time, which keeps the events of a tenant in order across the
   * replicas of a rolling update. Resolves to null, without running `work`, while another instance holds the lock.
   */
  withRelayLock<T>(work: (outbox: OutboxRepository) => Promise<T>): Promise<T | null>;
  ping(): Promise<void>;
}

/** Publishes one event to the broker; the outbox relay calls it. */
export interface EventPublisher {
  publish(subject: string, event: CloudEvent<unknown>, messageId: string, headers?: Readonly<Record<string, string>>): Promise<void>;
}

/** What a use case is built from. */
export type UseCaseDeps = {
  store: Store;
  clock: Clock;
  ids: IdGenerator;
  logger: Logger;
};

/** What the use cases that apply the trading rules are built from. */
export type RuleDeps = UseCaseDeps & { rules: TradingRulesSource };

// --- Who is calling ---

/** The ids that tie a request to the events it causes. */
export type Caller = {
  userId: string;
  correlationId: string;
  /** The request that started the work; it travels on as "causationid" of the events written for it. */
  causationId: string;
};

/** Roles that may use the public API. A platform admin is turned away in the web layer, before any use case. */
export type TradingRole = "trader" | "tenant-admin";

/** A caller of the public API. Tenant and role come from the token only. */
export type Actor = Caller & {
  tenantId: string;
  role: TradingRole;
};

/** The services behind the internal port, named by their client id at the identity provider. */
export type ServiceClient = "markets" | "payments" | "market-maker";

/** A caller of the internal API. The tenant comes from the request body or from the market. */
export type ServiceCaller = {
  client: ServiceClient;
  correlationId: string;
  causationId: string;
};
