import type { CloudEvent } from "../domain/events.js";
import type { AccountState, LedgerEvent, LedgerEventType, LedgerMeta } from "../domain/ledger.js";
import type { MarketState, MarketStatus } from "../domain/market-state.js";
import type { Offer } from "../domain/order-book.js";

// What the use cases ask of the outside world. Adapters implement these interfaces (ADR-001); the use cases never
// see a driver.

// --- Time, ids, logs ---

export interface Logger {
  error(fields: object, message?: string): void;
  warn(fields: object, message?: string): void;
  info(fields: object, message?: string): void;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  /** A UUIDv7. */
  newId(): string;
}

/** Limits that may change while the service runs. */
export interface TradingRules {
  /** Largest order in whole credits. */
  orderAmountMax: number;
  /** Most offers the bot may rest on one side. */
  maxOffersPerSide: number;
  /** False pauses new orders; everything else goes on. */
  ordersEnabled: boolean;
}

export interface TradingRulesSource {
  current(): TradingRules;
}

// --- Who is calling ---

/** The ids that tie a request to the events it causes. */
export interface Caller {
  correlationId: string;
  /** The request that started the work; it travels on as "causationid" of the events written for it. */
  causationId: string;
  userId: string;
}

/** Roles that may use the public API. A platform admin is turned away in the web layer, before any use case. */
export type TradingRole = "trader" | "tenant-admin";

/** A caller of the public API. Tenant and role come from the token only. */
export interface Actor extends Caller {
  role: TradingRole;
  tenantId: string;
}

/** The services behind the internal port, named by their client id at the identity provider. */
export type ServiceClient = "markets" | "payments" | "market-maker";

/** A caller of the internal API. The tenant comes from the request body or from the market. */
export interface ServiceCaller {
  correlationId: string;
  causationId: string;
  client: ServiceClient;
}

// --- The ledger and its projections (one set of tables per tenant) ---

/** An appended event together with where the store put it. */
export type RecordedLedgerEvent = LedgerEvent & {
  /** Position in the tenant's whole ledger, ascending in the order of appending. */
  position: number;
  streamId: string;
  /** 1, 2, 3 ... inside the stream. */
  version: number;
  /** Equals businessKeyOf(streamId, event). */
  businessKey: string;
  meta: LedgerMeta;
  recordedAt: Date;
};

export interface AppendRequest {
  streamId: string;
  /** The version of the stream the decision was based on; the events take the versions after it. */
  expectedVersion: number;
  events: readonly LedgerEvent[];
  meta: LedgerMeta;
  recordedAt: Date;
}

export interface ReadStreamOptions {
  types?: readonly LedgerEventType[];
  limit?: number;
  /** Ascending unless told otherwise. */
  order?: "asc" | "desc";
}

export interface LedgerRepository {
  /**
   * Adds the events behind `expectedVersion`. When another writer took one of the versions or one of the business
   * keys first, it throws LedgerConflict and the caller rolls back and decides again. The ledger is append-only: no
   * method changes or removes an event.
   */
  append(batch: AppendRequest): Promise<RecordedLedgerEvent[]>;
  readStream(streamId: string, filter?: ReadStreamOptions): Promise<RecordedLedgerEvent[]>;
  /** The event of this type with this business key (a deposit, a debit, a funding ...), or null. */
  findByKey(type: LedgerEventType, key: string): Promise<RecordedLedgerEvent | null>;
  /** At most `limit` events behind `afterPosition`, in ledger order. */
  readAll(after: number, limit: number): Promise<RecordedLedgerEvent[]>;
  /**
   * Called first in a replay transaction: from here until the commit no other transaction may append or write
   * projections, so the replay compares and rewrites one consistent state. Reads are not held up.
   */
  lockForReplay(): Promise<void>;
}

export interface AccountLoadOptions {
  /** Hold the account until the transaction ends. */
  lock?: boolean;
  /** Only these markets' positions are loaded; every position when omitted. */
  marketIds?: readonly string[];
}

export interface HoldersOptions {
  lock?: boolean;
  /** User streams to include even when they hold no position in the market (the creator). */
  alsoStreamIds?: readonly string[];
}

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

// --- The market copy and the bot's offers ---

export interface MarketStateRepository {
  find(marketId: string, mode?: { lock?: boolean }): Promise<MarketState | null>;
  /** False when a row with this market id exists already; read it again with the lock and decide anew. */
  insert(market: MarketState): Promise<boolean>;
  update(market: MarketState): Promise<void>;
  /** The markets in a status by id, after `afterId` (null starts at the beginning). */
  listByStatus(status: MarketStatus, window: { limit: number; afterId: string | null }): Promise<MarketState[]>;
  /** The copies of the given markets; unknown ids are skipped. */
  findMany(marketIds: readonly string[]): Promise<MarketState[]>;
}

export interface BotOrderBook {
  marketId: string;
  /** YES offers before NO offers, the cheapest first. */
  offers: Offer[];
  /** The trade sequence the offers were priced on; null for a book that was never placed. A fill leaves it as it was. */
  pricedOnSequence: number | null;
  placedAt: Date | null;
}

export interface BotOrderRepository {
  /** Cancels all offers of the market. */
  clear(marketId: string): Promise<void>;
  get(marketId: string): Promise<BotOrderBook>;
  /** Swaps the whole book, also with the leftovers after a fill. */
  replace(marketId: string, offers: readonly Offer[], pricedOn: number | null, now: Date): Promise<void>;
}

// --- Idempotency keys ---

export type IdempotencyClaim =
  /** First use of the key; this transaction holds it. */
  | { kind: "claimed" }
  /** The key finished before with the same request: answer from `result`. */
  | { kind: "replay"; result: unknown; createdAt: Date }
  /** The key finished before with a different request. */
  | { kind: "mismatch" };

export interface IdempotencyClaimInput {
  scope: string;
  key: string;
  requestHash: string;
  now: Date;
}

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

// --- Tables shared by all tenants ---

export interface OutboxMessage {
  /** The id of the event; the broker deduplicates on it. */
  id: string;
  aggregateId: string;
  subject: string;
  type: string;
  /** The complete CloudEvent. */
  payload: CloudEvent<unknown>;
  createdAt: Date;
}

export interface OutboxRow extends OutboxMessage {
  publishedAt: Date | null;
  attempts: number;
  lastError: string | null;
}

export interface OutboxRepository {
  add(message: OutboxMessage): Promise<void>;
  markPublished(id: string, when: Date): Promise<void>;
  markFailed(id: string, reason: string): Promise<void>;
  /** The oldest unpublished rows, held by this transaction so that one publisher works at a time. */
  claimBatch(max: number): Promise<OutboxRow[]>;
  purgePublished(before: Date): Promise<number>;
}

export interface InboxEntry {
  /** One consumer per kind of event: "tenant-created", "market-events" or "payment-events". */
  consumer: string;
  eventId: string;
  eventType: string;
  processedAt: Date;
}

export interface InboxRepository {
  purge(before: Date): Promise<number>;
  /** True when the event is new to the consumer, false when it was processed before. */
  record(entry: InboxEntry): Promise<boolean>;
}

export interface TenantRegistry {
  /** Makes the tenant's tables and registers it; safe to repeat, and part of the surrounding transaction. */
  provision(tenantId: string, when: Date): Promise<void>;
  isRegistered(tenantId: string): Promise<boolean>;
  list(): Promise<string[]>;
}

/**
 * Which tenant owns a market. Endpoints that name only a market take the tenant from here, never from a token or a
 * request body.
 */
export interface MarketDirectory {
  /** Remembers the first tenant seen for the market and returns it, whichever tenant asked. */
  register(marketId: string, tenantId: string, when: Date): Promise<string>;
  tenantOf(marketId: string): Promise<string | null>;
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
  outbox: OutboxRepository;
  inbox: InboxRepository;
  tenants: TenantRegistry;
  marketDirectory: MarketDirectory;
  withdrawalDirectory: WithdrawalDirectory;
}

/** Everything one tenant's transaction reaches: its own tables and the shared ones. */
export interface TenantRepositories extends SharedRepositories {
  ledger: LedgerRepository;
  accounts: AccountRepository;
  marketStates: MarketStateRepository;
  botOrders: BotOrderRepository;
  idempotency: IdempotencyRepository;
}

// --- Stores ---

export interface TenantStore {
  /** Each call on its own, outside any transaction. */
  readonly repositories: TenantRepositories;
  readonly tenantId: string;
  /** All writes through the given repositories commit together or not at all. */
  transaction<T>(body: (repositories: TenantRepositories) => Promise<T>): Promise<T>;
}

export interface Store {
  transaction<T>(body: (repositories: SharedRepositories) => Promise<T>): Promise<T>;
  readonly repositories: SharedRepositories;
  /** The tenant's store, or null while the tenant is not registered (the caller answers "not ready"). */
  forTenant(tenantId: string): Promise<TenantStore | null>;
  /**
   * The tenant's store, provisioning the tenant first when it is unknown. Only for tenant ids that come from services
   * we trust, never from a user's token.
   */
  ensureTenant(tenantId: string, when: Date): Promise<TenantStore>;
  ping(): Promise<void>;
}

/** What a use case is built from. */
export interface UseCaseDeps {
  store: Store;
  clock: Clock;
  ids: IdGenerator;
  logger: Logger;
}
