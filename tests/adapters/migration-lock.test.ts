import { describe, expect, it } from "vitest";
import { MIGRATIONS_DIRS, provisionTenantSchema, readMigrationFiles, runMigrations, upgradeTenantSchema } from "../../src/adapters/postgres/migrate.js";
import { MissingSchemas } from "../../src/adapters/postgres/missing-schemas.js";
import { PostgresStore } from "../../src/adapters/postgres/postgres-store.js";
import { tenantSchemaName } from "../../src/domain/tenant.js";
import { TenantNotReady } from "../../src/usecases/errors.js";
import { RecordingLogger, TENANT_A } from "../support/fakes.js";

type Db = Parameters<typeof provisionTenantSchema>[0];

type Asked = string | { text: string; query_timeout?: number };
const textOf = (asked: Asked): string => (typeof asked === "string" ? asked : asked.text);

const silent = { info: () => {}, warn: () => {}, error: () => {} };

/** A connection to an empty database on which every statement that `refuses` picks fails with `failure`. */
function connectionThatRefuses(refuses: (sql: string) => boolean, failure: Error) {
  const statements: string[] = [];
  const limits: (number | undefined)[] = [];
  const query = (asked: Asked): Promise<{ rows: never[] }> => {
    const sql = textOf(asked);
    statements.push(sql);
    limits.push(typeof asked === "string" ? undefined : asked.query_timeout);
    return refuses(sql) ? Promise.reject(failure) : Promise.resolve({ rows: [] });
  };
  return { db: { query } as unknown as Db, statements, limits };
}

const provision = (db: Db): Promise<string[]> => provisionTenantSchema(db, TENANT_A, new Date(0), silent);

describe("the lock timeout of a migration", () => {
  it("is set, in milliseconds and for the transaction only, before every file runs", async () => {
    const files = (await readMigrationFiles(MIGRATIONS_DIRS.tenant)).map((file) => file.sql);
    const { db, statements } = connectionThatRefuses(() => false, new Error("unused"));
    await provision(db);

    const limits = statements.flatMap((sql, at) => (sql === "SET LOCAL lock_timeout = 2000" ? [at] : []));
    expect(limits).toHaveLength(files.length);
    files.forEach((sql, index) => expect(statements.indexOf(sql)).toBeGreaterThan(limits[index]!));
    // The wait for the migration lock has a limit of its own.
    expect(statements.findIndex((sql) => sql.includes("pg_advisory_xact_lock"))).toBeLessThan(limits[0]!);
  });

  it("names the file and the schema when a file does not get its lock", async () => {
    const refusal = Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
    const { db } = connectionThatRefuses((sql) => sql.includes("CREATE TABLE accounts"), refusal);

    await expect(provision(db)).rejects.toMatchObject({
      message: `Migration 001_init.sql of schema ${tenantSchemaName(TENANT_A)} did not get a lock within 2000 ms, because another transaction holds it; nothing of it was kept`,
      cause: refusal,
    });
  });

  it("leaves any other failure of a file as it is", async () => {
    const failure = Object.assign(new Error("syntax error"), { code: "42601" });
    const { db } = connectionThatRefuses((sql) => sql.includes("CREATE TABLE accounts"), failure);

    await expect(provision(db)).rejects.toBe(failure);
  });
});

describe("the limit of the pool on a statement", () => {
  it("does not count for the wait for the migration lock and for a file, in the server and in pg, and counts again afterwards", async () => {
    const files = (await readMigrationFiles(MIGRATIONS_DIRS.tenant)).map((file) => file.sql);
    const { db, statements, limits } = connectionThatRefuses(() => false, new Error("unused"));
    await provision(db);

    const around = (at: number) => [statements[at - 1], limits[at], statements[at + 1]];
    expect(around(statements.indexOf("SELECT pg_advisory_xact_lock($1)"))).toEqual(["SET statement_timeout = 25000", 26_000, "SET statement_timeout TO DEFAULT"]);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) expect(around(statements.indexOf(file))).toEqual(["SET statement_timeout = 300000", 301_000, "SET statement_timeout TO DEFAULT"]);
  });
});

describe("a run over all tenants", () => {
  const SCHEMAS = ["tenant_a", "tenant_b", "tenant_c"];

  /** A database with three registered tenants, all without a single file, whose statements fail as `refuse` says. */
  function databaseWith(options: { gone?: string; refuse?: (sql: string, schema: string) => Error | null; onCommit?: (schema: string) => void }) {
    const statements: string[] = [];
    let schema = "";
    const query = (asked: Asked): Promise<{ rows: unknown[] }> => {
      const sql = textOf(asked);
      statements.push(sql);
      schema = /^SELECT version, checksum FROM "(\w+)"/.exec(sql)?.[1] ?? schema;
      const refusal = options.refuse?.(sql, schema) ?? null;
      if (refusal !== null) return Promise.reject(refusal);
      if (sql === "COMMIT") options.onCommit?.(schema);
      return Promise.resolve({ rows: sql.includes("FROM shared.tenant_registry") ? SCHEMAS.map((name) => ({ schema: name, there: name !== options.gone })) : [] });
    };
    const released: unknown[] = [];
    const client = { query, on: () => {}, removeListener: () => {}, release: (reason?: Error) => void released.push(reason) };
    return { pool: { connect: () => Promise.resolve(client) } as unknown as Parameters<typeof runMigrations>[0], statements, released };
  }
  const run = async (pool: Parameters<typeof runMigrations>[0], signal?: AbortSignal) => {
    const logger = new RecordingLogger();
    const outcome = await runMigrations(pool, logger, MIGRATIONS_DIRS, signal).then((report) => Object.keys(report.tenants), (error: unknown) => error);
    const applied = logger.lines.filter(({ message }) => message === "Applied a migration").map(({ fields }) => (fields as { schema: string }).schema);
    return { outcome, logger, migrated: [...new Set(applied)] };
  };

  it("gives every other tenant its turn when one fails, and fails afterwards", async () => {
    const failure = new Error("canceling statement due to lock timeout");
    const { pool, statements } = databaseWith({ refuse: (sql, schema) => (schema === "tenant_a" && sql.includes("CREATE TABLE accounts") ? failure : null) });

    const { outcome, logger, migrated } = await run(pool);

    expect(outcome).toBe(failure);
    expect(migrated).toEqual(["shared", "tenant_b", "tenant_c"]);
    expect(logger.lines).toContainEqual(expect.objectContaining({ level: "warn", fields: { err: failure, schema: "tenant_a" } }));
    expect(statements.at(-1)).toContain("pg_advisory_unlock");
  });

  it("reports a schema that is gone once for all the runs that share the report, and again when it is lost anew", async () => {
    const logger = new RecordingLogger();
    const missing = new MissingSchemas(logger);
    const runWith = (gone?: string) => runMigrations(databaseWith({ gone }).pool, logger, MIGRATIONS_DIRS, undefined, missing);
    const reported = () => logger.lines.filter(({ level }) => level === "error").map(({ fields }) => fields);

    await runWith("tenant_b");
    await runWith("tenant_b");
    expect(reported()).toEqual([{ schema: "tenant_b", needsPerson: true }]);

    await runWith();
    await runWith("tenant_b");
    expect(reported()).toHaveLength(2);
  });

  it("ends at once when it was the connection that failed", async () => {
    const lost = new Error("Connection terminated unexpectedly");
    const { pool } = databaseWith({ refuse: (_sql, schema) => (schema === "tenant_a" ? lost : null) });

    const { outcome, migrated } = await run(pool);

    expect(outcome).toBe(lost);
    expect(migrated).toEqual(["shared"]);
  });

  it("does not give a connection back that waited in vain for the migration lock and kept the longer limit", async () => {
    const cancelled = Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
    const { pool, statements, released } = databaseWith({ refuse: (sql) => (sql === "SELECT pg_advisory_lock($1)" ? cancelled : null) });

    expect((await run(pool)).outcome).toBe(cancelled);
    expect(released).toEqual([cancelled]);
    expect(statements.at(-1)).toBe("SELECT pg_advisory_lock($1)");
  });

  it("makes no empty schema for a registered tenant whose own is gone, and says so", async () => {
    const { pool, statements } = databaseWith({ gone: "tenant_b" });

    const { outcome, logger } = await run(pool);

    expect(outcome).toEqual(["tenant_a", "tenant_c"]);
    expect(statements.join("\n")).not.toMatch(/CREATE SCHEMA IF NOT EXISTS "tenant_/);
    expect(logger.lines.filter(({ level }) => level === "error").map(({ fields }) => fields)).toEqual([{ schema: "tenant_b", needsPerson: true }]);
  });

  it("ends after the tenant it is at once the signal is aborted", async () => {
    const stopping = new AbortController();
    const { pool } = databaseWith({ onCommit: (schema) => schema === "tenant_a" && stopping.abort() });

    expect((await run(pool, stopping.signal)).outcome).toEqual(["tenant_a"]);
  });
});

describe("the first use of a tenant's schema", () => {
  /** A pool whose schema records `applied`; a connection taken from it for the migration lock is noted. */
  function poolRecording(applied: { version: string; checksum: string }[], refuse: (sql: string) => Error | null = () => null) {
    const connections: string[][] = [];
    const answer = (sql: string) => {
      const refusal = refuse(sql);
      if (refusal !== null) return Promise.reject(refusal);
      if (sql.includes("shared.tenant_registry")) return Promise.resolve({ rows: [{}], rowCount: 1 });
      return Promise.resolve({ rows: sql.startsWith("SELECT version, checksum") ? applied : [] });
    };
    const connect = () => {
      const statements: string[] = [];
      connections.push(statements);
      const query = (asked: Asked) => (statements.push(textOf(asked)), answer(textOf(asked)));
      return Promise.resolve({ query, on: () => {}, removeListener: () => {}, release: () => {} });
    };
    return { pool: { query: answer, connect } as unknown as Parameters<typeof upgradeTenantSchema>[0], connections };
  }

  it("takes no connection for the migration lock when the schema has every file", async () => {
    const { pool, connections } = poolRecording(await readMigrationFiles(MIGRATIONS_DIRS.tenant));

    expect(await upgradeTenantSchema(pool, TENANT_A, silent)).toEqual([]);
    expect(connections).toEqual([]);
  });

  it("runs the missing files under the lock when the schema is behind", async () => {
    const [first, ...newer] = await readMigrationFiles(MIGRATIONS_DIRS.tenant);
    const { pool, connections } = poolRecording([first!]);

    expect(await upgradeTenantSchema(pool, TENANT_A, silent)).toEqual(newer.map((file) => file.version));
    expect(connections).toHaveLength(1);
    expect(connections[0]).toContain("SELECT pg_advisory_xact_lock($1)");
  });

  it("tells the caller to try again when a missing file does not get its lock, and tries again itself", async () => {
    const [first, second] = await readMigrationFiles(MIGRATIONS_DIRS.tenant);
    let locked = true;
    const { pool } = poolRecording([first!], (sql) => (locked && sql === second!.sql ? Object.assign(new Error("lock timeout"), { code: "55P03" }) : null));
    const store = new PostgresStore(pool, silent);

    await expect(store.forTenant(TENANT_A)).rejects.toBeInstanceOf(TenantNotReady);
    locked = false;
    expect(await store.forTenant(TENANT_A)).toMatchObject({ tenantId: TENANT_A });
  });
});
