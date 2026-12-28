import { businessKeyOf, parseStreamId } from "../../domain/ledger.js";
import type { AccountState, Holding } from "../../domain/ledger.js";
import { MARKET_STATUSES } from "../../domain/market-state.js";
import type { MarketState } from "../../domain/market-state.js";
import { sortOffers } from "../../domain/order-book.js";
import type { MarketPayment } from "../../domain/settlement.js";
import { INITIAL_STATUS_VERSION } from "../../domain/tenant.js";
import type { TenantStatus } from "../../domain/tenant.js";
import { addMicro, isMicroQuantity, isOutcome, isPriceMicro, isSide } from "../../domain/units.js";
import { LedgerConflict } from "../../usecases/errors.js";
import type {
  AccountLoadOptions,
  AccountRepository,
  AppendRequest,
  BotOrderBook,
  BotOrderRepository,
  HoldersOptions,
  IdempotencyClaim,
  IdempotencyClaimInput,
  IdempotencyRepository,
  InboxEntry,
  LedgerRepository,
  Logger,
  MarketStateRepository,
  OutboxMessage,
  OutboxRepository,
  OutboxRow,
  ParkedEvent,
  ReadStreamOptions,
  RecordedLedgerEvent,
  SharedRepositories,
  Store,
  TenantRepositories,
  TenantStore,
  RegisteredTenant,
} from "../../usecases/ports.js";
import { currentTraceparent } from "../tracing/events.js";

/** The tables of one tenant. */
interface TenantData {
  ledger: RecordedLedgerEvent[];
  idempotency: IdempotencyRow[];
  accounts: AccountState[];
  marketStates: MarketState[];
  botOrders: BotOrderBook[];
}

interface IdempotencyRow {
  scope: string;
  key: string;
  createdAt: Date;
  requestHash: string;
  /** Undefined while the claiming transaction has not completed the key. */
  result: unknown;
}

/** Everything the store holds. A snapshot is a deep copy of it, for tests to look at. */
export interface MemorySnapshot {
  tenants: string[];
  /** The status of the tenants an event has changed; a tenant that is absent is active at version 0. */
  tenantStatuses: Record<string, { status: TenantStatus; statusVersion: number }>;
  /** Events a consumer gave up on. */
  parked: ParkedEvent[];
  /** market id -> tenant id */
  directory: Record<string, string>;
  /** withdrawal id -> tenant id */
  withdrawals: Record<string, string>;
  outbox: OutboxRow[];
  inbox: InboxEntry[];
  /** shared.parked_events */
  tenantData: Record<string, TenantData>;
}

/** How a repository reaches the data: the data of the moment (live, or a transaction's draft) and a way to run on it. */
interface Access {
  data: () => MemorySnapshot;
  run: <T>(operation: () => T) => Promise<T>;
}

const emptyWorld = (): MemorySnapshot => ({ tenants: [], tenantStatuses: {}, directory: {}, withdrawals: {}, outbox: [], inbox: [], parked: [], tenantData: {} });
const emptyTenantData = (): TenantData => ({ ledger: [], accounts: [], marketStates: [], botOrders: [], idempotency: [] });

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Removes the entries that match from the array in place and returns how many went. */
function removeWhere<T>(rows: T[], matches: (row: T) => boolean): number {
  const kept = rows.filter((row) => !matches(row));
  const removed = rows.length - kept.length;
  rows.splice(0, rows.length, ...kept);
  return removed;
}

function registerIn(book: Record<string, string>, world: MemorySnapshot, id: string, tenantId: string): string {
  const known = book[id];
  if (known !== undefined) return known;
  // A foreign key in the database: the directories only point at registered tenants.
  if (!world.tenants.includes(tenantId)) throw new Error(`The tenant ${tenantId} is not registered`);
  book[id] = tenantId;
  return tenantId;
}

function sharedRepositories(access: Access): SharedRepositories {
  const { data, run } = access;
  const outboxRow = (id: string): OutboxRow | undefined => data().outbox.find((row) => row.id === id);
  return {
    outbox: {
      add: (message: OutboxMessage) => {
        const traceparent = currentTraceparent();
        return run(() => {
          data().outbox.push({ ...structuredClone(message), traceparent, publishedAt: null, attempts: 0, lastError: null });
        });
      },
      // Oldest first, which is the order of writing. Nothing is locked: withRelayLock keeps a second relay out.
      claimBatch: (limit) =>
        run(() =>
          data()
            .outbox.filter((row) => row.publishedAt === null)
            .slice(0, limit)
            .map((row) => structuredClone(row)),
        ),
      oldestWaiting: () => run(() => data().outbox.find((row) => row.publishedAt === null)?.createdAt ?? null),
      markPublished: (id, at) =>
        run(() => {
          const row = outboxRow(id);
          if (row) row.publishedAt = at;
        }),
      markFailed: (id, error) =>
        run(() => {
          const row = outboxRow(id);
          if (!row) return;
          row.attempts += 1;
          row.lastError = error;
        }),
      purgePublished: (olderThan) => run(() => removeWhere(data().outbox, (row) => row.publishedAt !== null && row.publishedAt < olderThan)),
    },
    parkedEvents: {
      park: (event) =>
        run(() => {
          const rows = data().parked;
          const known = rows.find((row) => row.consumer === event.consumer && row.streamSequence === event.streamSequence);
          // As in the database: the same message is updated, another one under that sequence is refused.
          if (known === undefined) rows.push({ ...event });
          else if (known.payload === event.payload) Object.assign(known, { reason: event.reason, deliveries: event.deliveries, parkedAt: event.parkedAt });
          else throw new Error(`Another event is parked as ${event.consumer} #${String(event.streamSequence)}; deal with it first`);
        }),
      list: (consumer, limit) =>
        run(() =>
          data()
            .parked.filter((row) => consumer === null || row.consumer === consumer)
            .sort((a, b) => a.parkedAt.getTime() - b.parkedAt.getTime() || byText(a.consumer, b.consumer) || a.streamSequence - b.streamSequence)
            .slice(0, limit)
            .map((row) => ({ ...row })),
        ),
      remove: (consumer, streamSequence) =>
        run(() => {
          removeWhere(data().parked, (row) => row.consumer === consumer && row.streamSequence === streamSequence);
        }),
    },
    inbox: {
      record: (entry) =>
        run(() => {
          const rows = data().inbox;
          if (rows.some((row) => row.consumer === entry.consumer && row.eventId === entry.eventId)) return false;
          rows.push({ ...entry });
          return true;
        }),
      wasProcessed: (consumer, eventId) => run(() => data().inbox.some((row) => row.consumer === consumer && row.eventId === eventId)),
      purge: (olderThan) => run(() => removeWhere(data().inbox, (row) => row.processedAt < olderThan)),
    },
    tenants: {
      provision: (tenantId) =>
        run(() => {
          const world = data();
          if (!world.tenants.includes(tenantId)) world.tenants.push(tenantId);
          world.tenantData[tenantId] ??= emptyTenantData();
        }),
      isRegistered: (tenantId) => run(() => data().tenants.includes(tenantId)),
      list: () => run(() => [...data().tenants]),
      applyStatus: (tenantId, status, statusVersion) =>
        run(() => {
          const world = data();
          if (!world.tenants.includes(tenantId)) throw new Error(`The tenant ${tenantId} is not registered`);
          if (statusVersion <= (world.tenantStatuses[tenantId]?.statusVersion ?? INITIAL_STATUS_VERSION)) return false;
          world.tenantStatuses[tenantId] = { status, statusVersion };
          return true;
        }),
      isSuspended: (tenantId) => run(() => (data().tenants.includes(tenantId.toLowerCase()) ? data().tenantStatuses[tenantId.toLowerCase()]?.status === "suspended" : null)),
    },
    marketDirectory: {
      register: (marketId, tenantId) =>
        run(() => {
          const world = data();
          return registerIn(world.directory, world, marketId, tenantId);
        }),
      tenantOf: (marketId) => run(() => data().directory[marketId] ?? null),
    },
    withdrawalDirectory: {
      register: (withdrawalId, tenantId) =>
        run(() => {
          const world = data();
          return registerIn(world.withdrawals, world, withdrawalId, tenantId);
        }),
    },
  };
}

class MemoryLedger implements LedgerRepository {
  constructor(
    private readonly tenantId: string,
    private readonly access: Access,
  ) {}

  private get rows(): RecordedLedgerEvent[] {
    return tableOf(this.access, this.tenantId).ledger;
  }

  append(request: AppendRequest): Promise<RecordedLedgerEvent[]> {
    return this.access.run(() => {
      const { streamId, expectedVersion, events, meta, recordedAt } = request;
      if (parseStreamId(streamId) === null) throw new Error(`${streamId} is not a stream id of this service`);
      if ([meta.correlationId, meta.causationId, meta.actor].some((part) => typeof part !== "string")) {
        throw new Error("The event meta needs correlationId, causationId and actor");
      }
      const stored = this.rows;
      const lastVersion = stored.filter((row) => row.streamId === streamId).reduce((top, row) => Math.max(top, row.version), 0);
      if (lastVersion !== expectedVersion) throw new LedgerConflict("version", streamId);

      let position = stored.reduce((top, row) => Math.max(top, row.position), 0);
      const added: RecordedLedgerEvent[] = [];
      for (const event of events) {
        const businessKey = businessKeyOf(streamId, event);
        const taken = [...stored, ...added].some((row) => row.type === event.type && row.businessKey === businessKey);
        if (taken) throw new LedgerConflict("business_key", streamId);
        position += 1;
        added.push({
          ...structuredClone(event),
          position,
          streamId,
          version: lastVersion + added.length + 1,
          businessKey,
          meta: { ...meta },
          recordedAt: new Date(recordedAt),
        });
      }
      stored.push(...added);
      return structuredClone(added);
    });
  }

  readStream(streamId: string, options: ReadStreamOptions = {}): Promise<RecordedLedgerEvent[]> {
    return this.access.run(() => {
      const { types, limit, order = "asc" } = options;
      const wanted = this.rows.filter((row) => row.streamId === streamId && (types === undefined || types.includes(row.type)));
      wanted.sort((a, b) => (order === "asc" ? a.version - b.version : b.version - a.version));
      return structuredClone(limit === undefined ? wanted : wanted.slice(0, limit));
    });
  }

  findByKey(type: RecordedLedgerEvent["type"], businessKey: string): Promise<RecordedLedgerEvent | null> {
    return this.access.run(() => structuredClone(this.rows.find((row) => row.type === type && row.businessKey === businessKey) ?? null));
  }

  marketPayments(marketId: string): Promise<MarketPayment[]> {
    return this.access.run(() => {
      const payments = new Map<string, MarketPayment>();
      for (const row of this.rows) {
        if ((row.type !== "SharesBought" && row.type !== "SharesSold" && row.type !== "PairsRedeemed") || row.data.marketId !== marketId) continue;
        if (parseStreamId(row.streamId)?.kind !== "user") continue;
        const payment = payments.get(row.streamId) ?? { streamId: row.streamId, paidMicro: 0, returnedMicro: 0 };
        if (row.type === "SharesBought") payment.paidMicro = addMicro(payment.paidMicro, row.data.costMicro);
        else payment.returnedMicro = addMicro(payment.returnedMicro, row.type === "SharesSold" ? row.data.proceedsMicro : row.data.pairsMicro);
        payments.set(row.streamId, payment);
      }
      return [...payments.values()].sort((a, b) => byText(a.streamId, b.streamId));
    });
  }

  nthNewestTrade(nth: number, { streamId, since }: { streamId: string | null; since: Date }): Promise<Date | null> {
    return this.access.run(() => {
      const trades = this.rows.filter((row) => (row.type === "SharesBought" || row.type === "SharesSold") && (streamId === null || row.streamId === streamId) && row.recordedAt > since);
      const times = trades.map((row) => row.recordedAt.getTime()).sort((a, b) => b - a);
      const time = times[nth - 1];
      return time === undefined ? null : new Date(time);
    });
  }

  // Transactions run one at a time here, so every count is complete.
  lockTradeCount(): Promise<void> {
    return this.access.run(() => undefined);
  }

  readAll(afterPosition: number, limit: number): Promise<RecordedLedgerEvent[]> {
    return this.access.run(() => structuredClone(this.rows.filter((row) => row.position > afterPosition).sort((a, b) => a.position - b.position).slice(0, limit)));
  }

  // Transactions run one at a time here: nothing can append between the replay's read and its rewrite.
  lockForReplay(): Promise<void> {
    return this.access.run(() => undefined);
  }
}

function tableOf(access: Access, tenantId: string): TenantData {
  const tables = access.data().tenantData[tenantId];
  if (!tables) throw new Error(`The tenant ${tenantId} has no tables`);
  return tables;
}

/** The checks the accounts and positions tables make on every write. */
function checkAccount(account: AccountState): void {
  if (!(Number.isSafeInteger(account.balanceMicro) && account.balanceMicro >= 0)) throw new Error(`The balance of ${account.streamId} would be ${account.balanceMicro}`);
  if (!Number.isInteger(account.version) || account.version < 1) throw new Error(`The version of ${account.streamId} must be at least 1`);
  if ((account.kind === "bot") !== (account.marketId !== null)) throw new Error(`${account.streamId}: exactly the bot accounts belong to a market`);
  for (const [marketId, holding] of Object.entries(account.positions)) {
    if (!isMicroQuantity(holding.yesMicro) || !isMicroQuantity(holding.noMicro)) throw new Error(`The position of ${account.streamId} in ${marketId} would be negative`);
  }
}

/** A copy of the account that carries only the wanted markets' positions (all of them when none are named). */
function viewOf(account: AccountState, marketIds?: readonly string[]): AccountState {
  const copy = structuredClone(account);
  if (marketIds === undefined) return copy;
  const positions: Record<string, Holding> = {};
  for (const marketId of marketIds) {
    const holding = copy.positions[marketId];
    if (holding) positions[marketId] = holding;
  }
  return { ...copy, positions };
}

class MemoryAccounts implements AccountRepository {
  constructor(
    private readonly tenantId: string,
    private readonly access: Access,
  ) {}

  private get rows(): AccountState[] {
    return tableOf(this.access, this.tenantId).accounts;
  }

  load(streamId: string, options: AccountLoadOptions = {}): Promise<AccountState | null> {
    return this.access.run(() => {
      const row = this.rows.find((account) => account.streamId === streamId);
      return row ? viewOf(row, options.marketIds) : null;
    });
  }

  save(account: AccountState): Promise<void> {
    return this.access.run(() => {
      checkAccount(account);
      let row = this.rows.find((candidate) => candidate.streamId === account.streamId);
      if (!row) {
        row = { ...structuredClone(account), balanceMicro: 0, version: 0, positions: {} };
        this.rows.push(row);
      }
      row.ownerId = account.ownerId;
      row.balanceMicro = account.balanceMicro;
      row.version = account.version;
      const positions: Record<string, Holding> = { ...row.positions };
      for (const [marketId, holding] of Object.entries(account.positions)) {
        if (holding.yesMicro === 0 && holding.noMicro === 0) delete positions[marketId];
        else positions[marketId] = { yesMicro: holding.yesMicro, noMicro: holding.noMicro };
      }
      row.positions = positions;
    });
  }

  holdersOf(marketId: string, options: HoldersOptions = {}): Promise<AccountState[]> {
    return this.access.run(() => {
      const named = new Set(options.alsoStreamIds ?? []);
      const involved = this.rows.filter((row) => row.kind === "user" && (row.positions[marketId] !== undefined || named.has(row.streamId)));
      return involved.sort((a, b) => byText(a.streamId, b.streamId)).map((row) => viewOf(row, [marketId]));
    });
  }

  botAccountsOwnedBy(ownerId: string): Promise<AccountState[]> {
    return this.access.run(() =>
      this.rows
        .filter((row) => row.kind === "bot" && row.ownerId === ownerId)
        .sort((a, b) => byText(a.streamId, b.streamId))
        .map((row) => viewOf(row)),
    );
  }

  all(): Promise<AccountState[]> {
    return this.access.run(() => [...this.rows].sort((a, b) => byText(a.streamId, b.streamId)).map((row) => viewOf(row)));
  }

  clear(): Promise<void> {
    return this.access.run(() => {
      this.rows.length = 0;
    });
  }
}

/** The checks the market_state table makes on every write. */
function checkMarket(market: MarketState): void {
  if (!MARKET_STATUSES.includes(market.status)) throw new Error(`Unknown market status ${JSON.stringify(market.status)}`);
  if ((market.outcome !== null) !== (market.status === "resolved")) throw new Error("A market has an outcome exactly when it is resolved");
  if (market.outcome !== null && !isOutcome(market.outcome)) throw new Error("The outcome must be YES, NO or INVALID");
  if (market.settledAt !== null && market.status !== "resolved") throw new Error("Only a resolved market can be settled");
  if (!Number.isInteger(market.tradeSequence) || market.tradeSequence < 0) throw new Error("The trade sequence cannot be negative");
  if (market.fundingMicro !== null && !(isMicroQuantity(market.fundingMicro) && market.fundingMicro > 0)) throw new Error("The funding must be positive");
  if (market.startingPriceMicro !== null && !isPriceMicro(market.startingPriceMicro)) throw new Error("The starting price is not on the price grid");
  // Code points, as markets counts them and as PostgreSQL's char_length does; String.length counts UTF-16 units.
  const questionLength = market.question === null ? 0 : Array.from(market.question).length;
  if (market.question !== null && (questionLength < 1 || questionLength > 200)) throw new Error("The question must have 1 to 200 characters");
}

class MemoryMarketStates implements MarketStateRepository {
  constructor(
    private readonly tenantId: string,
    private readonly access: Access,
  ) {}

  private get rows(): MarketState[] {
    return tableOf(this.access, this.tenantId).marketStates;
  }

  // One transaction at a time, so the lock option asks for nothing.
  find(marketId: string): Promise<MarketState | null> {
    return this.access.run(() => structuredClone(this.rows.find((row) => row.marketId === marketId) ?? null));
  }

  insert(market: MarketState): Promise<boolean> {
    return this.access.run(() => {
      checkMarket(market);
      if (this.rows.some((row) => row.marketId === market.marketId)) return false;
      this.rows.push(structuredClone(market));
      return true;
    });
  }

  update(market: MarketState): Promise<void> {
    return this.access.run(() => {
      checkMarket(market);
      const index = this.rows.findIndex((row) => row.marketId === market.marketId);
      if (index === -1) throw new Error(`There is no row of market ${market.marketId} to update`);
      this.rows[index] = structuredClone(market);
    });
  }

  listByStatus(status: MarketState["status"], page: { limit: number; afterId: string | null }): Promise<MarketState[]> {
    return this.access.run(() => {
      const inStatus = this.rows.filter((row) => row.status === status && (page.afterId === null || row.marketId > page.afterId));
      return inStatus
        .sort((a, b) => byText(a.marketId, b.marketId))
        .slice(0, page.limit)
        .map((row) => structuredClone(row));
    });
  }

  findMany(marketIds: readonly string[]): Promise<MarketState[]> {
    return this.access.run(() =>
      this.rows
        .filter((row) => marketIds.includes(row.marketId))
        .sort((a, b) => byText(a.marketId, b.marketId))
        .map((row) => structuredClone(row)),
    );
  }
}

class MemoryBotOrders implements BotOrderRepository {
  constructor(
    private readonly tenantId: string,
    private readonly access: Access,
  ) {}

  private get books(): BotOrderBook[] {
    return tableOf(this.access, this.tenantId).botOrders;
  }

  get(marketId: string): Promise<BotOrderBook> {
    return this.access.run(() => {
      const book = this.books.find((row) => row.marketId === marketId);
      return book ? structuredClone(book) : { marketId, offers: [], pricedOnSequence: null, placedAt: null };
    });
  }

  replace(marketId: string, offers: Parameters<BotOrderRepository["replace"]>[1], pricedOnSequence: number | null, now: Date): Promise<void> {
    return this.access.run(() => {
      if (!tableOf(this.access, this.tenantId).marketStates.some((row) => row.marketId === marketId)) throw new Error(`Market ${marketId} has no market_state row`);
      const levels = new Set<string>();
      for (const offer of offers) {
        const valid = isSide(offer.side) && isPriceMicro(offer.priceMicro) && isMicroQuantity(offer.sharesMicro) && offer.sharesMicro >= 1;
        if (!valid) throw new Error("An offer breaks a rule of the bot_orders table");
        const level = `${offer.side}:${offer.priceMicro}`;
        if (levels.has(level)) throw new Error(`Two offers share the level ${level}`);
        levels.add(level);
      }
      removeWhere(this.books, (book) => book.marketId === marketId);
      // No offers means no rows, so the book reads as never placed.
      if (offers.length > 0) this.books.push({ marketId, offers: sortOffers(structuredClone([...offers])), pricedOnSequence, placedAt: new Date(now) });
    });
  }

  clear(marketId: string): Promise<void> {
    return this.access.run(() => {
      removeWhere(this.books, (book) => book.marketId === marketId);
    });
  }
}

class MemoryIdempotency implements IdempotencyRepository {
  constructor(
    private readonly tenantId: string,
    private readonly access: Access,
  ) {}

  private get rows(): IdempotencyRow[] {
    return tableOf(this.access, this.tenantId).idempotency;
  }

  private find(scope: string, key: string): IdempotencyRow | undefined {
    return this.rows.find((row) => row.scope === scope && row.key === key);
  }

  claim({ scope, key, requestHash, now }: IdempotencyClaimInput): Promise<IdempotencyClaim> {
    return this.access.run((): IdempotencyClaim => {
      const row = this.find(scope, key);
      if (!row) {
        this.rows.push({ scope, key, requestHash, result: undefined, createdAt: new Date(now) });
        return { kind: "claimed" };
      }
      // A row with no result is this very transaction's: a rolled-back claim leaves no row behind.
      if (row.result === undefined) throw new Error(`The key ${scope}/${key} was claimed in this transaction already`);
      if (row.requestHash !== requestHash) return { kind: "mismatch" };
      return { kind: "replay", result: structuredClone(row.result), createdAt: new Date(row.createdAt) };
    });
  }

  // Stored as JSON, as a jsonb column would: dates come back as text, and the use case revives them.
  complete(scope: string, key: string, result: unknown): Promise<void> {
    return this.access.run(() => {
      const row = this.find(scope, key);
      if (!row) throw new Error(`The key ${scope}/${key} was never claimed`);
      row.result = JSON.parse(JSON.stringify(result)) as unknown;
    });
  }

  purge(scopePrefix: string, olderThan: Date): Promise<number> {
    return this.access.run(() => removeWhere(this.rows, (row) => row.scope.startsWith(scopePrefix) && row.createdAt < olderThan));
  }
}

/** A repository's methods as own properties, so that a test can copy it with a spread and replace one method. */
function plain<T extends object>(repository: T): T {
  const prototype = Object.getPrototypeOf(repository) as object;
  const methods: Array<[string, unknown]> = [];
  for (const name of Object.getOwnPropertyNames(prototype)) {
    const member: unknown = Object.getOwnPropertyDescriptor(prototype, name)?.value;
    if (name !== "constructor" && typeof member === "function") methods.push([name, (member as (...args: unknown[]) => unknown).bind(repository)]);
  }
  return Object.fromEntries(methods) as T;
}

function tenantRepositories(tenantId: string, access: Access): TenantRepositories {
  return {
    ...sharedRepositories(access),
    ledger: plain(new MemoryLedger(tenantId, access)),
    accounts: plain(new MemoryAccounts(tenantId, access)),
    marketStates: plain(new MemoryMarketStates(tenantId, access)),
    botOrders: plain(new MemoryBotOrders(tenantId, access)),
    idempotency: plain(new MemoryIdempotency(tenantId, access)),
  };
}

/**
 * A store that keeps everything in memory, for tests and for local runs without a database.
 *
 * A transaction works on a copy of the data and replaces the data when it ends well, so a failed one leaves nothing
 * behind, not even an uncommitted idempotency claim. Transactions run one after another, and a call made outside any
 * transaction waits for the running one; so never call the store's own repositories from inside a transaction, use
 * the ones the callback received.
 *
 * It refuses what the database's constraints will refuse: clashing ledger versions and business keys (as
 * LedgerConflict), negative balances and holdings, malformed markets and offers, directories pointing at tenants that
 * are not registered. A tenant cannot see another tenant's data.
 *
 * With `autoProvision` a tenant that is not registered is registered on first use, so a local run needs no
 * TenantCreated event. Without it an unknown tenant is null.
 */
export class MemoryStore implements Store {
  private world: MemorySnapshot = emptyWorld();
  private queue: Promise<unknown> = Promise.resolve();
  private readonly autoProvision: boolean;
  private readonly logger: Logger | undefined;
  private relayLockHeld = false;

  constructor(options: { autoProvision?: boolean; logger?: Logger } = {}) {
    this.autoProvision = options.autoProvision ?? false;
    this.logger = options.logger;
  }

  private readonly live: Access = {
    data: () => this.world,
    run: (operation) => this.inQueue(operation),
  };

  readonly repositories: SharedRepositories = sharedRepositories(this.live);

  transaction<T>(work: (repositories: SharedRepositories) => Promise<T>): Promise<T> {
    return this.inTransaction((access) => work(sharedRepositories(access)));
  }

  async forTenant(tenantId: string): Promise<RegisteredTenant | null> {
    const found = await this.inQueue((): "known" | "created" | "unknown" => {
      if (this.world.tenants.includes(tenantId)) return "known";
      if (!this.autoProvision) return "unknown";
      this.register(tenantId);
      return "created";
    });
    if (found === "unknown") return null;
    if (found === "created") this.logger?.info({ tenantId }, "Tenant provisioned on first use");
    return { ...this.storeOf(tenantId), suspended: (await this.repositories.tenants.isSuspended(tenantId)) === true };
  }

  /** The time is for the registry row of a real database; the memory registry keeps none. */
  async ensureTenant(tenantId: string, _now?: Date): Promise<TenantStore> {
    await this.inQueue(() => this.register(tenantId));
    return this.storeOf(tenantId);
  }

  /** The lock is per store, so two relays on one store exclude each other as two instances do on one database. */
  async withRelayLock<T>(work: (outbox: OutboxRepository) => Promise<T>): Promise<T | null> {
    if (this.relayLockHeld) return null;
    this.relayLockHeld = true;
    try {
      return await work(this.repositories.outbox);
    } finally {
      this.relayLockHeld = false;
    }
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }

  /** A deep copy of everything the store holds. */
  snapshot(): MemorySnapshot {
    return structuredClone(this.world);
  }

  private register(tenantId: string): void {
    if (!this.world.tenants.includes(tenantId)) this.world.tenants.push(tenantId);
    this.world.tenantData[tenantId] ??= emptyTenantData();
  }

  private storeOf(tenantId: string): TenantStore {
    return {
      tenantId,
      repositories: tenantRepositories(tenantId, this.live),
      transaction: (work) => this.inTransaction((access) => work(tenantRepositories(tenantId, access))),
    };
  }

  private inTransaction<T>(work: (access: Access) => Promise<T>): Promise<T> {
    const turn = this.queue.then(async () => {
      const draft = structuredClone(this.world);
      // Inside a transaction the queue is already ours, so an operation runs at once; a throw becomes a rejection.
      const outcome = await work({ data: () => draft, run: <R>(operation: () => R) => new Promise<R>((resolve) => resolve(operation())) });
      this.world = draft;
      return outcome;
    });
    this.queue = turn.catch(() => undefined);
    return turn;
  }

  private inQueue<T>(operation: () => T): Promise<T> {
    const turn = this.queue.then(operation);
    this.queue = turn.catch(() => undefined);
    return turn;
  }
}
