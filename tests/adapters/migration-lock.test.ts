import { describe, expect, it } from "vitest";
import { MIGRATIONS_DIRS, provisionTenantSchema, readMigrationFiles } from "../../src/adapters/postgres/migrate.js";
import { tenantSchemaName } from "../../src/domain/tenant.js";
import { TENANT_A } from "../support/fakes.js";

type Db = Parameters<typeof provisionTenantSchema>[0];

const silent = { info: () => {}, warn: () => {}, error: () => {} };

/** A connection to an empty database on which every statement that `refuses` picks fails with `failure`. */
function connectionThatRefuses(refuses: (sql: string) => boolean, failure: Error) {
  const statements: string[] = [];
  const query = (sql: string): Promise<{ rows: never[] }> => {
    statements.push(sql);
    return refuses(sql) ? Promise.reject(failure) : Promise.resolve({ rows: [] });
  };
  return { db: { query } as unknown as Db, statements };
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
    // Waiting for the migration lock itself is not limited.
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
