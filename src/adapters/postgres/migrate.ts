import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import type pg from "pg";
import { quoteIdentifier, tenantSchemaName } from "../../domain/tenant.js";
import type { Logger } from "../../usecases/ports.js";
import { inTransaction, thenUnlock, withClient } from "./connection.js";
import { MissingSchemas } from "./missing-schemas.js";

/**
 * Advisory lock of everything that changes schemas: a startup migration holds it for its whole run and a transaction
 * that provisions a tenant holds it until it ends. The key space is one per database; the outbox relay's lock is the
 * next number.
 */
export const MIGRATION_LOCK_KEY = 737_001;

/**
 * How long a file waits for a lock. While an ALTER TABLE waits for one, every later statement on that table queues
 * behind it, those of the version that still serves included.
 */
export const MIGRATION_LOCK_TIMEOUT_MS = 2000;

/**
 * How long one run waits for another's migration lock, and how long one file may take. Both are far above the limit of an
 * ordinary statement (createPool), so that a long migration is not cut off. The wait ends before the broker delivers
 * TenantCreated a second time (30 s).
 */
export const MIGRATION_LOCK_WAIT_MS = 25_000;
export const MIGRATION_FILE_TIMEOUT_MS = 300_000;

/** PostgreSQL's lock_not_available, which a lock_timeout raises. */
const LOCK_NOT_AVAILABLE = "55P03";

/** A file gave up waiting for a table; the same run can succeed a moment later, so it counts as unavailable (unavailable.ts). */
export class MigrationLockTimeout extends Error {
  readonly code = LOCK_NOT_AVAILABLE;
}

const MIGRATION_FILE = /^(\d{3,})_[a-z0-9_]+\.sql$/;

export type MigrationFolders = {
  /** Files for the schema `shared`; they name their tables `shared.<table>`. */
  shared: URL;
  /** Files for a tenant schema. It is the whole search path while they run, so they qualify nothing. */
  tenant: URL;
};

/** Next to src/ in a checkout and next to dist/ in the image. */
export const MIGRATIONS_DIRS: MigrationFolders = {
  shared: new URL("../../../migrations/shared/", import.meta.url),
  tenant: new URL("../../../migrations/tenant/", import.meta.url),
};

/** A pool, or a connection that may already be inside a transaction. */
type Db = Pick<pg.PoolClient, "query">;

type MigrationFile = { version: string; sql: string; checksum: string };

/** What a run may do differently: other scripts, an end before the last tenant, a report that several runs share. */
export type MigrationOptions = { folders?: MigrationFolders; signal?: AbortSignal; missing?: MissingSchemas };

type MigrationReport = {
  /** Files this run applied to `shared`. */
  shared: string[];
  /** Files this run applied, by tenant schema; schemas that were up to date are left out. */
  tenants: Record<string, string[]>;
};

/** File names ordered by their number, so `1000_x.sql` follows `999_x.sql` (a text sort would not). */
export function migrationOrder(names: readonly string[]): string[] {
  const numberOf = (name: string): bigint => BigInt(name.slice(0, name.indexOf("_")));
  return [...names].sort((a, b) => {
    const [x, y] = [numberOf(a), numberOf(b)];
    if (x !== y) return x < y ? -1 : 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

/** The migration files of a folder, in the order they run. */
export async function readMigrationFiles(folder: URL): Promise<MigrationFile[]> {
  const names = migrationOrder((await readdir(folder)).filter((name) => MIGRATION_FILE.test(name)));
  return Promise.all(
    names.map(async (version) => {
      const sql = await readFile(new URL(version, folder), "utf8");
      return { version, sql, checksum: createHash("sha256").update(sql).digest("hex") };
    }),
  );
}

/**
 * One statement with a limit of its own instead of the pool's, which is set twice: in the server and, a second longer, in
 * pg. The server's stays with the transaction, or with the session when none is open, until it is put back here.
 */
async function withLimit(db: Db, limitMs: number, statement: { text: string; values?: unknown[] }): Promise<void> {
  // Outside a transaction SET LOCAL would do nothing.
  await db.query(`SET statement_timeout = ${limitMs}`);
  await db.query({ ...statement, query_timeout: limitMs + 1000 } as pg.QueryConfig);
  await db.query("SET statement_timeout TO DEFAULT");
}

/** The schema to migrate, and whether it is made when it is not there. */
type Target = { schema: string; kind: "shared" | "tenant"; create: boolean };

/**
 * Brings one schema up to date inside the caller's open transaction: with `create` it makes the schema and its migration
 * table where they are missing, then it runs the files that table does not list, in order. A file whose checksum differs from the recorded one stops the run,
 * because an applied file is never edited; the change belongs in a new one. The lock timeout stays in the transaction
 * from the first file that runs. Returns the versions applied.
 */
async function migrateSchema(db: Db, { schema, kind, create }: Target, files: readonly MigrationFile[], logger: Logger): Promise<string[]> {
  const history = `${quoteIdentifier(schema)}.schema_migrations`;
  if (create) {
    await db.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdentifier(schema)}`);
    await db.query(`CREATE TABLE IF NOT EXISTS ${history} (
      version    text        PRIMARY KEY,
      checksum   text        NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
  }
  const recorded = new Map((await db.query<{ version: string; checksum: string }>(`SELECT version, checksum FROM ${history}`)).rows.map((row) => [row.version, row.checksum]));

  const applied: string[] = [];
  for (const file of files) {
    const known = recorded.get(file.version);
    if (known === file.checksum) continue;
    if (known !== undefined) throw new Error(`Migration ${file.version} of schema ${schema} was changed after it was applied`);

    // In milliseconds, and for this transaction only: the wait for the migration lock has a limit of its own.
    await db.query(`SET LOCAL lock_timeout = ${MIGRATION_LOCK_TIMEOUT_MS}`);
    try {
      if (kind === "tenant") {
        // The setting lasts until the transaction ends; the caller's later statements get their own path back, not a
        // path left over from here. After a failure the transaction is dead anyway.
        const before = (await db.query<{ path: string }>("SELECT current_setting('search_path') AS path")).rows[0]?.path ?? "";
        await db.query("SELECT set_config('search_path', $1, true)", [quoteIdentifier(schema)]);
        await withLimit(db, MIGRATION_FILE_TIMEOUT_MS, { text: file.sql });
        await db.query("SELECT set_config('search_path', $1, true)", [before]);
      } else {
        await withLimit(db, MIGRATION_FILE_TIMEOUT_MS, { text: file.sql });
      }
    } catch (error) {
      if ((error as { code?: unknown }).code !== LOCK_NOT_AVAILABLE) throw error;
      throw new MigrationLockTimeout(
        `Migration ${file.version} of schema ${schema} did not get a lock within ${MIGRATION_LOCK_TIMEOUT_MS} ms, because another transaction holds it; nothing of it was kept`,
        { cause: error },
      );
    }
    await db.query(`INSERT INTO ${history} (version, checksum) VALUES ($1, $2)`, [file.version, file.checksum]);
    logger.info({ migration: file.version, schema }, "Applied a migration");
    applied.push(file.version);
  }
  return applied;
}

/** Takes the migration lock for the rest of the open transaction. */
const waitForMigrationLock = (db: Db): Promise<void> => withLimit(db, MIGRATION_LOCK_WAIT_MS, { text: "SELECT pg_advisory_xact_lock($1)", values: [MIGRATION_LOCK_KEY] });

/** Whether the migration table of a registered tenant's schema lists every file as it is. Takes no lock. */
async function hasEveryFile(db: Db, schema: string, files: readonly MigrationFile[]): Promise<boolean> {
  const { rows } = await db.query<{ version: string; checksum: string }>(`SELECT version, checksum FROM ${quoteIdentifier(schema)}.schema_migrations`);
  const recorded = new Map(rows.map((row) => [row.version, row.checksum]));
  return files.every((file) => recorded.get(file.version) === file.checksum);
}

/**
 * At start and a few times after it (schema-recheck.ts): migrates `shared`, then every schema in shared.tenant_registry,
 * holding the migration lock throughout. Instances that start together take turns, and those after the first find
 * nothing left to do. Each schema is one transaction, so a failing file leaves that schema as it was. What fails for one
 * tenant fails the run, but only after all others have had their turn. A registered tenant whose schema is gone is left
 * alone: a new one would look like a tenant without any credits. `missing` reports it, and runs that share it report it
 * once. An aborted `signal` ends the run after the tenant it is at.
 */
export async function runMigrations(
  pool: pg.Pool,
  logger: Logger,
  { folders = MIGRATIONS_DIRS, signal, missing = new MissingSchemas(logger) }: MigrationOptions = {},
): Promise<MigrationReport> {
  const sharedFiles = await readMigrationFiles(folders.shared);
  const tenantFiles = await readMigrationFiles(folders.tenant);
  const report: MigrationReport = { shared: [], tenants: {} };
  const failures: unknown[] = [];
  await withClient(pool, async (client, discard) => {
    try {
      await withLimit(client, MIGRATION_LOCK_WAIT_MS, { text: "SELECT pg_advisory_lock($1)", values: [MIGRATION_LOCK_KEY] });
    } catch (error) {
      // It keeps the longer limit, so it does not go back to the pool.
      discard(error as Error);
      throw error;
    }
    await thenUnlock(client, MIGRATION_LOCK_KEY, discard, async () => {
      report.shared = await inTransaction(client, discard, () => migrateSchema(client, { schema: "shared", kind: "shared", create: true }, sharedFiles, logger));
      const registered = await client.query<{ schema: string; there: boolean }>(
        "SELECT schema_name AS schema, to_regclass(quote_ident(schema_name) || '.schema_migrations') IS NOT NULL AS there FROM shared.tenant_registry ORDER BY schema_name",
      );
      for (const { schema, there } of registered.rows) {
        if (signal?.aborted) break;
        if (!there) {
          missing.found(schema);
          continue;
        }
        missing.restored(schema);
        try {
          const done = await inTransaction(client, discard, () => migrateSchema(client, { schema, kind: "tenant", create: false }, tenantFiles, logger));
          if (done.length > 0) report.tenants[schema] = done;
        } catch (error) {
          logger.warn({ err: error, schema }, "A tenant's schema could not be migrated");
          failures.push(error);
          // Fails as well when it was not the tenant but the connection.
          await client.query("SELECT 1");
        }
      }
      if (failures.length > 0) throw failures[0];
    });
  });
  return report;
}

/**
 * Brings the schema of an already registered tenant up to date. One that has every file is left after a read; only one
 * that is behind waits for the migration lock, in a transaction of its own. A waiter holds a connection of the pool, so
 * every tenant's first use waiting there would leave none for requests. Returns the versions applied.
 */
export async function upgradeTenantSchema(pool: pg.Pool, tenantId: string, logger: Logger, folders: MigrationFolders = MIGRATIONS_DIRS): Promise<string[]> {
  const schema = tenantSchemaName(tenantId);
  const files = await readMigrationFiles(folders.tenant);
  if (await hasEveryFile(pool, schema, files)) return [];
  return withClient(pool, (client, discard) =>
    inTransaction(client, discard, async () => {
      await waitForMigrationLock(client);
      return migrateSchema(client, { schema, kind: "tenant", create: false }, files, logger);
    }),
  );
}

/**
 * Creates the tenant's schema at the latest version and registers the tenant; repeating it applies only what is missing.
 * It joins the caller's open transaction, which is how a TenantCreated event stores its inbox entry, the schema and the
 * registration together: the lock lasts until that transaction ends, and a rollback takes the new schema with it.
 * Returns the versions applied.
 */
export async function provisionTenantSchema(db: Db, tenantId: string, now: Date, logger: Logger, folders: MigrationFolders = MIGRATIONS_DIRS): Promise<string[]> {
  const schema = tenantSchemaName(tenantId);
  const files = await readMigrationFiles(folders.tenant);
  await waitForMigrationLock(db);
  const applied = await migrateSchema(db, { schema, kind: "tenant", create: true }, files, logger);
  await db.query("INSERT INTO shared.tenant_registry (tenant_id, schema_name, created_at) VALUES ($1, $2, $3) ON CONFLICT (tenant_id) DO NOTHING", [
    tenantId.toLowerCase(),
    schema,
    now,
  ]);
  return applied;
}
