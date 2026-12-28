import pg from "pg";
import { LedgerConflict, TenantNotReady } from "../../usecases/errors.js";
import { isTenantId, parseTenantId, tenantSchemaIdentifier } from "../../domain/tenant.js";
import { sortOffers } from "../../domain/order-book.js";
import { businessKeyOf } from "../../domain/ledger.js";
import type { Offer } from "../../domain/order-book.js";
import type { MarketPayment } from "../../domain/settlement.js";
import type { Outcome, Side } from "../../domain/units.js";
import type { MarketState, MarketStatus } from "../../domain/market-state.js";
import type { AccountKind, AccountState, Holding, LedgerEvent, LedgerEventType } from "../../domain/ledger.js";
import type { CloudEvent } from "../../domain/events.js";
import type { AccountRepository, BotOrderBook, BotOrderRepository, IdempotencyRepository, InboxRepository, LedgerRepository, MarketDirectory } from "../../usecases/ports.js";
import type { MarketStateRepository, OutboxRepository, TenantRegistry, WithdrawalDirectory } from "../../usecases/ports.js";
import type { Logger, OutboxRow, ParkedEvent, ParkedEventRepository, RecordedLedgerEvent, RegisteredTenant, SharedRepositories, Store, TenantRepositories, TenantStore } from "../../usecases/ports.js";
import { currentTraceparent } from "../tracing/events.js";
import { inTransaction, thenUnlock, withClient } from "./connection.js";
import { MIGRATIONS_DIRS, MigrationLockTimeout, provisionTenantSchema, upgradeTenantSchema } from "./migrate.js";
import type { MigrationFolders } from "./migrate.js";

/** A pool (each statement on its own connection) or the one connection of an open transaction. */
type Db = Pick<pg.Pool, "query">;

/** Session-level advisory lock that lets one relay at a time publish outbox rows. The migration lock (migrate.ts) is the number before. */
export const OUTBOX_RELAY_LOCK_KEY = 737_002;

/**
 * First key of the advisory lock around the trade count of an organization; the second is a hash of its schema. Two
 * organizations with one hash only wait for each other. Pairs of keys never meet the single keys above.
 */
const TRADE_COUNT_LOCK_KEY = 737_003;

/** A stored error text is cut here, so a long message cannot grow a row without bound. */
const ERROR_TEXT_LIMIT = 2000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const quiet: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

const affected = (result: pg.QueryResult): number => result.rowCount ?? 0;

/** Rows one DELETE of the housekeeping takes at most. */
export const PURGE_BATCH = 5000;

/**
 * Deletes in batches, so that no backlog is too long for the limit on a statement: one that is cut off deletes nothing,
 * and the next one would have even more to do. Returns the number of rows.
 */
async function purgeInBatches(db: Db, table: string, condition: string, values: unknown[]): Promise<number> {
  for (let total = 0; ; ) {
    const deleted = affected(await db.query(`DELETE FROM ${table} WHERE ctid = ANY (ARRAY(SELECT ctid FROM ${table} WHERE ${condition} LIMIT ${PURGE_BATCH}))`, values));
    total += deleted;
    if (deleted < PURGE_BATCH) return total;
  }
}

const lowerUuids = (ids: readonly string[]): string[] => ids.filter((id) => UUID.test(id)).map((id) => id.toLowerCase());

/**
 * pg returns bigint columns as text. A value past 2^53 would be rounded silently, so it is refused: the domain keeps
 * every quantity below that, and anything above is corruption.
 */
function safeInteger(value: string | number, what: string): number {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(number)) throw new Error(`${what} is not a safe integer: ${String(value)}`);
  return number;
}

const safeOrNull = (value: string | number | null, what: string): number | null => (value === null ? null : safeInteger(value, what));

// Shared tables are named with the prefix "shared."; a tenant's tables with the quoted schema name that
// tenantSchemaIdentifier builds from a validated tenant id. Request text never becomes part of a statement.

// --- Outbox ---

type OutboxColumns = {
  aggregate_id: string;
  attempts: number;
  created_at: Date;
  id: string;
  last_error: string | null;
  payload: CloudEvent<unknown>;
  published_at: Date | null;
  subject: string;
  traceparent: string | null;
  type: string;
};

const outboxRowOf = (row: OutboxColumns): OutboxRow => ({
  aggregateId: row.aggregate_id,
  attempts: row.attempts,
  createdAt: row.created_at,
  id: row.id,
  lastError: row.last_error,
  payload: row.payload,
  publishedAt: row.published_at,
  subject: row.subject,
  traceparent: row.traceparent,
  type: row.type,
});

function outboxOver(db: Db): OutboxRepository {
  return {
    async add(message) {
      await db.query("INSERT INTO shared.outbox (id, aggregate_id, subject, type, payload, created_at, traceparent) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)", [
        message.id,
        message.aggregateId,
        message.subject,
        message.type,
        JSON.stringify(message.payload),
        message.createdAt,
        currentTraceparent(),
      ]);
    },
    async claimBatch(max) {
      // No row lock: the relay holds the relay lock (withRelayLock), and a row that goes out twice is dropped downstream
      // by its event id. The order is that of writing (seq), never created_at: that is the application's clock, which
      // differs between pods and is read before the market lock.
      const unsent = await db.query<OutboxColumns>("SELECT * FROM shared.outbox WHERE published_at IS NULL ORDER BY seq LIMIT $1", [max]);
      return unsent.rows.map(outboxRowOf);
    },
    async oldestWaiting() {
      // The first in the order of writing, which the index finds at once however many wait behind it.
      const { rows } = await db.query<{ created_at: Date }>("SELECT created_at FROM shared.outbox WHERE published_at IS NULL ORDER BY seq LIMIT 1");
      return rows[0]?.created_at ?? null;
    },
    async markPublished(id, when) {
      await db.query("UPDATE shared.outbox SET published_at = $2 WHERE id = $1", [id, when]);
    },
    async markFailed(id, reason) {
      await db.query("UPDATE shared.outbox SET attempts = attempts + 1, last_error = $2 WHERE id = $1", [id, reason.slice(0, ERROR_TEXT_LIMIT)]);
    },
    purgePublished(before) {
      return purgeInBatches(db, "shared.outbox", "published_at IS NOT NULL AND published_at < $1", [before]);
    },
  };
}

// --- Inbox ---

function inboxOver(db: Db): InboxRepository {
  return {
    async record(entry) {
      const written = await db.query(
        "INSERT INTO shared.inbox (consumer, event_id, event_type, processed_at) VALUES ($1, $2, $3, $4) ON CONFLICT (consumer, event_id) DO NOTHING",
        [entry.consumer, entry.eventId, entry.eventType, entry.processedAt],
      );
      return affected(written) === 1;
    },
    async wasProcessed(consumer, eventId) {
      return affected(await db.query("SELECT 1 FROM shared.inbox WHERE consumer = $1 AND event_id = $2", [consumer, eventId])) > 0;
    },
    purge(before) {
      return purgeInBatches(db, "shared.inbox", "processed_at < $1", [before]);
    },
  };
}

// --- Parked events ---

type ParkedColumns = {
  consumer: string;
  stream_sequence: string;
  subject: string;
  payload: string;
  reason: string;
  deliveries: number;
  parked_at: Date;
};

const parkedEventOf = (row: ParkedColumns): ParkedEvent => ({
  consumer: row.consumer,
  streamSequence: safeInteger(row.stream_sequence, "stream_sequence"),
  subject: row.subject,
  payload: row.payload,
  reason: row.reason,
  deliveries: row.deliveries,
  parkedAt: row.parked_at,
});

function parkedEventsOver(db: Db): ParkedEventRepository {
  return {
    async park(event) {
      // The conflict clause only fires for the same payload. A different message under one sequence (the stream was made
      // anew and its sequences restarted) matches no row, so nothing is written and the call fails: the message stays
      // unacknowledged and the parked one is not lost.
      const written = await db.query(
        `INSERT INTO shared.parked_events (consumer, stream_sequence, subject, payload, reason, deliveries, parked_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (consumer, stream_sequence)
         DO UPDATE SET reason = EXCLUDED.reason, deliveries = EXCLUDED.deliveries, parked_at = EXCLUDED.parked_at
         WHERE shared.parked_events.payload = EXCLUDED.payload`,
        [event.consumer, event.streamSequence, event.subject, event.payload, event.reason.slice(0, ERROR_TEXT_LIMIT), event.deliveries, event.parkedAt],
      );
      if (affected(written) === 0) throw new Error(`Another event is parked as ${event.consumer} #${String(event.streamSequence)}; deal with it first`);
    },
    async list(consumer, limit) {
      const found = await db.query<ParkedColumns>(
        `SELECT consumer, stream_sequence, subject, payload, reason, deliveries, parked_at FROM shared.parked_events
          WHERE $1::text IS NULL OR consumer = $1 ORDER BY parked_at, consumer, stream_sequence LIMIT $2`,
        [consumer, limit],
      );
      return found.rows.map(parkedEventOf);
    },
    async remove(consumer, streamSequence) {
      await db.query("DELETE FROM shared.parked_events WHERE consumer = $1 AND stream_sequence = $2", [consumer, streamSequence]);
    },
  };
}

// --- Tenant registry and the two directories ---

/**
 * `provision` creates a schema under a lock that belongs to the transaction, so it needs a connection inside one: over
 * the pool every statement would run on another connection.
 */
function registryOver(db: Db, inTransaction: boolean, logger: Logger, folders: MigrationFolders): TenantRegistry {
  const registry: TenantRegistry = {
    async provision(tenantId, when) {
      if (!inTransaction) throw new Error("A tenant schema is provisioned inside a transaction only");
      await provisionTenantSchema(db, tenantId, when, logger, folders);
    },
    async isRegistered(tenantId) {
      if (!isTenantId(tenantId)) return false;
      return affected(await db.query("SELECT 1 FROM shared.tenant_registry WHERE tenant_id = $1", [tenantId.toLowerCase()])) > 0;
    },
    async list() {
      const found = await db.query<{ tenant_id: string }>("SELECT tenant_id FROM shared.tenant_registry ORDER BY tenant_id");
      return found.rows.map((row) => row.tenant_id);
    },
    async applyStatus(tenantId, status, statusVersion) {
      const id = tenantId.toLowerCase();
      const changed = await db.query("UPDATE shared.tenant_registry SET status = $2, status_version = $3 WHERE tenant_id = $1 AND status_version < $3", [id, status, statusVersion]);
      if (affected(changed) === 1) return true;
      // Nothing matched: an older version, or a tenant that is not registered, which the caller rules out.
      if (!(await registry.isRegistered(id))) throw new Error(`The tenant ${id} is not registered`);
      return false;
    },
    async isSuspended(tenantId) {
      if (!isTenantId(tenantId)) return null;
      const found = await db.query<{ status: string }>("SELECT status FROM shared.tenant_registry WHERE tenant_id = $1", [tenantId.toLowerCase()]);
      const row = found.rows[0];
      return row === undefined ? null : row.status === "suspended";
    },
  };
  return registry;
}

/**
 * First registration wins. Two statements on purpose: a concurrent insert of the same key makes this one wait for its
 * commit and insert nothing, and only a statement that starts afterwards sees the committed row.
 */
async function registerOwner(db: Db, table: "market_directory" | "withdrawal_directory", idColumn: "market_id" | "withdrawal_id", id: string, tenantId: string, when: Date): Promise<string> {
  await db.query(`INSERT INTO shared.${table} (${idColumn}, tenant_id, created_at) VALUES ($1, $2, $3) ON CONFLICT (${idColumn}) DO NOTHING`, [id, tenantId.toLowerCase(), when]);
  const stored = await db.query<{ tenant_id: string }>(`SELECT tenant_id FROM shared.${table} WHERE ${idColumn} = $1`, [id]);
  const row = stored.rows[0];
  if (row === undefined) throw new Error(`shared.${table} has no row for ${id} right after its insert`);
  return row.tenant_id;
}

function marketDirectoryOver(db: Db): MarketDirectory {
  return {
    register: (marketId, tenantId, when) => registerOwner(db, "market_directory", "market_id", marketId, tenantId, when),
    async tenantOf(marketId) {
      if (!UUID.test(marketId)) return null;
      const found = await db.query<{ tenant_id: string }>("SELECT tenant_id FROM shared.market_directory WHERE market_id = $1", [marketId.toLowerCase()]);
      return found.rows[0]?.tenant_id ?? null;
    },
  };
}

function withdrawalDirectoryOver(db: Db): WithdrawalDirectory {
  return { register: (withdrawalId, tenantId, when) => registerOwner(db, "withdrawal_directory", "withdrawal_id", withdrawalId, tenantId, when) };
}

// --- Ledger ---

type LedgerColumns = {
  business_key: string;
  data: unknown;
  meta: RecordedLedgerEvent["meta"];
  position: string;
  recorded_at: Date;
  stream_id: string;
  type: LedgerEventType;
  version: number;
};

const LEDGER_SELECT = "position, stream_id, version, type, business_key, data, meta, recorded_at";

function recordedEventOf(row: LedgerColumns): RecordedLedgerEvent {
  const event = { type: row.type, data: row.data } as LedgerEvent;
  return {
    ...event,
    businessKey: row.business_key,
    meta: row.meta,
    position: safeInteger(row.position, "position"),
    recordedAt: row.recorded_at,
    streamId: row.stream_id,
    version: row.version,
  };
}

/** The unique constraint of the ledger that a lost race violates, and what it was lost on. */
const RACE_CONSTRAINTS: Readonly<Record<string, "version" | "business_key">> = {
  ledger_events_stream_version_key: "version",
  ledger_events_type_business_key_key: "business_key",
};

/** The unique violation that a use case answers by deciding again; undefined for any other error. */
function conflictOf(error: unknown, streamId: string): LedgerConflict | undefined {
  const { code, constraint } = error as { code?: string; constraint?: string };
  const reason = code === "23505" && constraint !== undefined ? RACE_CONSTRAINTS[constraint] : undefined;
  return reason === undefined ? undefined : new LedgerConflict(reason, streamId);
}

function ledgerOver(db: Db, tenantId: string): LedgerRepository {
  const schema = tenantSchemaIdentifier(tenantId);
  const table = `${schema}.ledger_events`;
  return {
    async append({ streamId, expectedVersion, events, meta, recordedAt }) {
      const written: RecordedLedgerEvent[] = [];
      for (const [index, event] of events.entries()) {
        const version = expectedVersion + index + 1;
        const businessKey = businessKeyOf(streamId, event);
        // Taking the slot after `expectedVersion` only: the WHERE clause refuses an append that skipped or repeated a
        // version even when the slot is free, and UNIQUE (stream_id, version) settles two appends racing for one slot.
        const guard = `$2::integer - 1 = (SELECT coalesce(max(version), 0) FROM ${table} WHERE stream_id = $1::text)`;
        let result: pg.QueryResult<{ position: string }>;
        try {
          result = await db.query<{ position: string }>(
            `INSERT INTO ${table} (stream_id, version, type, business_key, data, meta, recorded_at)
             SELECT $1::text, $2::integer, $3::text, $4::text, $5::jsonb, $6::jsonb, $7::timestamptz WHERE ${guard}
             RETURNING position`,
            [streamId, version, event.type, businessKey, JSON.stringify(event.data), JSON.stringify(meta), recordedAt],
          );
        } catch (error) {
          throw conflictOf(error, streamId) ?? error;
        }
        const row = result.rows[0];
        if (row === undefined) throw new LedgerConflict("version", streamId);
        written.push({ ...event, position: safeInteger(row.position, "position"), streamId, version, businessKey, meta: { ...meta }, recordedAt: new Date(recordedAt) });
      }
      return written;
    },
    async findByKey(type, key) {
      const found = await db.query<LedgerColumns>(`SELECT ${LEDGER_SELECT} FROM ${table} WHERE type = $1 AND business_key = $2`, [type, key]);
      const row = found.rows[0];
      return row === undefined ? null : recordedEventOf(row);
    },
    async readStream(streamId, { types, limit, order } = {}) {
      const params: unknown[] = [streamId];
      const conditions = ["stream_id = $1"];
      if (types !== undefined) {
        params.push([...types]);
        conditions.push(`type = ANY($${String(params.length)}::text[])`);
      }
      let tail = `ORDER BY version ${order === "desc" ? "DESC" : "ASC"}`;
      if (limit !== undefined) {
        params.push(limit);
        tail += ` LIMIT $${String(params.length)}`;
      }
      const found = await db.query<LedgerColumns>(`SELECT ${LEDGER_SELECT} FROM ${table} WHERE ${conditions.join(" AND ")} ${tail}`, params);
      return found.rows.map(recordedEventOf);
    },
    async marketPayments(marketId): Promise<MarketPayment[]> {
      if (!UUID.test(marketId)) return [];
      // The sum of a bigint column is numeric; as text it reaches safeInteger unrounded. The types are those of the
      // partial index.
      const found = await db.query<{ stream_id: string; paid: string; returned: string }>(
        `SELECT stream_id,
                coalesce(sum((data ->> 'costMicro')::bigint) FILTER (WHERE type = 'SharesBought'), 0)::text AS paid,
                coalesce(sum(coalesce(data ->> 'proceedsMicro', data ->> 'pairsMicro')::bigint) FILTER (WHERE type <> 'SharesBought'), 0)::text AS returned
           FROM ${table}
          WHERE type IN ('SharesBought', 'SharesSold', 'PairsRedeemed') AND data ->> 'marketId' = $1 AND stream_id LIKE 'account:%'
          GROUP BY stream_id
          ORDER BY stream_id COLLATE "C"`,
        [marketId.toLowerCase()],
      );
      return found.rows.map((row) => ({ streamId: row.stream_id, paidMicro: safeInteger(row.paid, "paid"), returnedMicro: safeInteger(row.returned, "returned") }));
    },
    async nthNewestTrade(nth, { streamId, since }) {
      // The types are those of the two partial indexes, one by time and one by stream and time, so that either count reads
      // at most `nth` entries and nothing older than `since`.
      const found = await db.query<{ recorded_at: Date }>(
        `SELECT recorded_at FROM ${table}
          WHERE type IN ('SharesBought', 'SharesSold') AND recorded_at > $1${streamId === null ? "" : " AND stream_id = $3"}
          ORDER BY recorded_at DESC OFFSET $2 LIMIT 1`,
        streamId === null ? [since, nth - 1] : [since, nth - 1, streamId],
      );
      return found.rows[0]?.recorded_at ?? null;
    },
    async lockTradeCount() {
      await db.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [TRADE_COUNT_LOCK_KEY, schema]);
    },
    async readAll(after, limit) {
      const found = await db.query<LedgerColumns>(`SELECT ${LEDGER_SELECT} FROM ${table} WHERE position > $1 ORDER BY position LIMIT $2`, [after, limit]);
      return found.rows.map(recordedEventOf);
    },
    async lockForReplay() {
      // Appends take their account rows before they append, so a transaction holding the ledger already holds its
      // accounts. Only an append that creates its account row (the first event of a stream) goes the other way round;
      // the deadlock that can cause is turned into a LedgerConflict by the store.
      const locked = [`${schema}.accounts`, `${schema}.positions`, table];
      await db.query(`LOCK TABLE ${locked.join(", ")} IN EXCLUSIVE MODE`);
    },
  };
}

// --- Accounts and positions ---

type AccountColumns = {
  balance_micro: string;
  kind: AccountKind;
  market_id: string | null;
  owner_id: string | null;
  stream_id: string;
  version: number;
};

type PositionColumns = { market_id: string; no_micro: string; stream_id: string; yes_micro: string };

const ACCOUNT_SELECT = "stream_id, kind, owner_id, market_id, balance_micro, version";

const accountOf = (row: AccountColumns, positions: Record<string, Holding>): AccountState => ({
  balanceMicro: safeInteger(row.balance_micro, "balance_micro"),
  kind: row.kind,
  marketId: row.market_id,
  ownerId: row.owner_id,
  positions,
  streamId: row.stream_id,
  version: row.version,
});

const holdingOf = (row: { no_micro: string; yes_micro: string }): Holding => ({ noMicro: safeInteger(row.no_micro, "no_micro"), yesMicro: safeInteger(row.yes_micro, "yes_micro") });

function accountsOver(db: Db, tenantId: string): AccountRepository {
  const schema = tenantSchemaIdentifier(tenantId);
  const accounts = `${schema}.accounts`;
  const positions = `${schema}.positions`;

  /** The accounts with their positions, those of `marketIds` only when named. */
  async function withPositions(rows: readonly AccountColumns[], marketIds?: readonly string[]): Promise<AccountState[]> {
    const held = new Map<string, Record<string, Holding>>();
    const wanted = marketIds === undefined ? undefined : lowerUuids(marketIds);
    if (rows.length > 0 && wanted?.length !== 0) {
      const found = await db.query<PositionColumns>(
        `SELECT stream_id, market_id, yes_micro, no_micro FROM ${positions}
          WHERE stream_id = ANY($1::text[]) AND ($2::uuid[] IS NULL OR market_id = ANY($2::uuid[]))
          ORDER BY stream_id, market_id`,
        [rows.map((row) => row.stream_id), wanted ?? null],
      );
      for (const row of found.rows) held.set(row.stream_id, { ...held.get(row.stream_id), [row.market_id]: holdingOf(row) });
    }
    return rows.map((row) => accountOf(row, held.get(row.stream_id) ?? {}));
  }

  return {
    async load(streamId, { lock, marketIds } = {}) {
      const found = await db.query<AccountColumns>(`SELECT ${ACCOUNT_SELECT} FROM ${accounts} WHERE stream_id = $1${lock === true ? " FOR UPDATE" : ""}`, [streamId]);
      const [account] = await withPositions(found.rows, marketIds);
      return account ?? null;
    },
    async save(account, now) {
      await db.query(
        `INSERT INTO ${accounts} (stream_id, kind, owner_id, market_id, balance_micro, version, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
         ON CONFLICT (stream_id)
         DO UPDATE SET owner_id = EXCLUDED.owner_id, balance_micro = EXCLUDED.balance_micro, version = EXCLUDED.version, updated_at = EXCLUDED.updated_at`,
        [account.streamId, account.kind, account.ownerId, account.marketId, account.balanceMicro, account.version, now],
      );
      const entries = Object.entries(account.positions);
      const emptied = entries.filter(([, holding]) => holding.yesMicro === 0 && holding.noMicro === 0).map(([marketId]) => marketId);
      const kept = entries.filter(([, holding]) => holding.yesMicro !== 0 || holding.noMicro !== 0);
      if (emptied.length > 0) await db.query(`DELETE FROM ${positions} WHERE stream_id = $1 AND market_id = ANY($2::uuid[])`, [account.streamId, emptied]);
      if (kept.length > 0) {
        await db.query(
          `INSERT INTO ${positions} (stream_id, market_id, yes_micro, no_micro, updated_at)
           SELECT $1::text, p.market_id, p.yes_micro, p.no_micro, $5::timestamptz
             FROM unnest($2::uuid[], $3::bigint[], $4::bigint[]) AS p(market_id, yes_micro, no_micro)
           ON CONFLICT (stream_id, market_id)
           DO UPDATE SET yes_micro = EXCLUDED.yes_micro, no_micro = EXCLUDED.no_micro, updated_at = EXCLUDED.updated_at`,
          [account.streamId, kept.map(([marketId]) => marketId), kept.map(([, holding]) => holding.yesMicro), kept.map(([, holding]) => holding.noMicro), now],
        );
      }
    },
    async holdersOf(marketId, { lock, alsoStreamIds } = {}) {
      if (!UUID.test(marketId)) return [];
      const market = marketId.toLowerCase();
      // The bot account has a position row too and is never a holder. Ordered and locked by stream id in code-point
      // order, like lockOrder and the memory store: the database's collation would order ids differently.
      const found = await db.query<AccountColumns & { yes_micro: string | null; no_micro: string | null }>(
        `SELECT a.stream_id, a.kind, a.owner_id, a.market_id, a.balance_micro, a.version, p.yes_micro, p.no_micro
           FROM ${accounts} a
           LEFT JOIN ${positions} p ON p.stream_id = a.stream_id AND p.market_id = $1::uuid
          WHERE a.kind = 'user' AND (p.stream_id IS NOT NULL OR a.stream_id = ANY($2::text[]))
          ORDER BY a.stream_id COLLATE "C"${lock === true ? " FOR UPDATE OF a" : ""}`,
        [market, [...(alsoStreamIds ?? [])]],
      );
      return found.rows.map((row) => accountOf(row, row.yes_micro === null || row.no_micro === null ? {} : { [market]: holdingOf({ yes_micro: row.yes_micro, no_micro: row.no_micro }) }));
    },
    async botAccountsOwnedBy(userId) {
      const found = await db.query<AccountColumns>(`SELECT ${ACCOUNT_SELECT} FROM ${accounts} WHERE kind = 'bot' AND owner_id = $1 ORDER BY stream_id COLLATE "C"`, [userId]);
      return withPositions(found.rows);
    },
    async all() {
      const found = await db.query<AccountColumns>(`SELECT ${ACCOUNT_SELECT} FROM ${accounts} ORDER BY stream_id COLLATE "C"`);
      return withPositions(found.rows);
    },
    async clear() {
      // The positions reference the accounts.
      await db.query(`DELETE FROM ${positions}`);
      await db.query(`DELETE FROM ${accounts}`);
    },
  };
}

// --- The market copies ---

type MarketColumns = {
  close_time: Date | null;
  closed_at: Date | null;
  creator_id: string | null;
  funded_at: Date | null;
  funding_micro: string | null;
  market_id: string;
  opened_at: Date | null;
  outcome: Outcome | null;
  payout_total_micro: string | null;
  question: string | null;
  resolved_at: Date | null;
  returned_micro: string | null;
  settled_at: Date | null;
  starting_price_micro: string | null;
  status: MarketStatus;
  trade_sequence: string;
  updated_at: Date;
  version: number;
};

/** Every column once; `marketValues` lists the values in this order and the statements number them by position. */
const MARKET_FIELDS = [
  "market_id", "close_time", "closed_at", "creator_id", "funded_at", "funding_micro", "opened_at", "outcome", "payout_total_micro",
  "question", "resolved_at", "returned_micro", "settled_at", "starting_price_micro", "status", "trade_sequence", "updated_at", "version",
] as const satisfies ReadonlyArray<keyof MarketColumns>;

const MARKET_SELECT = MARKET_FIELDS.join(", ");

const marketValues = (m: MarketState): unknown[] => [
  m.marketId, m.closeTime, m.closedAt, m.creatorId, m.fundedAt, m.fundingMicro, m.openedAt, m.outcome, m.payoutTotalMicro,
  m.question, m.resolvedAt, m.returnedMicro, m.settledAt, m.startingPriceMicro, m.status, m.tradeSequence, m.updatedAt, m.version,
];

const placeholderOf = (field: (typeof MARKET_FIELDS)[number]): string => `$${String(MARKET_FIELDS.indexOf(field) + 1)}`;

const marketOf = (row: MarketColumns): MarketState => ({
  closeTime: row.close_time,
  closedAt: row.closed_at,
  creatorId: row.creator_id,
  fundedAt: row.funded_at,
  fundingMicro: safeOrNull(row.funding_micro, "funding_micro"),
  marketId: row.market_id,
  openedAt: row.opened_at,
  outcome: row.outcome,
  payoutTotalMicro: safeOrNull(row.payout_total_micro, "payout_total_micro"),
  question: row.question,
  resolvedAt: row.resolved_at,
  returnedMicro: safeOrNull(row.returned_micro, "returned_micro"),
  settledAt: row.settled_at,
  startingPriceMicro: safeOrNull(row.starting_price_micro, "starting_price_micro"),
  status: row.status,
  tradeSequence: safeInteger(row.trade_sequence, "trade_sequence"),
  updatedAt: row.updated_at,
  version: row.version,
});

function marketStatesOver(db: Db, tenantId: string): MarketStateRepository {
  const table = `${tenantSchemaIdentifier(tenantId)}.market_state`;
  return {
    async find(marketId, { lock } = {}) {
      if (!UUID.test(marketId)) return null;
      const found = await db.query<MarketColumns>(`SELECT ${MARKET_SELECT} FROM ${table} WHERE market_id = $1${lock === true ? " FOR UPDATE" : ""}`, [marketId.toLowerCase()]);
      const row = found.rows[0];
      return row === undefined ? null : marketOf(row);
    },
    async findMany(marketIds) {
      const ids = lowerUuids(marketIds);
      if (ids.length === 0) return [];
      const found = await db.query<MarketColumns>(`SELECT ${MARKET_SELECT} FROM ${table} WHERE market_id = ANY($1::uuid[]) ORDER BY market_id`, [ids]);
      return found.rows.map(marketOf);
    },
    async insert(market) {
      // A concurrent transaction that holds an uncommitted row with this id makes the statement wait and then insert
      // nothing; the caller reads the row with its lock and decides again.
      const placeholders = MARKET_FIELDS.map(placeholderOf).join(", ");
      const written = await db.query(`INSERT INTO ${table} (${MARKET_SELECT}) VALUES (${placeholders}) ON CONFLICT (market_id) DO NOTHING`, marketValues(market));
      return affected(written) === 1;
    },
    async update(market) {
      const assignments = MARKET_FIELDS.filter((field) => field !== "market_id").map((field) => `${field} = ${placeholderOf(field)}`);
      const written = await db.query(`UPDATE ${table} SET ${assignments.join(", ")} WHERE market_id = ${placeholderOf("market_id")}`, marketValues(market));
      if (affected(written) !== 1) throw new Error(`Market ${market.marketId} has no market_state row to update`);
    },
    async listByStatus(status, { limit, afterId }) {
      if (afterId !== null && !UUID.test(afterId)) return [];
      const found = await db.query<MarketColumns>(
        `SELECT ${MARKET_SELECT} FROM ${table} WHERE status = $1 AND ($2::uuid IS NULL OR market_id > $2::uuid) ORDER BY market_id LIMIT $3`,
        [status, afterId?.toLowerCase() ?? null, limit],
      );
      return found.rows.map(marketOf);
    },
  };
}

// --- The bot's offers ---

type OfferColumns = { placed_at: Date; price_micro: number; priced_on_sequence: string | null; shares_micro: string; side: Side };

function botOrdersOver(db: Db, tenantId: string): BotOrderRepository {
  const table = `${tenantSchemaIdentifier(tenantId)}.bot_orders`;
  return {
    async get(marketId): Promise<BotOrderBook> {
      const never: BotOrderBook = { marketId, offers: [], pricedOnSequence: null, placedAt: null };
      if (!UUID.test(marketId)) return never;
      const found = await db.query<OfferColumns>(`SELECT side, price_micro, shares_micro, priced_on_sequence, placed_at FROM ${table} WHERE market_id = $1`, [marketId.toLowerCase()]);
      const [first] = found.rows;
      if (first === undefined) return never;
      const offers: Offer[] = found.rows.map((row) => ({ side: row.side, priceMicro: row.price_micro, sharesMicro: safeInteger(row.shares_micro, "shares_micro") }));
      return { marketId, offers: sortOffers(offers), pricedOnSequence: safeOrNull(first.priced_on_sequence, "priced_on_sequence"), placedAt: first.placed_at };
    },
    async replace(marketId, offers, pricedOn, now) {
      await db.query(`DELETE FROM ${table} WHERE market_id = $1`, [marketId]);
      // One row per offer: with none, nothing is stored and the book reads as never placed.
      if (offers.length === 0) return;
      await db.query(
        `INSERT INTO ${table} (market_id, side, price_micro, shares_micro, priced_on_sequence, placed_at)
         SELECT $1::uuid, o.side, o.price_micro, o.shares_micro, $5::bigint, $6::timestamptz
           FROM unnest($2::text[], $3::integer[], $4::bigint[]) AS o(side, price_micro, shares_micro)`,
        [marketId, offers.map((o) => o.side), offers.map((o) => o.priceMicro), offers.map((o) => o.sharesMicro), pricedOn, now],
      );
    },
    async clear(marketId) {
      await db.query(`DELETE FROM ${table} WHERE market_id = $1`, [marketId]);
    },
  };
}

// --- Idempotency keys ---

type KeyColumns = { created_at: Date; request_hash: string; result: unknown };

function idempotencyOver(db: Db, tenantId: string): IdempotencyRepository {
  const table = `${tenantSchemaIdentifier(tenantId)}.idempotency_keys`;
  return {
    async claim({ scope, key, requestHash, now }) {
      // ON CONFLICT DO NOTHING waits while another transaction holds the key. After its commit the insert writes
      // nothing and the SELECT, a new statement with a new snapshot, sees the finished row; after its rollback the
      // insert simply succeeds.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const inserted = await db.query(`INSERT INTO ${table} (scope, key, request_hash, result, created_at) VALUES ($1, $2, $3, NULL, $4) ON CONFLICT (scope, key) DO NOTHING`, [scope, key, requestHash, now]);
        if (affected(inserted) === 1) return { kind: "claimed" };
        const stored = (await db.query<KeyColumns>(`SELECT request_hash, result, created_at FROM ${table} WHERE scope = $1 AND key = $2`, [scope, key])).rows[0];
        if (stored !== undefined) {
          if (stored.request_hash !== requestHash) return { kind: "mismatch" };
          if (stored.result !== null) return { kind: "replay", result: stored.result, createdAt: stored.created_at };
        }
        // No row (purged in between) or a row without an answer (its transaction ended unfinished): insert again.
      }
      throw new Error(`The idempotency key ${scope}/${key} is held without an answer`);
    },
    async complete(scope, key, answer) {
      const updated = await db.query(`UPDATE ${table} SET result = $3::jsonb WHERE scope = $1 AND key = $2`, [scope, key, JSON.stringify(answer ?? null)]);
      if (affected(updated) !== 1) throw new Error(`The idempotency key ${scope}/${key} was not claimed`);
    },
    purge(scopePrefix, before) {
      return purgeInBatches(db, table, "starts_with(scope, $1) AND created_at < $2", [scopePrefix, before]);
    },
  };
}

// --- The store ---

function sharedOver(db: Db, inTransaction: boolean, logger: Logger, folders: MigrationFolders): SharedRepositories {
  return {
    outbox: outboxOver(db),
    parkedEvents: parkedEventsOver(db),
    inbox: inboxOver(db),
    tenants: registryOver(db, inTransaction, logger, folders),
    marketDirectory: marketDirectoryOver(db),
    withdrawalDirectory: withdrawalDirectoryOver(db),
  };
}

function tenantOver(db: Db, inTransaction: boolean, tenantId: string, logger: Logger, folders: MigrationFolders): TenantRepositories {
  return {
    ...sharedOver(db, inTransaction, logger, folders),
    ledger: ledgerOver(db, tenantId),
    accounts: accountsOver(db, tenantId),
    marketStates: marketStatesOver(db, tenantId),
    botOrders: botOrdersOver(db, tenantId),
    idempotency: idempotencyOver(db, tenantId),
  };
}

/**
 * PostgreSQL ends one of two transactions that wait for each other (SQLSTATE 40P01). A tenant transaction decides again
 * from the current state, as after a lost append, so the deadlock is reported as a LedgerConflict and the use case's
 * retry runs it once more. The one place it can arise is the replay's table lock against an append that creates the
 * first row of a new account.
 */
function deadlockAsConflict(error: unknown): unknown {
  if ((error as { code?: string } | null)?.code !== "40P01") return error;
  return new LedgerConflict("version", "deadlock", "The database ended the transaction to resolve a deadlock; decide again");
}

export class PostgresStore implements Store {
  readonly repositories: SharedRepositories;
  /**
   * Tenants whose schema this process has brought up to date, by the check that is running or has finished: during a
   * rollout an older Pod may provision a tenant and leave its schema behind this version's files. A tenant that is no
   * longer registered was removed, and is checked anew should it come back.
   */
  private readonly upToDate = new Map<string, Promise<void>>();

  constructor(
    private readonly pool: pg.Pool,
    private readonly logger: Logger = quiet,
    private readonly folders: MigrationFolders = MIGRATIONS_DIRS,
  ) {
    this.repositories = sharedOver(pool, false, logger, folders);
  }

  /** BEGIN, the work and COMMIT on one connection; any throw rolls back. */
  private inTransaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    return withClient(this.pool, (client, discard) => inTransaction(client, discard, () => work(client)));
  }

  transaction<T>(body: (repositories: SharedRepositories) => Promise<T>): Promise<T> {
    return this.inTransaction((client) => body(sharedOver(client, true, this.logger, this.folders)));
  }

  private tenantStore(tenantId: string): TenantStore {
    return {
      tenantId,
      repositories: tenantOver(this.pool, false, tenantId, this.logger, this.folders),
      transaction: async (body) => {
        try {
          return await this.inTransaction((client) => body(tenantOver(client, true, tenantId, this.logger, this.folders)));
        } catch (error) {
          throw deadlockAsConflict(error);
        }
      },
    };
  }

  private ensureUpToDate(tenantId: string): Promise<void> {
    let check = this.upToDate.get(tenantId);
    if (check === undefined) {
      check = upgradeTenantSchema(this.pool, tenantId, this.logger, this.folders).then(
        () => undefined,
        (error: unknown) => {
          // The next call tries again.
          this.upToDate.delete(tenantId);
          if (!(error instanceof MigrationLockTimeout)) throw error;
          this.logger.warn({ err: error, tenantId }, "A tenant's schema could not be brought up to date yet");
          throw new TenantNotReady();
        },
      );
      this.upToDate.set(tenantId, check);
    }
    return check;
  }

  async forTenant(tenantId: string): Promise<RegisteredTenant | null> {
    if (!isTenantId(tenantId)) return null;
    const id = tenantId.toLowerCase();
    const suspended = await this.repositories.tenants.isSuspended(id);
    if (suspended === null) {
      this.upToDate.delete(id);
      return null;
    }
    await this.ensureUpToDate(id);
    return { ...this.tenantStore(id), suspended };
  }

  async ensureTenant(tenantId: string, when: Date): Promise<TenantStore> {
    const id = parseTenantId(tenantId);
    const known = await this.forTenant(id);
    if (known !== null) return known;
    // The work TenantCreated does: schema, migrations and registry row, under the migration lock.
    await this.inTransaction((client) => provisionTenantSchema(client, id, when, this.logger, this.folders));
    this.upToDate.set(id, Promise.resolve());
    return this.tenantStore(id);
  }

  async withRelayLock<T>(work: (outbox: OutboxRepository) => Promise<T>): Promise<T | null> {
    return withClient(this.pool, async (client, discard) => {
      const lock = await client.query<{ held: boolean }>("SELECT pg_try_advisory_lock($1) AS held", [OUTBOX_RELAY_LOCK_KEY]);
      if (lock.rows[0]?.held !== true) return null;
      return thenUnlock(client, OUTBOX_RELAY_LOCK_KEY, discard, () => work(outboxOver(client)));
    });
  }

  async ping(): Promise<void> {
    await this.pool.query("SELECT 1");
  }
}

/** The longest one statement may take, a wait for a row lock included. Migrations have limits of their own (migrate.ts). */
export const STATEMENT_TIMEOUT_MS = 5000;

/**
 * The connection pool. A server that drops an idle connection makes the pool emit "error", which would end the process
 * if nobody listened; here it is logged and the pool connects again when it is next needed.
 *
 * Nothing holds one of the few connections for good. The server ends a statement that takes too long, and pg itself a
 * second later when the server says nothing at all (it hangs, or the network to it is gone). A transaction nobody goes on
 * with ends as well; none here waits for another service, and the relay publishes outside of one.
 */
export function createPool(connectionString: string, max: number, logger: Logger = quiet): pg.Pool {
  const pool = new pg.Pool({
    connectionString,
    max,
    connectionTimeoutMillis: 3000,
    idleTimeoutMillis: 30_000,
    statement_timeout: STATEMENT_TIMEOUT_MS,
    query_timeout: STATEMENT_TIMEOUT_MS + 1000,
    idle_in_transaction_session_timeout: 2 * STATEMENT_TIMEOUT_MS,
  });
  pool.on("error", (error) => logger.warn({ err: error }, "An idle database connection failed"));
  // A server that ends a connection in the moment it opens: the pool has taken its own listener off by then, and
  // withClient's is not on yet. The next statement fails, and the pool drops the connection.
  pool.on("connect", (client) => client.on("error", () => undefined));
  return pool;
}
