import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MemoryEventPublisher } from "../../src/adapters/memory/memory-publisher.js";
import { OutboxRelay } from "../../src/adapters/outbox/relay.js";
import { withClient } from "../../src/adapters/postgres/connection.js";
import { MIGRATIONS_DIRS, MIGRATION_LOCK_KEY, runMigrations, upgradeTenantSchema } from "../../src/adapters/postgres/migrate.js";
import type { MigrationFolders } from "../../src/adapters/postgres/migrate.js";
import { OUTBOX_RELAY_LOCK_KEY, PURGE_BATCH, PostgresStore, createPool } from "../../src/adapters/postgres/postgres-store.js";
import { databaseUnavailable } from "../../src/adapters/postgres/unavailable.js";
import { botStreamId, emptyBotAccount, emptyUserAccount, userStreamId } from "../../src/domain/ledger.js";
import type { AccountState, LedgerEvent, LedgerMeta } from "../../src/domain/ledger.js";
import { applyOpened, newFundedMarket } from "../../src/domain/market-state.js";
import type { MarketState } from "../../src/domain/market-state.js";
import type { Offer } from "../../src/domain/order-book.js";
import { TENANT_CREATED_TYPE, TENANT_SUSPENDED_TYPE, tenantSchemaIdentifier, tenantSchemaName } from "../../src/domain/tenant.js";
import { ChangeTenantStatus } from "../../src/usecases/change-tenant-status.js";
import { LedgerConflict, TenantNotReady } from "../../src/usecases/errors.js";
import { GetPortfolio } from "../../src/usecases/get-portfolio.js";
import type { OutboxMessage, TenantStore } from "../../src/usecases/ports.js";
import { ProvisionTenant } from "../../src/usecases/provision-tenant.js";
import { RecordMarketEvent } from "../../src/usecases/record-market-event.js";
import { RecordPaymentEvent } from "../../src/usecases/record-payment-event.js";
import { RecordingLogger, TestClock, actor } from "../support/fakes.js";

// Needs a Docker daemon (npm run test:integration); "npm test" leaves this folder out. One PostgreSQL 18 container serves
// the file and every test that writes rows uses a tenant, so a schema, of its own: tests never see each other's data.

let container: StartedPostgreSqlContainer;
let pool: pg.Pool;
let store: PostgresStore;
let scratch: string;
const logger = new RecordingLogger();
const now = new Date("2026-11-01T10:00:00.000Z");
const meta: LedgerMeta = { correlationId: "corr-1", causationId: "req-1", actor: "system" };

const tenantId = (n: number): string => `00000000-0000-7000-8000-0000000001${n.toString(16).padStart(2, "0")}`;
const marketId = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

beforeAll(async () => {
  container = await new PostgreSqlContainer("postgres:18").withDatabase("trading").start();
  pool = createPool(container.getConnectionUri(), 12, logger);
  scratch = await mkdtemp(join(tmpdir(), "trading-migrations-"));
  store = new PostgresStore(pool, logger);
}, 180_000);

afterAll(async () => {
  await pool?.end();
  await container?.stop();
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

// --- Helpers ---

/** The SQLSTATE and the constraint (or column) that a statement violated, "23514:accounts_version_positive", or "none". */
async function violation(statement: Promise<unknown>): Promise<string> {
  try {
    await statement;
  } catch (error) {
    const { code, constraint, column } = error as { code?: string; constraint?: string; column?: string };
    return `${code ?? "no code"}:${constraint ?? column ?? ""}`;
  }
  return "none";
}

/** A folder next to the real ones: the shipped files plus the given extra tenant files. */
async function foldersWith(name: string, extraTenantFiles: Record<string, string> = {}): Promise<MigrationFolders> {
  const root = join(scratch, name);
  const tenantDir = join(root, "tenant");
  const sharedDir = join(root, "shared");
  await Promise.all([mkdir(tenantDir, { recursive: true }), mkdir(sharedDir, { recursive: true })]);
  for (const file of await readdir(MIGRATIONS_DIRS.tenant)) await copyFile(fileURLToPath(new URL(file, MIGRATIONS_DIRS.tenant)), join(tenantDir, file));
  for (const file of await readdir(MIGRATIONS_DIRS.shared)) await copyFile(fileURLToPath(new URL(file, MIGRATIONS_DIRS.shared)), join(sharedDir, file));
  for (const [file, sql] of Object.entries(extraTenantFiles)) await writeFile(join(tenantDir, file), sql);
  return { shared: pathToFileURL(`${sharedDir}/`), tenant: pathToFileURL(`${tenantDir}/`) };
}

/** Runs SQL inside one tenant's schema through the search path, as the migrator does, in a transaction of its own. */
async function inSchema<T>(tenant: string, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  return withClient(pool, async (client) => {
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL search_path TO ${tenantSchemaIdentifier(tenant)}`);
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  });
}

/** The violation of one statement run inside a tenant schema; the failed transaction is rolled back. */
const violationIn = (tenant: string, sql: string, params: unknown[] = []): Promise<string> => violation(inSchema(tenant, (client) => client.query(sql, params)));

const tenantStore = (tenant: string): Promise<TenantStore> => store.ensureTenant(tenant, now);

/** As an operator removes an organization: in one transaction, the schema and every shared row that names it. */
const removeTenant = (tenant: string): Promise<unknown> =>
  withClient(pool, (client) =>
    client.query(`BEGIN; DROP SCHEMA ${tenantSchemaIdentifier(tenant)} CASCADE;
      DELETE FROM shared.withdrawal_directory WHERE tenant_id = '${tenant}'; DELETE FROM shared.market_directory WHERE tenant_id = '${tenant}';
      DELETE FROM shared.tenant_registry WHERE tenant_id = '${tenant}'; COMMIT`),
  );

const columnsOf = async (schema: string, table: string): Promise<string[]> =>
  (await pool.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position", [schema, table])).rows.map(
    (row) => row.column_name,
  );

const tablesOf = async (schema: string): Promise<string[]> =>
  (await pool.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY table_name", [schema])).rows.map(
    (row) => row.table_name,
  );

const granted = (grantId: string, amountMicro = 1_000_000): LedgerEvent => ({ type: "CreditsGranted", data: { grantId, amountMicro, reason: "test" } });

/** A user's first event (or the next one) appended and its account saved, the way a use case does it. */
async function append(tenant: TenantStore, streamId: string, expectedVersion: number, events: LedgerEvent[]) {
  return tenant.transaction((r) => r.ledger.append({ streamId, expectedVersion, events, meta, recordedAt: now }));
}

function fundedMarket(id: string, creator = "creator-1"): MarketState {
  const funded = newFundedMarket(id, creator, 1_000_000_000, now);
  const facts = { marketId: id, version: 1, question: "Will the bridge open before 2027?", closeTime: new Date(now.getTime() + 86_400_000), startingPriceMicro: 500_000, creatorId: creator, openedAt: now };
  return applyOpened(funded, facts, now).state;
}

const message = (id: string, seq: number, aggregateId = "agg-1"): OutboxMessage => ({
  id,
  aggregateId,
  subject: `chance.trading.TradeExecuted.${tenantId(1)}`,
  type: "si.chance.trading.TradeExecuted.v1",
  createdAt: new Date(now.getTime() - seq * 1000),
  payload: { id, type: "si.chance.trading.TradeExecuted.v1", source: "trading", specversion: "1.0", time: now.toISOString(), data: { seq } } as unknown as OutboxMessage["payload"],
});

// --- Migrations ---

describe("shared migrations", () => {
  it("create the shared tables, record each file with its checksum and apply nothing on a second run", async () => {
    const first = await runMigrations(pool, logger);
    expect(first).toEqual({ shared: ["001_init.sql", "002_tenant_status.sql", "003_outbox_traceparent.sql", "004_outbox_published_index.sql"], tenants: {} });
    expect(await tablesOf("shared")).toEqual(["inbox", "market_directory", "outbox", "parked_events", "schema_migrations", "tenant_registry", "withdrawal_directory"]);

    expect(await runMigrations(pool, logger)).toEqual({ shared: [], tenants: {} });
    const recorded = await pool.query<{ version: string; checksum: string }>("SELECT version, checksum FROM shared.schema_migrations");
    expect(recorded.rows).toHaveLength(4);
    expect(recorded.rows[0]?.checksum).toMatch(/^[0-9a-f]{64}$/);
  });

  it("add the tenant status to a registry that holds tenants already: each is active at version 0", async () => {
    const before = await foldersWith("before-status");
    for (const file of ["002_tenant_status.sql", "003_outbox_traceparent.sql", "004_outbox_published_index.sql"]) await rm(join(fileURLToPath(before.shared), file));
    await pool.query("DROP SCHEMA shared CASCADE");
    await runMigrations(pool, logger, { folders: before });
    await pool.query("INSERT INTO shared.tenant_registry (tenant_id, schema_name, created_at) VALUES ($1, $2, $3)", [tenantId(94), tenantSchemaName(tenantId(94)), now]);

    expect((await runMigrations(pool, logger)).shared).toEqual(["002_tenant_status.sql", "003_outbox_traceparent.sql", "004_outbox_published_index.sql"]);

    const row = await pool.query("SELECT status, status_version FROM shared.tenant_registry WHERE tenant_id = $1", [tenantId(94)]);
    expect(row.rows).toEqual([{ status: "active", status_version: 0 }]);
    expect(await store.repositories.tenants.isSuspended(tenantId(94))).toBe(false);
  });

  it("add the trace to an outbox that has rows already, and an earlier version can go on writing", async () => {
    const before = await foldersWith("before-traceparent");
    for (const file of ["003_outbox_traceparent.sql", "004_outbox_published_index.sql"]) await rm(join(fileURLToPath(before.shared), file));
    await pool.query("DROP SCHEMA shared CASCADE");
    await runMigrations(pool, logger, { folders: before });
    const writeAsBefore = (id: string) =>
      pool.query("INSERT INTO shared.outbox (id, aggregate_id, subject, type, payload, created_at) VALUES ($1, 'a', 's', 't', '{}', $2)", [id, now]);
    const ids = ["00000000-0000-7000-8000-00000000e001", "00000000-0000-7000-8000-00000000e002"];
    await writeAsBefore(ids[0] as string);

    expect((await runMigrations(pool, logger)).shared).toEqual(["003_outbox_traceparent.sql", "004_outbox_published_index.sql"]);
    await writeAsBefore(ids[1] as string);

    const rows = await store.repositories.outbox.claimBatch(10);
    expect(rows.map(({ id, traceparent }) => [id, traceparent])).toEqual(ids.map((id) => [id, null]));
    await pool.query("DELETE FROM shared.outbox");
  });

  it("guard the tables with constraints", async () => {
    await runMigrations(pool, logger);
    const registry = (id: string, schema: string): Promise<unknown> => pool.query("INSERT INTO shared.tenant_registry (tenant_id, schema_name, created_at) VALUES ($1, $2, $3)", [id, schema, now]);
    expect(await violation(registry(tenantId(90), "public"))).toBe("23514:tenant_registry_schema_format");
    expect(await violation(registry(tenantId(90), `tenant_${"0".repeat(32)}`))).toBe("23514:tenant_registry_schema_matches_id");
    expect(await violation(registry(tenantId(92), tenantSchemaName(tenantId(92))))).toBe("none");
    const status = (value: string, version: number): Promise<unknown> => pool.query("UPDATE shared.tenant_registry SET status = $2, status_version = $3 WHERE tenant_id = $1", [tenantId(92), value, version]);
    expect(await violation(status("frozen", 1))).toBe("23514:tenant_registry_status_valid");
    expect(await violation(status("suspended", -1))).toBe("23514:tenant_registry_status_version_nonnegative");
    expect(await violation(status("suspended", 1))).toBe("none");

    const inbox = (consumer: string, eventId: string): Promise<unknown> => pool.query("INSERT INTO shared.inbox (consumer, event_id, event_type, processed_at) VALUES ($1, $2, 'T', $3)", [consumer, eventId, now]);
    expect(await violation(inbox("", "e1"))).toBe("23514:inbox_consumer_length");
    expect(await violation(inbox("c", "x".repeat(256)))).toBe("23514:inbox_event_id_length");
    expect(await violation(inbox("c", "e1"))).toBe("none");
    expect(await violation(inbox("c", "e1"))).toBe("23505:inbox_pkey");

    expect(await violation(pool.query("INSERT INTO shared.market_directory (market_id, tenant_id, created_at) VALUES ($1, $2, $3)", [marketId(1), tenantId(91), now]))).toBe("23503:market_directory_tenant_id_fkey");
    expect(await violation(pool.query("INSERT INTO shared.withdrawal_directory (withdrawal_id, tenant_id, created_at) VALUES ($1, $2, $3)", [marketId(1), tenantId(91), now]))).toBe(
      "23503:withdrawal_directory_tenant_id_fkey",
    );
    const parked = (sequence: number, deliveries: number): Promise<unknown> =>
      pool.query("INSERT INTO shared.parked_events (consumer, stream_sequence, subject, payload, reason, deliveries, parked_at) VALUES ('c', $1, 's', 'p', 'r', $2, $3)", [sequence, deliveries, now]);
    expect(await violation(parked(0, 1))).toBe("23514:parked_events_stream_sequence_positive");
    expect(await violation(parked(1, 0))).toBe("23514:parked_events_deliveries_positive");
  });

  it("refuse a file that was changed after it was applied and leave no lock behind", async () => {
    await runMigrations(pool, logger);
    const folders = await foldersWith("changed");
    await writeFile(join(fileURLToPath(folders.shared), "001_init.sql"), "-- edited after it was applied\nSELECT 1;\n");

    await expect(runMigrations(pool, logger, { folders })).rejects.toThrow("Migration 001_init.sql of schema shared was changed after it was applied");

    // The session lock is gone: another session takes it at once.
    const probe = await pool.query<{ got: boolean }>("SELECT pg_try_advisory_lock(737001) AS got");
    expect(probe.rows[0]?.got).toBe(true);
    await pool.query("SELECT pg_advisory_unlock_all()");
  });

  it("let several instances start at once: one applies the files, the others find nothing to do", async () => {
    const other = createPool(container.getConnectionUri(), 4, logger);
    try {
      const reports = await Promise.all([runMigrations(pool, logger), runMigrations(other, logger), runMigrations(pool, logger)]);
      expect(reports.flatMap((report) => report.shared)).toEqual([]);
      expect(reports.map((report) => report.tenants)).toEqual([{}, {}, {}]);
    } finally {
      await other.end();
    }
  });
});

describe("tenant migrations", () => {
  it("give two tenants the same tables, keep their rows apart and apply nothing on a rerun", async () => {
    await runMigrations(pool, logger);
    const [a, b] = [tenantId(1), tenantId(2)];
    await tenantStore(a);
    await tenantStore(b);

    const expected = ["accounts", "bot_orders", "idempotency_keys", "ledger_events", "market_state", "positions", "schema_migrations"];
    expect(await tablesOf(tenantSchemaName(a))).toEqual(expected);
    expect(await tablesOf(tenantSchemaName(b))).toEqual(expected);
    expect(await columnsOf(tenantSchemaName(a), "ledger_events")).toEqual(["position", "stream_id", "version", "type", "business_key", "data", "meta", "recorded_at"]);

    await append(await tenantStore(a), userStreamId("u1"), 0, [granted("g-1")]);
    expect((await (await tenantStore(b)).repositories.ledger.readAll(0, 10))).toEqual([]);
    expect(await store.repositories.tenants.list()).toEqual(expect.arrayContaining([a, b]));

    const report = await runMigrations(pool, logger);
    expect(report.tenants).toEqual({});
  });

  it("apply a new file to every registered schema at startup, in the order of the numbers, and refuse a changed one", async () => {
    await runMigrations(pool, logger);
    const tenant = tenantId(3);
    await tenantStore(tenant);
    // 1000 follows 999 by number; in a text sort it would come first and find no column to fill.
    const folders = await foldersWith("later", {
      "999_extra_column.sql": "ALTER TABLE accounts ADD COLUMN note text;",
      "1000_fill_column.sql": "UPDATE accounts SET note = 'filled'; CREATE INDEX accounts_note_idx ON accounts (note);",
    });

    const report = await runMigrations(pool, logger, { folders });
    expect(report.shared).toEqual([]);
    expect(report.tenants[tenantSchemaName(tenant)]).toEqual(["999_extra_column.sql", "1000_fill_column.sql"]);
    expect(await columnsOf(tenantSchemaName(tenant), "accounts")).toContain("note");
    expect(await runMigrations(pool, logger, { folders })).toEqual({ shared: [], tenants: {} });

    await writeFile(join(fileURLToPath(folders.tenant), "999_extra_column.sql"), "ALTER TABLE accounts ADD COLUMN note text; -- edited");
    await expect(runMigrations(pool, logger, { folders })).rejects.toThrow(/^Migration 999_extra_column\.sql of schema tenant_[0-9a-f]{32} was changed after it was applied$/);
  });

  it("bring a registered schema up to date when a process first uses it, once per process", async () => {
    await runMigrations(pool, logger);
    const tenant = tenantId(4);
    await tenantStore(tenant);
    const folders = await foldersWith("first-use", { "900_marker.sql": "CREATE TABLE first_use_marker (id integer PRIMARY KEY);" });
    expect(await tablesOf(tenantSchemaName(tenant))).not.toContain("first_use_marker");

    // A process started with the newer files; its own migration at start only covered the tenants known then.
    const newer = new PostgresStore(pool, logger, folders);
    expect(await newer.forTenant(tenant)).not.toBeNull();
    expect(await tablesOf(tenantSchemaName(tenant))).toContain("first_use_marker");

    expect(await upgradeTenantSchema(pool, tenant, logger, folders)).toEqual([]);
    expect(await newer.forTenant("00000000-0000-7000-8000-00000000ffff")).toBeNull();
  });

  it("do not wait for the migration lock on first use when nothing is missing", async () => {
    await runMigrations(pool, logger);
    const tenant = tenantId(8);
    await tenantStore(tenant);

    // Another Pod is migrating.
    const other = await pool.connect();
    try {
      await other.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
      const found = await Promise.race([new PostgresStore(pool, logger).forTenant(tenant), sleep(5000).then(() => "still waiting")]);
      expect(found).toMatchObject({ tenantId: tenant });
    } finally {
      await other.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]);
      other.release();
    }
  });

  it("leave a registered tenant without its schema alone, say so, and still migrate the others", async () => {
    await runMigrations(pool, logger);
    const [gone, other] = [tenantId(80), tenantId(81)];
    await tenantStore(gone);
    await tenantStore(other);
    await pool.query(`DROP SCHEMA ${tenantSchemaIdentifier(gone)} CASCADE`);
    const folders = await foldersWith("gone", { "900_after_loss.sql": "CREATE TABLE after_loss (id integer PRIMARY KEY);" });

    const report = await runMigrations(pool, logger, { folders });

    expect(report.tenants[tenantSchemaName(other)]).toEqual(["900_after_loss.sql"]);
    expect(await tablesOf(tenantSchemaName(gone))).toEqual([]);
    expect(logger.lines).toContainEqual(expect.objectContaining({ level: "error", fields: { schema: tenantSchemaName(gone), needsPerson: true } }));
  });

  it("provision a tenant once when many requests name it at the same time", async () => {
    await runMigrations(pool, logger);
    const tenant = tenantId(5);
    const stores = await Promise.all(Array.from({ length: 8 }, () => store.ensureTenant(tenant, now)));
    expect(stores.map((s) => s.tenantId)).toEqual(Array.from({ length: 8 }, () => tenant));
    const rows = await pool.query("SELECT 1 FROM shared.tenant_registry WHERE tenant_id = $1", [tenant]);
    expect(rows.rowCount).toBe(1);
    const applied = await pool.query("SELECT version FROM " + tenantSchemaIdentifier(tenant) + ".schema_migrations ORDER BY version");
    expect(applied.rows).toEqual([{ version: "001_init.sql" }, { version: "002_invalid_outcome.sql" }, { version: "003_sales.sql" }, { version: "004_trades_index.sql" }]);
  });

  it("leave no schema and no registration behind when the provisioning transaction fails", async () => {
    await runMigrations(pool, logger);
    const tenant = tenantId(6);

    await expect(
      store.transaction(async (r) => {
        await r.tenants.provision(tenant, now);
        throw new Error("the event could not be stored");
      }),
    ).rejects.toThrow("the event could not be stored");

    expect(await store.repositories.tenants.isRegistered(tenant)).toBe(false);
    expect(await tablesOf(tenantSchemaName(tenant))).toEqual([]);
    await expect(store.repositories.tenants.provision(tenant, now)).rejects.toThrow("inside a transaction only");
  });
});

describe("a migration that needs a table in use", () => {
  it("gives up after the lock timeout instead of holding up the queries behind it, and applies at the next run", async () => {
    await runMigrations(pool, logger);
    const tenant = tenantId(7);
    await tenantStore(tenant);
    const schema = tenantSchemaName(tenant);
    const accounts = `${tenantSchemaIdentifier(tenant)}.accounts`;
    const folders = await foldersWith("locked", { "900_add_remark.sql": "ALTER TABLE accounts ADD COLUMN remark text;" });

    // The version that still serves is in the middle of a transaction that has read the table.
    const busy = await pool.connect();
    try {
      await busy.query("BEGIN");
      await busy.query(`SELECT count(*) FROM ${accounts}`);

      await expect(runMigrations(pool, logger, { folders })).rejects.toThrow(/^Migration 900_add_remark\.sql of schema tenant_[0-9a-f]{32} did not get a lock within 2000 ms/);
      expect(await columnsOf(schema, "accounts")).not.toContain("remark");
      // Nothing waits for the table any more, so a new query is answered while that transaction is still open.
      expect((await pool.query(`SELECT count(*) FROM ${accounts}`)).rowCount).toBe(1);
      await busy.query("COMMIT");
    } finally {
      busy.release();
    }

    expect((await runMigrations(pool, logger, { folders })).tenants[schema]).toEqual(["900_add_remark.sql"]);
  });
});

// --- Limits ---

describe("the limits of the pool", () => {
  const LIMIT_MS = 300;
  let limited: pg.Pool;
  beforeAll(() => {
    limited = createPool(container.getConnectionUri(), 1, logger);
    Object.assign(limited.options, { statement_timeout: LIMIT_MS, query_timeout: LIMIT_MS + 1000 });
  });
  afterAll(() => limited?.end());

  it("end a statement that waits for somebody else's row lock, and the connection goes on", async () => {
    await runMigrations(pool, logger);
    const tenant = tenantId(82);
    const first = await tenantStore(tenant);
    const waiting = await new PostgresStore(limited, logger).forTenant(tenant);
    await first.transaction((r) => r.accounts.save({ ...emptyUserAccount("limited"), version: 1 }, now));

    const failure = await first.transaction(async (r) => {
      await r.accounts.load(userStreamId("limited"), { lock: true });
      return waiting?.transaction((other) => other.accounts.load(userStreamId("limited"), { lock: true })).catch((error: unknown) => error);
    });

    expect(failure).toMatchObject({ code: "57014" });
    expect(databaseUnavailable(failure)).toBe(true);
    expect(await waiting?.transaction((r) => r.accounts.load(userStreamId("limited"), { lock: true }))).not.toBeNull();
  });

  it("do not count for a new tenant's schema while it waits for whoever migrates, and count again afterwards", async () => {
    await runMigrations(pool, logger);
    const other = await pool.connect();
    await other.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
    // Longer than the server's limit and pg's, which is a second more.
    const unlocked = sleep(LIMIT_MS + 1500).then(() => other.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY])).finally(() => other.release());

    await new PostgresStore(limited, logger).ensureTenant(tenantId(83), now);
    await unlocked;

    expect((await limited.query<{ statement_timeout: string }>("SHOW statement_timeout")).rows).toEqual([{ statement_timeout: `${LIMIT_MS}ms` }]);
  });

  it("do not cut off a long migration, not even one on a tenant's first use", async () => {
    await runMigrations(pool, logger);
    const tenant = tenantId(84);
    await tenantStore(tenant);
    const slow = await foldersWith("slow", { "900_slow.sql": `SELECT pg_sleep(${(LIMIT_MS + 1200) / 1000});` });

    expect(await upgradeTenantSchema(limited, tenant, logger, slow)).toEqual(["900_slow.sql"]);
  });

  it("leave a purge room for any number of rows, since it goes in batches", async () => {
    await runMigrations(pool, logger);
    const old = PURGE_BATCH + 1;
    const long = new Date(now.getTime() - 90 * 86_400_000);
    await pool.query("INSERT INTO shared.inbox (consumer, event_id, event_type, processed_at) SELECT 'many', n::text, 't', $2 FROM generate_series(1, $1::int) AS n", [old, long]);
    await pool.query("INSERT INTO shared.inbox (consumer, event_id, event_type, processed_at) VALUES ('many', 'newer', 't', $1)", [now]);

    expect(await store.repositories.inbox.purge(new Date(now.getTime() - 86_400_000))).toBeGreaterThanOrEqual(old);
    expect((await pool.query("SELECT event_id FROM shared.inbox WHERE consumer = 'many'")).rows).toEqual([{ event_id: "newer" }]);
  });
});

// --- Connections ---

describe("connection failures", () => {
  it("survive a dropped idle connection: the pool logs it and the next query connects again", async () => {
    await runMigrations(pool, logger);
    await pool.query("SELECT 1");
    await pool.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND datname = current_database() AND state = 'idle'");
    await sleep(500);

    expect(logger.messages("warn")).toContain("An idle database connection failed");
    expect(await store.ping()).toBeUndefined();
  });

  it("report a connection that dies in a transaction as a failure, destroy it and keep serving", async () => {
    await runMigrations(pool, logger);
    const tenant = await tenantStore(tenantId(7));
    const dies = tenant.transaction(async (r) => {
      await r.ledger.append({ streamId: userStreamId("u-drop"), expectedVersion: 0, events: [granted("g-drop")], meta, recordedAt: now });
      await pool.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND datname = current_database() AND state = 'idle in transaction'");
      await sleep(200);
      await r.accounts.all();
    });
    await expect(dies).rejects.toThrow(/terminat|Connection/i);

    // Nothing of the failed transaction exists, and the pool still hands out working connections.
    expect(await tenant.repositories.ledger.readAll(0, 10)).toEqual([]);
    await append(tenant, userStreamId("u-drop"), 0, [granted("g-drop")]);
    expect((await tenant.repositories.ledger.readAll(0, 10)).map((event) => event.businessKey)).toEqual(["g-drop"]);
  });
});

// --- The ledger table ---

describe("the ledger table", () => {
  const insert = (tenant: string, fields: Partial<Record<"stream_id" | "version" | "type" | "business_key" | "data" | "meta", unknown>> = {}): Promise<string> => {
    const row = { stream_id: "account:u1", version: 1, type: "CreditsGranted", business_key: "k-1", data: { a: 1 }, meta: { correlationId: "c", causationId: "r", actor: "system" }, ...fields };
    return violationIn(
      tenant,
      "INSERT INTO ledger_events (stream_id, version, type, business_key, data, meta, recorded_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7)",
      [row.stream_id, row.version, row.type, row.business_key, JSON.stringify(row.data), JSON.stringify(row.meta), now],
    );
  };

  it("checks the stream id, version, type, business key, data and meta", async () => {
    await runMigrations(pool, logger);
    const tenant = tenantId(10);
    await tenantStore(tenant);
    expect(await insert(tenant, { stream_id: "user:u1" })).toBe("23514:ledger_events_stream_id_format");
    expect(await insert(tenant, { stream_id: "account:" })).toBe("23514:ledger_events_stream_id_format");
    expect(await insert(tenant, { stream_id: "account:bad\u0007id" })).toBe("23514:ledger_events_stream_id_format");
    expect(await insert(tenant, { stream_id: "bot:not-a-uuid", type: "BotFunded" })).toBe("23514:ledger_events_stream_id_format");
    expect(await insert(tenant, { version: 0 })).toBe("23514:ledger_events_version_positive");
    expect(await insert(tenant, { type: "Mystery" })).toBe("23514:ledger_events_type_values");
    expect(await insert(tenant, { business_key: "" })).toBe("23514:ledger_events_business_key_length");
    expect(await insert(tenant, { data: [1] })).toBe("23514:ledger_events_data_object");
    expect(await insert(tenant, { meta: { correlationId: "c" } })).toBe("23514:ledger_events_meta_keys");
    expect(await insert(tenant)).toBe("none");
  });

  it("keeps bot events on bot streams and the other events on user streams", async () => {
    await runMigrations(pool, logger);
    const tenant = tenantId(11);
    await tenantStore(tenant);
    const bot = `bot:${marketId(1)}`;
    expect(await insert(tenant, { stream_id: "account:u1", type: "BotFunded" })).toBe("23514:ledger_events_type_matches_stream");
    expect(await insert(tenant, { stream_id: bot, type: "CreditsGranted" })).toBe("23514:ledger_events_type_matches_stream");
    expect(await insert(tenant, { stream_id: "account:u1", type: "BotVoided" })).toBe("23514:ledger_events_type_matches_stream");
    expect(await insert(tenant, { stream_id: bot, type: "PositionRefunded" })).toBe("23514:ledger_events_type_matches_stream");
    expect(await insert(tenant, { stream_id: bot, type: "BotVoided", business_key: "v-1", version: 3 })).toBe("none");
    expect(await insert(tenant, { stream_id: "account:u3", type: "PositionRefunded", business_key: "r-1" })).toBe("none");
    expect(await insert(tenant, { stream_id: bot, type: "BotFunded", business_key: "b-1" })).toBe("none");
    expect(await insert(tenant, { stream_id: bot, type: "PairsRedeemed", business_key: "p-1", version: 2 })).toBe("none");
    expect(await insert(tenant, { stream_id: "account:u2", type: "PairsRedeemed", business_key: "p-2" })).toBe("none");
    expect(await insert(tenant, { stream_id: bot, type: "SharesSold", business_key: "s-1", version: 4 })).toBe("23514:ledger_events_type_matches_stream");
    expect(await insert(tenant, { stream_id: "account:u4", type: "SharesSold", business_key: "s-2" })).toBe("none");
  });

  it("has two uniques, (stream, version) and (type, business key): the last guard against a double booking", async () => {
    await runMigrations(pool, logger);
    const tenant = tenantId(12);
    await tenantStore(tenant);
    expect(await insert(tenant)).toBe("none");
    expect(await insert(tenant, { business_key: "k-2" })).toBe("23505:ledger_events_stream_version_key");
    expect(await insert(tenant, { stream_id: "account:u2" })).toBe("23505:ledger_events_type_business_key_key");
    expect(await insert(tenant, { stream_id: "account:u2", type: "DepositCredited" })).toBe("none");
  });

  it("refuses UPDATE, DELETE and TRUNCATE with the append-only trigger and still takes INSERT and SELECT", async () => {
    await runMigrations(pool, logger);
    const tenant = tenantId(13);
    await tenantStore(tenant);
    expect(await insert(tenant)).toBe("none");
    expect(await violationIn(tenant, "UPDATE ledger_events SET business_key = 'other'")).toBe("23001:");
    expect(await violationIn(tenant, "DELETE FROM ledger_events")).toBe("23001:");
    expect(await violationIn(tenant, "TRUNCATE ledger_events")).toBe("23001:");
    const rows = await inSchema(tenant, (client) => client.query("SELECT business_key FROM ledger_events"));
    expect(rows.rows).toEqual([{ business_key: "k-1" }]);
    // A row-level trigger has nothing to fire on when no row matches.
    expect(await violationIn(tenant, "UPDATE ledger_events SET business_key = 'x' WHERE false")).toBe("none");
  });
});

// --- The projection tables ---

describe("the projection tables", () => {
  it("accounts: balance not negative, version from 1, the kind and the market belong together, the stream names its owner", async () => {
    await runMigrations(pool, logger);
    const tenant = tenantId(14);
    await tenantStore(tenant);
    const account = (stream: string, kind: string, owner: string | null, market: string | null, balance = 0, version = 1): Promise<string> =>
      violationIn(tenant, "INSERT INTO accounts (stream_id, kind, owner_id, market_id, balance_micro, version, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $7)", [
        stream,
        kind,
        owner,
        market,
        balance,
        version,
        now,
      ]);
    expect(await account("account:u1", "user", "u1", null, -1)).toBe("23514:accounts_balance_not_negative");
    expect(await account("account:u1", "user", "u1", null, 0, 0)).toBe("23514:accounts_version_positive");
    expect(await account("account:u1", "robot", "u1", null)).toBe("23514:accounts_kind_values");
    expect(await account("account:u1", "user", "u1", marketId(1))).toBe("23514:accounts_bot_iff_market");
    expect(await account(`bot:${marketId(1)}`, "bot", "c", null)).toBe("23514:accounts_bot_iff_market");
    expect(await account("account:u1", "user", "u2", null)).toBe("23514:accounts_user_stream_matches_owner");
    expect(await account("account:u1", "user", null, null)).toBe("23514:accounts_user_stream_matches_owner");
    expect(await account(`bot:${marketId(2)}`, "bot", "c", marketId(1))).toBe("23514:accounts_bot_stream_matches_market");
    expect(await account("account:u1", "user", "u1", null, 5)).toBe("none");
    expect(await account("account:u1", "user", "u1", null, 5)).toBe("23505:accounts_pkey");
  });

  it("positions: refer to an account, never negative, never both zero, one row per account and market", async () => {
    await runMigrations(pool, logger);
    const tenant = tenantId(15);
    const t = await tenantStore(tenant);
    await t.transaction((r) => r.accounts.save({ ...emptyUserAccount("u1"), version: 1 }, now));
    const position = (stream: string, yes: number, no: number): Promise<string> =>
      violationIn(tenant, "INSERT INTO positions (stream_id, market_id, yes_micro, no_micro, updated_at) VALUES ($1, $2, $3, $4, $5)", [stream, marketId(1), yes, no, now]);
    expect(await position("account:ghost", 1, 0)).toBe("23503:positions_stream_id_fkey");
    expect(await position("account:u1", -1, 5)).toBe("23514:positions_yes_not_negative");
    expect(await position("account:u1", 5, -1)).toBe("23514:positions_no_not_negative");
    expect(await position("account:u1", 0, 0)).toBe("23514:positions_not_empty");
    expect(await position("account:u1", 0, 5)).toBe("none");
    expect(await position("account:u1", 5, 0)).toBe("23505:positions_pkey");
  });

  it("market_state: status values, an outcome exactly when resolved, settled only when resolved, price grid and lengths", async () => {
    await runMigrations(pool, logger);
    const tenant = tenantId(16);
    await tenantStore(tenant);
    const market = (n: number, fields: Record<string, unknown>): Promise<string> => {
      const row = { status: "open", outcome: null, question: "Q?", starting_price_micro: 500_000, funding_micro: 1000, settled_at: null, trade_sequence: 0, version: 1, ...fields };
      return violationIn(
        tenant,
        `INSERT INTO market_state (market_id, version, status, question, starting_price_micro, funding_micro, outcome, settled_at, trade_sequence, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [marketId(n), row.version, row.status, row.question, row.starting_price_micro, row.funding_micro, row.outcome, row.settled_at, row.trade_sequence, now],
      );
    };
    expect(await market(1, { status: "paused" })).toBe("23514:market_state_status_values");
    expect(await market(2, { outcome: "YES" })).toBe("23514:market_state_outcome_iff_resolved");
    expect(await market(3, { status: "resolved" })).toBe("23514:market_state_outcome_iff_resolved");
    expect(await market(4, { status: "resolved", outcome: "MAYBE" })).toBe("23514:market_state_outcome_values");
    expect(await market(8, { status: "resolved", outcome: "INVALID" })).toBe("none");
    expect(await market(5, { settled_at: now })).toBe("23514:market_state_settled_only_resolved");
    expect(await market(6, { starting_price_micro: 505_000 })).toBe("23514:market_state_starting_price_grid");
    expect(await market(7, { starting_price_micro: 1_000_000 })).toBe("23514:market_state_starting_price_grid");
    expect(await market(8, { question: "" })).toBe("23514:market_state_question_length");
    expect(await market(9, { question: "q".repeat(201) })).toBe("23514:market_state_question_length");
    expect(await market(10, { funding_micro: 0 })).toBe("23514:market_state_funding_positive");
    expect(await market(11, { trade_sequence: -1 })).toBe("23514:market_state_trade_sequence_not_negative");
    expect(await market(12, { version: -1 })).toBe("23514:market_state_version_not_negative");
    expect(await market(13, { status: "resolved", outcome: "NO", settled_at: now })).toBe("none");
    expect(await market(13, {})).toBe("23505:market_state_pkey");
  });

  it("bot_orders: refer to a market copy, a side, the price grid, positive shares and one offer per side and price", async () => {
    await runMigrations(pool, logger);
    const tenant = tenantId(17);
    const t = await tenantStore(tenant);
    await t.transaction((r) => r.marketStates.insert(fundedMarket(marketId(1))));
    const offer = (market: string, side: string, price: number, shares: number): Promise<string> =>
      violationIn(tenant, "INSERT INTO bot_orders (market_id, side, price_micro, shares_micro, priced_on_sequence, placed_at) VALUES ($1, $2, $3, $4, 0, $5)", [market, side, price, shares, now]);
    expect(await offer(marketId(2), "YES", 500_000, 1)).toBe("23503:bot_orders_market_id_fkey");
    expect(await offer(marketId(1), "MAYBE", 500_000, 1)).toBe("23514:bot_orders_side_values");
    expect(await offer(marketId(1), "YES", 500_001, 1)).toBe("23514:bot_orders_price_grid");
    expect(await offer(marketId(1), "YES", 5_000, 1)).toBe("23514:bot_orders_price_grid");
    expect(await offer(marketId(1), "YES", 500_000, 0)).toBe("23514:bot_orders_shares_positive");
    expect(await offer(marketId(1), "YES", 500_000, 7)).toBe("none");
    expect(await offer(marketId(1), "YES", 500_000, 8)).toBe("23505:bot_orders_pkey");
    expect(await offer(marketId(1), "NO", 500_000, 8)).toBe("none");
  });

  it("idempotency_keys: bounded text and one row per scope and key", async () => {
    await runMigrations(pool, logger);
    const tenant = tenantId(18);
    await tenantStore(tenant);
    const key = (scope: string, k: string, hash = "h"): Promise<string> =>
      violationIn(tenant, "INSERT INTO idempotency_keys (scope, key, request_hash, created_at) VALUES ($1, $2, $3, $4)", [scope, k, hash, now]);
    expect(await key("", "k")).toBe("23514:idempotency_keys_scope_length");
    expect(await key("s", "k".repeat(256))).toBe("23514:idempotency_keys_key_length");
    expect(await key("s", "k", "")).toBe("23514:idempotency_keys_request_hash_length");
    expect(await key("s", "k")).toBe("none");
    expect(await key("s", "k")).toBe("23505:idempotency_keys_pkey");
    expect(await key("other", "k")).toBe("none");
  });
});

// --- The ledger repository ---

describe("the ledger repository", () => {
  it("appends behind the expected version, reads back, finds by key and refuses a lost race", async () => {
    await runMigrations(pool, logger);
    const tenant = await tenantStore(tenantId(20));
    const stream = userStreamId("u1");

    const first = await append(tenant, stream, 0, [granted("g-1"), granted("g-2", 2_000_000)]);
    expect(first.map((event) => [event.version, event.businessKey])).toEqual([
      [1, "g-1"],
      [2, "g-2"],
    ]);
    expect(first[1]?.position).toBeGreaterThan(first[0]?.position ?? 0);
    expect(first[0]).toMatchObject({ streamId: stream, meta, recordedAt: now });

    const read = await tenant.repositories.ledger.readStream(stream);
    expect(read.map((event) => event.version)).toEqual([1, 2]);
    expect(read[1]).toMatchObject({ type: "CreditsGranted", data: { grantId: "g-2", amountMicro: 2_000_000 }, recordedAt: now });
    expect((await tenant.repositories.ledger.readStream(stream, { order: "desc", limit: 1 })).map((event) => event.version)).toEqual([2]);
    expect(await tenant.repositories.ledger.readStream(stream, { types: ["DepositCredited"] })).toEqual([]);
    expect((await tenant.repositories.ledger.findByKey("CreditsGranted", "g-1"))?.version).toBe(1);
    expect(await tenant.repositories.ledger.findByKey("CreditsGranted", "unknown")).toBeNull();
    expect(await tenant.repositories.ledger.findByKey("DepositCredited", "g-1")).toBeNull();

    // The stream is at version 2: appending behind 1 or 3 is a lost race, and so is a business key taken elsewhere.
    for (const expected of [1, 3]) {
      await expect(append(tenant, stream, expected, [granted(`g-new-${String(expected)}`)])).rejects.toMatchObject({ name: "LedgerConflict", reason: "version" });
    }
    await expect(append(tenant, userStreamId("u2"), 0, [granted("g-1")])).rejects.toMatchObject({ name: "LedgerConflict", reason: "business_key" });
    expect((await tenant.repositories.ledger.readAll(0, 10)).map((event) => event.businessKey)).toEqual(["g-1", "g-2"]);
  });

  it("pages the whole ledger by position", async () => {
    await runMigrations(pool, logger);
    const tenant = await tenantStore(tenantId(21));
    for (const n of [1, 2, 3]) await append(tenant, userStreamId(`u${String(n)}`), 0, [granted(`page-${String(n)}`)]);
    const all = await tenant.repositories.ledger.readAll(0, 10);
    const [one, two] = [await tenant.repositories.ledger.readAll(0, 2), await tenant.repositories.ledger.readAll(all[1]?.position ?? 0, 2)];
    expect(one.map((event) => event.businessKey)).toEqual(["page-1", "page-2"]);
    expect(two.map((event) => event.businessKey)).toEqual(["page-3"]);
  });

  it("sums what each user paid into a market and got back out of it, for that market only", async () => {
    await runMigrations(pool, logger);
    const tenant = await tenantStore(tenantId(25));
    const bought = (tradeId: string, market: string, costMicro: number): LedgerEvent => ({
      type: "SharesBought",
      data: { tradeId, marketId: market, side: "YES", sharesMicro: costMicro * 2, costMicro, tradeSequence: 1, fills: [] },
    });
    const redeemed = (market: string, pairsMicro: number): LedgerEvent => ({ type: "PairsRedeemed", data: { redemptionId: `redeem-${market}`, marketId: market, pairsMicro } });
    const sold = (tradeId: string, market: string, proceedsMicro: number): LedgerEvent => ({
      type: "SharesSold",
      data: { tradeId, marketId: market, side: "YES", sharesMicro: proceedsMicro * 2, costMicro: proceedsMicro, proceedsMicro, tradeSequence: 2, fills: [] },
    });
    await append(tenant, userStreamId("b"), 0, [granted("g-b"), bought("t-1", marketId(1), 3_000_000), bought("t-2", marketId(1), 2_000_000), bought("t-3", marketId(2), 9_000_000), redeemed(marketId(1), 1_500_000), sold("s-1", marketId(1), 250_000), sold("s-2", marketId(2), 4_000_000)]);
    await append(tenant, userStreamId("A"), 0, [bought("t-4", marketId(1), 7_000_000)]);
    await append(tenant, botStreamId(marketId(1)), 0, [redeemed(marketId(1), 4_000_000)]);

    expect(await tenant.repositories.ledger.marketPayments(marketId(1))).toEqual([
      { streamId: userStreamId("A"), paidMicro: 7_000_000, returnedMicro: 0 },
      { streamId: userStreamId("b"), paidMicro: 5_000_000, returnedMicro: 1_750_000 },
    ]);
    expect(await tenant.repositories.ledger.marketPayments(marketId(3))).toEqual([]);
  });

  it("finds the n-th newest trade of a user and of the organization, and nothing older than asked for", async () => {
    await runMigrations(pool, logger);
    const { repositories } = await tenantStore(tenantId(26));
    const at = (minutes: number): Date => new Date(now.getTime() + minutes * 60_000);
    const trade = (tradeId: string, type: "SharesBought" | "SharesSold"): LedgerEvent =>
      ({ type, data: { tradeId, marketId: marketId(1), side: "YES", sharesMicro: 2, costMicro: 1, proceedsMicro: 1, tradeSequence: 1, fills: [] } }) as LedgerEvent;
    const write = (user: string, version: number, event: LedgerEvent, recordedAt: Date) => repositories.ledger.append({ streamId: userStreamId(user), expectedVersion: version, events: [event], meta, recordedAt });
    await write("a", 0, trade("n-1", "SharesBought"), at(0));
    await write("a", 1, trade("n-2", "SharesSold"), at(10));
    await write("b", 0, trade("n-3", "SharesBought"), at(20));
    await write("a", 2, granted("n-grant"), at(30));

    const newest = (nth: number, user: string | null, since = at(-1)) => repositories.ledger.nthNewestTrade(nth, { streamId: user === null ? null : userStreamId(user), since });
    expect([await newest(1, "a"), await newest(2, "a"), await newest(3, "a")]).toEqual([at(10), at(0), null]);
    expect([await newest(1, null), await newest(3, null), await newest(4, null)]).toEqual([at(20), at(0), null]);
    // A trade exactly that old no longer counts.
    expect([await newest(2, "a", at(0)), await newest(3, null, at(0)), await newest(2, null, at(0))]).toEqual([null, null, at(10)]);
  });

  it("lets exactly one of two racing first appends to a stream win", async () => {
    await runMigrations(pool, logger);
    const tenant = await tenantStore(tenantId(22));
    const settled = await Promise.allSettled([1, 2, 3, 4].map((n) => append(tenant, userStreamId("racer"), 0, [granted(`race-${String(n)}`)])));
    expect(settled.filter((entry) => entry.status === "fulfilled")).toHaveLength(1);
    for (const entry of settled) if (entry.status === "rejected") expect(entry.reason).toBeInstanceOf(LedgerConflict);
    expect(await tenant.repositories.ledger.readStream(userStreamId("racer"))).toHaveLength(1);
  });

  it("rolls the ledger and the outbox back together", async () => {
    await runMigrations(pool, logger);
    const tenant = await tenantStore(tenantId(23));
    await expect(
      tenant.transaction(async (r) => {
        await r.ledger.append({ streamId: userStreamId("u1"), expectedVersion: 0, events: [granted("rolled-back")], meta, recordedAt: now });
        await r.outbox.add(message("00000000-0000-7000-8000-0000000000a1", 1, "rolled-back"));
        throw new Error("abort");
      }),
    ).rejects.toThrow("abort");
    expect(await tenant.repositories.ledger.readAll(0, 10)).toEqual([]);
    expect((await pool.query("SELECT 1 FROM shared.outbox WHERE aggregate_id = 'rolled-back'")).rowCount).toBe(0);
  });

  it("turns a deadlock that the database resolves into a LedgerConflict, to be decided again", async () => {
    await runMigrations(pool, logger);
    const tenant = await tenantStore(tenantId(24));
    const [a, b] = [userStreamId("dead-a"), userStreamId("dead-b")];
    await tenant.transaction(async (r) => {
      await r.accounts.save({ ...emptyUserAccount("dead-a"), version: 1 }, now);
      await r.accounts.save({ ...emptyUserAccount("dead-b"), version: 1 }, now);
    });

    let bothHold!: () => void;
    const held = new Promise<void>((resolve) => (bothHold = resolve));
    let holding = 0;
    const lockInOrder = (first: string, second: string) =>
      tenant.transaction(async (r) => {
        await r.accounts.load(first, { lock: true });
        holding += 1;
        if (holding === 2) bothHold();
        await held;
        await r.accounts.load(second, { lock: true });
      });

    const settled = await Promise.allSettled([lockInOrder(a, b), lockInOrder(b, a)]);
    const failed = settled.filter((entry) => entry.status === "rejected");
    expect(settled.filter((entry) => entry.status === "fulfilled")).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect((failed[0] as PromiseRejectedResult).reason).toBeInstanceOf(LedgerConflict);
  });
});

// --- Accounts, market copies and the bot's offers ---

describe("the account repository", () => {
  const holding = (yesMicro: number, noMicro: number) => ({ yesMicro, noMicro });

  it("saves and loads balance, owner, version and the absolute positions, and drops a position that is empty", async () => {
    await runMigrations(pool, logger);
    const tenant = await tenantStore(tenantId(30));
    const account: AccountState = { ...emptyUserAccount("u1"), version: 3, balanceMicro: 7_000_000, positions: { [marketId(1)]: holding(5, 0), [marketId(2)]: holding(0, 9) } };
    await tenant.transaction((r) => r.accounts.save(account, now));

    expect(await tenant.repositories.accounts.load(userStreamId("u1"))).toEqual(account);
    expect(await tenant.repositories.accounts.load(userStreamId("nobody"))).toBeNull();
    expect((await tenant.repositories.accounts.load(userStreamId("u1"), { marketIds: [marketId(2)] }))?.positions).toEqual({ [marketId(2)]: holding(0, 9) });
    expect((await tenant.repositories.accounts.load(userStreamId("u1"), { marketIds: [] }))?.positions).toEqual({});
    expect((await tenant.repositories.accounts.load(userStreamId("u1"), { marketIds: ["not-a-uuid"] }))?.positions).toEqual({});

    await tenant.transaction((r) => r.accounts.save({ ...account, version: 4, balanceMicro: 1, positions: { [marketId(1)]: holding(0, 0), [marketId(2)]: holding(1, 9) } }, now));
    expect(await tenant.repositories.accounts.load(userStreamId("u1"))).toMatchObject({ version: 4, balanceMicro: 1, positions: { [marketId(2)]: holding(1, 9) } });
  });

  it("refuses a value past the safe integers instead of rounding it", async () => {
    await runMigrations(pool, logger);
    const tenant = await tenantStore(tenantId(31));
    await inSchema(tenantId(31), (client) =>
      client.query("INSERT INTO accounts (stream_id, kind, owner_id, balance_micro, version, created_at, updated_at) VALUES ('account:big', 'user', 'big', 9007199254740993, 1, $1, $1)", [now]),
    );
    await expect(tenant.repositories.accounts.load("account:big")).rejects.toThrow("balance_micro is not a safe integer: 9007199254740993");
  });

  it("keeps the bot account of a market apart: its owner, the accounts of an owner, all of them, and clear", async () => {
    await runMigrations(pool, logger);
    const tenant = await tenantStore(tenantId(32));
    const bot = { ...emptyBotAccount(marketId(1), "creator-1"), version: 1, balanceMicro: 4, positions: { [marketId(1)]: holding(10, 10) } };
    await tenant.transaction(async (r) => {
      await r.accounts.save({ ...emptyUserAccount("creator-1"), version: 1 }, now);
      await r.accounts.save(bot, now);
    });

    expect(await tenant.repositories.accounts.load(botStreamId(marketId(1)))).toEqual(bot);
    expect((await tenant.repositories.accounts.botAccountsOwnedBy("creator-1")).map((a) => a.streamId)).toEqual([botStreamId(marketId(1))]);
    expect(await tenant.repositories.accounts.botAccountsOwnedBy("someone")).toEqual([]);
    expect((await tenant.repositories.accounts.all()).map((a) => a.streamId)).toEqual([userStreamId("creator-1"), botStreamId(marketId(1))]);

    await tenant.transaction((r) => r.accounts.clear());
    expect(await tenant.repositories.accounts.all()).toEqual([]);
  });

  it("holdersOf: users with a position in the market, never the bot, the named users whether they hold or not, each once, by stream id", async () => {
    await runMigrations(pool, logger);
    const tenant = await tenantStore(tenantId(33));
    const m = marketId(1);
    await tenant.transaction(async (r) => {
      for (const [user, yes, no] of [["carol", 3, 0], ["alice", 0, 2], ["bob", 1, 1]] as const) {
        await r.accounts.save({ ...emptyUserAccount(user), version: 1, positions: { [m]: holding(yes, no) } }, now);
      }
      await r.accounts.save({ ...emptyUserAccount("dave"), version: 1, positions: { [marketId(2)]: holding(5, 5) } }, now);
      await r.accounts.save({ ...emptyUserAccount("creator"), version: 1 }, now);
      await r.accounts.save({ ...emptyBotAccount(m, "creator"), version: 1, positions: { [m]: holding(9, 9) } }, now);
    });

    const holders = await tenant.repositories.accounts.holdersOf(m, { alsoStreamIds: [userStreamId("creator"), userStreamId("alice"), userStreamId("ghost")] });
    expect(holders.map((a) => a.streamId)).toEqual(["account:alice", "account:bob", "account:carol", "account:creator"]);
    expect(holders.map((a) => a.positions)).toEqual([{ [m]: holding(0, 2) }, { [m]: holding(1, 1) }, { [m]: holding(3, 0) }, {}]);
    expect(await tenant.repositories.accounts.holdersOf("nope")).toEqual([]);
  });

  it("holds the rows it locks: a second transaction waits for the first one to end", async () => {
    await runMigrations(pool, logger);
    const tenant = await tenantStore(tenantId(34));
    const m = marketId(1);
    await tenant.transaction((r) => r.accounts.save({ ...emptyUserAccount("u1"), version: 1, positions: { [m]: holding(1, 0) } }, now));

    for (const lockWith of [(r: Parameters<Parameters<typeof tenant.transaction>[0]>[0]) => r.accounts.load(userStreamId("u1"), { lock: true }), (r: Parameters<Parameters<typeof tenant.transaction>[0]>[0]) => r.accounts.holdersOf(m, { lock: true })]) {
      const order: string[] = [];
      const first = tenant.transaction(async (r) => {
        await lockWith(r);
        order.push("first holds");
        await sleep(400);
        order.push("first ends");
      });
      await sleep(100);
      const second = tenant.transaction(async (r) => {
        await lockWith(r);
        order.push("second holds");
      });
      await Promise.all([first, second]);
      expect(order).toEqual(["first holds", "first ends", "second holds"]);
    }
  });
});

describe("the market and order book repositories", () => {
  it("inserts once, finds with and without a lock, updates, lists by status and id, and finds many", async () => {
    await runMigrations(pool, logger);
    const tenant = await tenantStore(tenantId(35));
    const [m1, m2, m3] = [marketId(1), marketId(2), marketId(3)];
    const repos = tenant.repositories.marketStates;

    expect(await tenant.transaction((r) => r.marketStates.insert(fundedMarket(m2)))).toBe(true);
    expect(await tenant.transaction((r) => r.marketStates.insert(fundedMarket(m2)))).toBe(false);
    await tenant.transaction(async (r) => {
      await r.marketStates.insert(fundedMarket(m1));
      await r.marketStates.insert({ ...fundedMarket(m3), status: "closed", version: 2, closedAt: now });
    });

    expect(await repos.find(m2)).toEqual(fundedMarket(m2));
    expect(await tenant.transaction((r) => r.marketStates.find(m2, { lock: true }))).toEqual(fundedMarket(m2));
    expect(await repos.find(marketId(99))).toBeNull();
    expect(await repos.find("not-a-uuid")).toBeNull();

    const changed: MarketState = { ...fundedMarket(m2), tradeSequence: 5, status: "resolved", outcome: "NO", resolvedAt: now, settledAt: now, payoutTotalMicro: 10, returnedMicro: 20, version: 3 };
    await tenant.transaction((r) => r.marketStates.update(changed));
    expect(await repos.find(m2)).toEqual(changed);
    await expect(tenant.transaction((r) => r.marketStates.update(fundedMarket(marketId(98))))).rejects.toThrow(`Market ${marketId(98)} has no market_state row to update`);

    expect((await repos.listByStatus("open", { limit: 10, afterId: null })).map((m) => m.marketId)).toEqual([m1]);
    expect((await repos.listByStatus("closed", { limit: 10, afterId: m1 })).map((m) => m.marketId)).toEqual([m3]);
    expect(await repos.listByStatus("closed", { limit: 10, afterId: m3 })).toEqual([]);
    expect(await repos.listByStatus("closed", { limit: 10, afterId: "x" })).toEqual([]);
    expect((await repos.findMany([m3, m1, marketId(97), "junk"])).map((m) => m.marketId)).toEqual([m1, m3]);
    expect(await repos.findMany([])).toEqual([]);
  });

  it("replaces the whole book, reads YES before NO and the cheapest first, and clears it", async () => {
    await runMigrations(pool, logger);
    const tenant = await tenantStore(tenantId(36));
    const m = marketId(1);
    await tenant.transaction((r) => r.marketStates.insert(fundedMarket(m)));
    expect(await tenant.repositories.botOrders.get(m)).toEqual({ marketId: m, offers: [], pricedOnSequence: null, placedAt: null });
    expect((await tenant.repositories.botOrders.get("junk")).offers).toEqual([]);

    const offers: Offer[] = [
      { side: "NO", priceMicro: 600_000, sharesMicro: 3 },
      { side: "YES", priceMicro: 450_000, sharesMicro: 2 },
      { side: "YES", priceMicro: 400_000, sharesMicro: 1 },
    ];
    await tenant.transaction((r) => r.botOrders.replace(m, offers, 4, now));
    expect(await tenant.repositories.botOrders.get(m)).toEqual({
      marketId: m,
      offers: [
        { side: "YES", priceMicro: 400_000, sharesMicro: 1 },
        { side: "YES", priceMicro: 450_000, sharesMicro: 2 },
        { side: "NO", priceMicro: 600_000, sharesMicro: 3 },
      ],
      pricedOnSequence: 4,
      placedAt: now,
    });

    await tenant.transaction((r) => r.botOrders.replace(m, [{ side: "NO", priceMicro: 550_000, sharesMicro: 9 }], null, now));
    expect((await tenant.repositories.botOrders.get(m)).offers).toEqual([{ side: "NO", priceMicro: 550_000, sharesMicro: 9 }]);
    await tenant.transaction((r) => r.botOrders.replace(m, [], 1, now));
    expect((await tenant.repositories.botOrders.get(m)).placedAt).toBeNull();

    await tenant.transaction(async (r) => {
      await r.botOrders.replace(m, offers, 2, now);
      await r.botOrders.clear(m);
    });
    expect((await tenant.repositories.botOrders.get(m)).offers).toEqual([]);
  });
});

describe("the idempotency repository", () => {
  const claim = (tenant: TenantStore, key: string, requestHash = "h1", scope = "order:u1") => tenant.transaction((r) => r.idempotency.claim({ scope, key, requestHash, now }));

  it("claims, completes inside the same transaction and answers a repeat with the stored result or a mismatch", async () => {
    await runMigrations(pool, logger);
    const tenant = await tenantStore(tenantId(37));
    await tenant.transaction(async (r) => {
      expect(await r.idempotency.claim({ scope: "order:u1", key: "k1", requestHash: "h1", now })).toEqual({ kind: "claimed" });
      await r.idempotency.complete("order:u1", "k1", { tradeId: "t1" });
    });

    expect(await claim(tenant, "k1")).toEqual({ kind: "replay", result: { tradeId: "t1" }, createdAt: now });
    expect(await claim(tenant, "k1", "other")).toEqual({ kind: "mismatch" });
    expect(await claim(tenant, "k1", "h1", "order:u2")).toEqual({ kind: "claimed" });
  });

  it("leaves no key behind when the transaction rolls back and makes a second claim wait for the first to end", async () => {
    await runMigrations(pool, logger);
    const tenant = await tenantStore(tenantId(38));
    await expect(
      tenant.transaction(async (r) => {
        await r.idempotency.claim({ scope: "order:u1", key: "kr", requestHash: "h", now });
        throw new Error("refused");
      }),
    ).rejects.toThrow("refused");
    expect(await claim(tenant, "kr")).toEqual({ kind: "claimed" });

    // Two transactions race for one key: the second waits, then sees what the first stored.
    const first = tenant.transaction(async (r) => {
      expect(await r.idempotency.claim({ scope: "order:u1", key: "kw", requestHash: "h", now })).toEqual({ kind: "claimed" });
      await sleep(400);
      await r.idempotency.complete("order:u1", "kw", "answer");
    });
    await sleep(100);
    const second = claim(tenant, "kw", "h");
    await first;
    expect(await second).toEqual({ kind: "replay", result: "answer", createdAt: now });
  });

  it("completes a key that was claimed only, and refuses one that is held without an answer", async () => {
    await runMigrations(pool, logger);
    const tenant = await tenantStore(tenantId(39));
    await expect(tenant.transaction((r) => r.idempotency.complete("order:u1", "never-claimed", 1))).rejects.toThrow("order:u1/never-claimed was not claimed");
    // A row without a result, as a writer that was interrupted could leave it.
    await inSchema(tenantId(39), (client) => client.query("INSERT INTO idempotency_keys (scope, key, request_hash, created_at) VALUES ('order:u1', 'dangling', 'h1', $1)", [now]));
    await expect(claim(tenant, "dangling")).rejects.toThrow("is held without an answer");
  });

  it("purges the keys of a scope prefix older than the cut-off, and nothing else", async () => {
    await runMigrations(pool, logger);
    const tenant = await tenantStore(tenantId(40));
    const old = new Date(now.getTime() - 3_600_000);
    await tenant.transaction(async (r) => {
      for (const [scope, key, at] of [["order:u1", "old", old], ["order:u1", "fresh", now], ["funding", "old", old]] as const) {
        await r.idempotency.claim({ scope, key, requestHash: "h", now: at });
        await r.idempotency.complete(scope, key, "done");
      }
    });

    expect(await tenant.transaction((r) => r.idempotency.purge("order:", new Date(now.getTime() - 60_000)))).toBe(1);
    expect(await claim(tenant, "old", "h")).toEqual({ kind: "claimed" });
    expect(await claim(tenant, "fresh", "h")).toMatchObject({ kind: "replay" });
    expect(await claim(tenant, "old", "h", "funding")).toEqual({ kind: "replay", result: "done", createdAt: old });
  });
});

// --- The shared repositories ---

describe("the shared repositories", () => {
  it("outbox: reads in the order of writing whatever created_at says, then marks, fails and purges", async () => {
    await runMigrations(pool, logger);
    await pool.query("DELETE FROM shared.outbox");
    expect(await store.repositories.outbox.oldestWaiting()).toBeNull();
    const ids = [1, 2, 3].map((n) => `00000000-0000-7000-8000-00000000b00${String(n)}`);
    await store.transaction(async (r) => {
      // The newest created_at is written first: the batch follows the order of writing, not the stamped time.
      await r.outbox.add(message(ids[0] as string, 0));
      await r.outbox.add(message(ids[1] as string, 5));
      await r.outbox.add(message(ids[2] as string, 9));
    });

    const batch = await store.repositories.outbox.claimBatch(2);
    expect(batch.map((row) => row.id)).toEqual([ids[0], ids[1]]);
    expect(batch[0]).toMatchObject({ aggregateId: "agg-1", type: "si.chance.trading.TradeExecuted.v1", publishedAt: null, attempts: 0, lastError: null });
    expect(await store.repositories.outbox.oldestWaiting()).toEqual(batch[0]?.createdAt);
    await store.repositories.outbox.markPublished(ids[0] as string, now);
    expect(await store.repositories.outbox.oldestWaiting()).toEqual(batch[1]?.createdAt);
    await store.repositories.outbox.markFailed(ids[1] as string, "x".repeat(3000));

    const next = await store.repositories.outbox.claimBatch(10);
    expect(next.map((row) => row.id)).toEqual([ids[1], ids[2]]);
    expect(next[0]).toMatchObject({ attempts: 1 });
    expect(next[0]?.lastError).toHaveLength(2000);
    expect(next[0]?.payload).toMatchObject({ data: { seq: 5 } });

    expect(await store.repositories.outbox.purgePublished(new Date(now.getTime() + 1000))).toBe(1);
    expect(await store.repositories.outbox.purgePublished(new Date(now.getTime() + 1000))).toBe(0);
  });

  it("relay lock: one holder at a time, on a connection with no transaction open, freed when the work ends or throws", async () => {
    await runMigrations(pool, logger);
    const openTransactions = async (): Promise<number> =>
      (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'")).rows[0]?.n ?? -1;

    const outcome = await store.withRelayLock(async () => {
      expect(await store.withRelayLock(() => Promise.resolve("never runs"))).toBeNull();
      expect(await openTransactions()).toBe(0);
      return "worked";
    });
    expect(outcome).toBe("worked");

    await expect(store.withRelayLock(() => Promise.reject(new Error("publish crashed")))).rejects.toThrow("publish crashed");
    expect(await store.withRelayLock(() => Promise.resolve("free again"))).toBe("free again");
    const held = await pool.query("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = $1", [OUTBOX_RELAY_LOCK_KEY]);
    expect(held.rowCount).toBe(0);
  });

  it("relay: two instances at once publish every row once and in the order of writing; a refusal counts an attempt and frees the lock", async () => {
    await runMigrations(pool, logger);
    await pool.query("DELETE FROM shared.outbox");
    const ids = [1, 2, 3, 4].map((n) => `00000000-0000-7000-8000-00000000c00${String(n)}`);
    for (const [index, id] of ids.entries()) await store.transaction((r) => r.outbox.add(message(id, index)));

    const memory = new MemoryEventPublisher();
    const slow = {
      publish: async (...args: Parameters<MemoryEventPublisher["publish"]>) => {
        await sleep(100);
        return memory.publish(...args);
      },
    };
    const options = { store, publisher: slow, clock: { now: () => now }, logger, pollMs: 5, streamMaxAgeMs: 7 * 86_400_000 };
    const [first, second] = await Promise.all([new OutboxRelay(options).runOnce(), new OutboxRelay(options).runOnce()]);

    expect([first.published, second.published].sort()).toEqual([0, 4]);
    expect(memory.published.map((sent) => sent.messageId)).toEqual(ids);
    expect((await pool.query("SELECT count(*)::int AS n FROM shared.outbox WHERE published_at IS NULL")).rows[0]).toEqual({ n: 0 });

    const later = "00000000-0000-7000-8000-00000000c0ff";
    await store.transaction((r) => r.outbox.add(message(later, 0)));
    memory.failNext = 1;
    const relay = new OutboxRelay({ ...options, publisher: memory });
    expect(await relay.runOnce()).toEqual({ published: 0, failed: true });
    expect((await pool.query("SELECT attempts, last_error FROM shared.outbox WHERE id = $1", [later])).rows[0]).toEqual({ attempts: 1, last_error: "The in-memory publisher was told to fail" });
    expect(await relay.runOnce()).toEqual({ published: 1, failed: false });
  });

  it("relay: two instances that poll one outbox publish every row once and in order, also after one of them is gone", async () => {
    await runMigrations(pool, logger);
    await pool.query("DELETE FROM shared.outbox");
    const ids = Array.from({ length: 40 }, (_, n) => `00000000-0000-7000-8000-00000000d0${n.toString(16).padStart(2, "0")}`);
    const write = async (from: number, to: number): Promise<void> => {
      for (const [index, id] of ids.slice(from, to).entries()) await store.transaction((r) => r.outbox.add(message(id, from + index)));
    };

    const memory = new MemoryEventPublisher();
    const sent = (count: number): Promise<void> => vi.waitFor(() => expect(memory.published.length).toBeGreaterThanOrEqual(count), { timeout: 20_000, interval: 10 });
    const options = { store, publisher: memory, clock: { now: () => now }, logger, pollMs: 5, batchSize: 3, streamMaxAgeMs: 7 * 86_400_000 };
    const relays = [new OutboxRelay(options), new OutboxRelay(options)] as const;
    for (const relay of relays) relay.start();
    try {
      await write(0, 20);
      await sent(10);
      await relays[0].stop();
      await write(20, 40);
      await sent(40);
      // Long enough for a second publish of a row that was not marked.
      await sleep(100);
    } finally {
      await Promise.all(relays.map((relay) => relay.stop()));
    }

    expect(memory.published.map(({ messageId }) => messageId)).toEqual(ids);
    expect((await pool.query("SELECT count(*)::int AS n FROM shared.outbox WHERE published_at IS NULL")).rows[0]).toEqual({ n: 0 });
  });

  it("outbox: finds the rows to purge through an index, not by reading the table", async () => {
    await runMigrations(pool, logger);
    await pool.query(`INSERT INTO shared.outbox (id, aggregate_id, subject, type, payload, created_at, published_at)
      SELECT gen_random_uuid(), 'indexed', 's', 't', '{}', $1, $1 FROM generate_series(1, 5000)`, [now]);
    await pool.query("ANALYZE shared.outbox");

    const plan = await pool.query<{ "QUERY PLAN": string }>("EXPLAIN SELECT ctid FROM shared.outbox WHERE published_at IS NOT NULL AND published_at < $1 LIMIT 1000", [new Date(now.getTime() - 86_400_000)]);

    expect(plan.rows.map((row) => row["QUERY PLAN"]).join("\n")).toContain("outbox_published_idx");
    await pool.query("DELETE FROM shared.outbox WHERE aggregate_id = 'indexed'");
  });

  it("inbox: records an event once per consumer and purges the old entries", async () => {
    await runMigrations(pool, logger);
    const entry = (consumer: string, eventId: string, processedAt = now) => ({ consumer, eventId, eventType: "T", processedAt });
    expect(await store.transaction((r) => r.inbox.record(entry("market-events", "inbox-1")))).toBe(true);
    expect(await store.transaction((r) => r.inbox.record(entry("market-events", "inbox-1")))).toBe(false);
    expect(await store.transaction((r) => r.inbox.record(entry("payment-events", "inbox-1", new Date(now.getTime() - 86_400_000))))).toBe(true);
    expect(await store.transaction((r) => r.inbox.purge(new Date(now.getTime() - 3600_000)))).toBeGreaterThanOrEqual(1);
    expect(await store.transaction((r) => r.inbox.record(entry("payment-events", "inbox-1")))).toBe(true);
  });

  it("parked events: park once, update the same message, refuse another one under its sequence, list oldest first, remove", async () => {
    await runMigrations(pool, logger);
    await pool.query("DELETE FROM shared.parked_events");
    const parked = store.repositories.parkedEvents;
    const entry = (consumer: string, streamSequence: number, seconds: number, payload = `body-${String(streamSequence)}`) => ({
      consumer,
      streamSequence,
      subject: "chance.markets.MarketClosed.t",
      payload,
      reason: "first reason",
      deliveries: 20,
      parkedAt: new Date(now.getTime() + seconds * 1000),
    });
    await parked.park(entry("market-events", 9_000_000_000, 20));
    await parked.park(entry("payment-events", 4, 5));
    await parked.park(entry("market-events", 3, 5));

    expect((await parked.list(null, 10)).map((row) => `${row.consumer}#${String(row.streamSequence)}`)).toEqual(["market-events#3", "payment-events#4", "market-events#9000000000"]);
    expect((await parked.list("market-events", 1)).map((row) => row.streamSequence)).toEqual([3]);

    await parked.park({ ...entry("market-events", 3, 60), reason: "r".repeat(3000), deliveries: 21 });
    const again = (await parked.list("market-events", 10)).find((row) => row.streamSequence === 3);
    expect(again).toMatchObject({ deliveries: 21, payload: "body-3", parkedAt: new Date(now.getTime() + 60_000) });
    expect(again?.reason).toHaveLength(2000);
    await expect(parked.park(entry("market-events", 3, 90, "another body"))).rejects.toThrow("Another event is parked as market-events #3");
    expect((await parked.list("market-events", 10)).find((row) => row.streamSequence === 3)?.payload).toBe("body-3");

    await parked.remove("market-events", 3);
    expect((await parked.list(null, 10)).map((row) => `${row.consumer}#${String(row.streamSequence)}`)).toEqual(["payment-events#4", "market-events#9000000000"]);
  });

  it("directories: the first tenant wins, an unregistered tenant is refused and tenantOf reads the owner", async () => {
    await runMigrations(pool, logger);
    const [a, b] = [tenantId(50), tenantId(51)];
    await tenantStore(a);
    await tenantStore(b);
    const m = marketId(500);
    const w = marketId(501);

    expect(await store.repositories.marketDirectory.tenantOf(m)).toBeNull();
    expect(await store.transaction((r) => r.marketDirectory.register(m, a.toUpperCase(), now))).toBe(a);
    expect(await store.transaction((r) => r.marketDirectory.register(m, b, now))).toBe(a);
    expect(await store.repositories.marketDirectory.tenantOf(m.toUpperCase())).toBe(a);
    expect(await store.repositories.marketDirectory.tenantOf("junk")).toBeNull();

    expect(await store.transaction((r) => r.withdrawalDirectory.register(w, b, now))).toBe(b);
    expect(await store.transaction((r) => r.withdrawalDirectory.register(w, a, now))).toBe(b);
    await expect(store.transaction((r) => r.marketDirectory.register(marketId(502), tenantId(77), now))).rejects.toMatchObject({ code: "23503" });

    // Many registrations at once end in one owner.
    const owners = await Promise.all([a, b, a, b].map((tenant) => store.transaction((r) => r.marketDirectory.register(marketId(503), tenant, now))));
    expect(new Set(owners).size).toBe(1);
  });

  it("registry: moves a tenant to a status only with a higher version, and a repeat or older one changes nothing", async () => {
    await runMigrations(pool, logger);
    const tenant = tenantId(54);
    await tenantStore(tenant);
    const { tenants } = store.repositories;
    expect(await tenants.isSuspended(tenant)).toBe(false);

    expect(await tenants.applyStatus(tenant, "suspended", 2)).toBe(true);
    expect(await tenants.isSuspended(tenant.toUpperCase())).toBe(true);
    expect(await tenants.applyStatus(tenant, "active", 2)).toBe(false);
    expect(await tenants.applyStatus(tenant, "active", 1)).toBe(false);
    expect(await tenants.isSuspended(tenant)).toBe(true);
    expect(await tenants.applyStatus(tenant, "active", 3)).toBe(true);
    expect(await tenants.isSuspended(tenant)).toBe(false);

    const row = await pool.query("SELECT status, status_version FROM shared.tenant_registry WHERE tenant_id = $1", [tenant]);
    expect(row.rows).toEqual([{ status: "active", status_version: 3 }]);
    await expect(tenants.applyStatus(tenantId(55), "suspended", 1)).rejects.toThrow("is not registered");
    expect(await tenants.isSuspended(tenantId(55))).toBeNull();
    expect(await tenants.isSuspended("not-a-tenant")).toBeNull();
  });

  it("ChangeTenantStatus: a suspension that arrives before TenantCreated registers the tenant with its schema, and the later TenantCreated keeps the status", async () => {
    await runMigrations(pool, logger);
    const tenant = tenantId(56);
    const changeStatus = new ChangeTenantStatus({ store, clock: new TestClock(), logger });
    const notice = { eventId: "status-ev-1", eventType: TENANT_SUSPENDED_TYPE, tenantId: tenant, correlationId: null, status: "suspended" as const, statusVersion: 1 };

    expect(await changeStatus.execute(notice)).toBe("applied");
    expect(await changeStatus.execute(notice)).toBe("duplicate");
    expect(await store.forTenant(tenant)).toMatchObject({ suspended: true });
    expect(await store.repositories.tenants.isSuspended(tenant)).toBe(true);

    await new ProvisionTenant({ store, clock: new TestClock(), logger }).execute({ eventId: "created-ev-1", eventType: TENANT_CREATED_TYPE, tenantId: tenant, correlationId: null });
    expect(await store.repositories.tenants.isSuspended(tenant)).toBe(true);
    const inbox = await pool.query("SELECT consumer FROM shared.inbox WHERE event_id = 'status-ev-1'");
    expect(inbox.rows).toEqual([{ consumer: "tenant-status" }]);
  });

  it("registry: knows only valid, provisioned tenants and lists them by id", async () => {
    await runMigrations(pool, logger);
    const tenant = tenantId(52);
    await tenantStore(tenant);
    expect(await store.repositories.tenants.isRegistered(tenant.toUpperCase())).toBe(true);
    expect(await store.repositories.tenants.isRegistered(tenantId(53))).toBe(false);
    expect(await store.repositories.tenants.isRegistered("not-a-tenant")).toBe(false);
    expect(await store.forTenant("not-a-tenant")).toBeNull();
    const listed = await store.repositories.tenants.list();
    expect([...listed].sort()).toEqual(listed);
    await expect(store.ensureTenant("junk", now)).rejects.toThrow();
  });

  it("forgets a tenant that was removed: not ready while it is gone, and its schema brought up to date when it is back", async () => {
    await runMigrations(pool, logger);
    const tenant = tenantId(57);
    const folders = await foldersWith("after-removal", { "901_marker.sql": "CREATE TABLE after_removal_marker (id integer PRIMARY KEY);" });
    const running = new PostgresStore(pool, logger, folders);
    await running.ensureTenant(tenant, now);
    const portfolio = () => new GetPortfolio({ store: running, clock: new TestClock(), logger, ids: { newId: () => "unused" } }).execute({ actor: actor("user-1", "trader", tenant) });
    expect(await portfolio()).toMatchObject({ balanceMicro: 0 });
    await running.repositories.marketDirectory.register(marketId(570), tenant, now);

    await removeTenant(tenant);

    await expect(portfolio()).rejects.toBeInstanceOf(TenantNotReady);

    // A Pod of the version before, without the newest file, sets it up again.
    await tenantStore(tenant);
    expect(await portfolio()).toMatchObject({ balanceMicro: 0 });
    expect(await tablesOf(tenantSchemaName(tenant))).toContain("after_removal_marker");
  });

  it("leaves a removed tenant gone when events that were handled before are read again, of every stream", async () => {
    await runMigrations(pool, logger);
    const tenant = tenantId(58);
    let made = 0;
    const deps = { store, clock: new TestClock(), logger, ids: { newId: () => marketId(5800 + (made += 1)) } };
    const about = (eventId: string, eventType: string) => ({ eventId, eventType, tenantId: tenant, correlationId: null });
    const facts = { marketId: marketId(580), version: 1, question: "Will it rain?", closeTime: new Date(deps.clock.now().getTime() + 86_400_000), startingPriceMicro: 500_000, creatorId: "creator-1", openedAt: deps.clock.now() };
    const deliver = async () => [
      await new ProvisionTenant(deps).execute(about("gone-1", TENANT_CREATED_TYPE)),
      await new RecordMarketEvent(deps).execute({ ...about("gone-2", "market-opened"), kind: "market_opened", facts, fundingAmount: 100 }),
      await new RecordPaymentEvent(deps).execute({ ...about("gone-3", "deposit"), kind: "deposit_succeeded", depositId: marketId(581), userId: "user-1", amount: 5 }),
      await new ChangeTenantStatus(deps).execute({ ...about("gone-4", TENANT_SUSPENDED_TYPE), status: "suspended", statusVersion: 1 }),
    ];
    expect(await deliver()).toEqual(["provisioned", "applied", "credited", "applied"]);
    await removeTenant(tenant);

    expect(await deliver()).toEqual(["duplicate", "duplicate", "duplicate", "duplicate"]);

    expect(await store.forTenant(tenant)).toBeNull();
    expect(await tablesOf(tenantSchemaName(tenant))).toEqual([]);
  });
});
