import { EventEmitter } from "node:events";
import type pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inTransaction, thenUnlock, withClient } from "../../src/adapters/postgres/connection.js";
import { migrationOrder } from "../../src/adapters/postgres/migrate.js";
import { PURGE_BATCH, PostgresStore, createPool } from "../../src/adapters/postgres/postgres-store.js";
import { databaseUnavailable } from "../../src/adapters/postgres/unavailable.js";
import { FakePostgres } from "../support/fake-postgres.js";

/** A connection as the pool hands it out: an emitter with a `release` that records its argument. */
function fakePool() {
  const client = Object.assign(new EventEmitter(), { release: vi.fn() });
  const pool = { connect: () => Promise.resolve(client as unknown as pg.PoolClient) };
  return { client, pool };
}

describe("withClient", () => {
  it("returns the result, listens for errors only while the connection is out and releases it healthy", async () => {
    const { client, pool } = fakePool();

    const result = await withClient(pool, (connection) => {
      expect(connection.listenerCount("error")).toBe(1);
      return Promise.resolve("done");
    });

    expect(result).toBe("done");
    expect(client.listenerCount("error")).toBe(0);
    expect(client.release).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it("survives an error event of the connection and releases it as broken, so the pool destroys it", async () => {
    const { client, pool } = fakePool();
    const dropped = new Error("terminating connection due to administrator command");

    await withClient(pool, (connection) => {
      connection.emit("error", dropped);
      connection.emit("error", new Error("a second one"));
      return Promise.resolve();
    });

    expect(client.release).toHaveBeenCalledExactlyOnceWith(dropped);
  });

  it("releases a connection that the work marked with discard, also when the work failed", async () => {
    const { client, pool } = fakePool();
    const unusable = new Error("rollback failed");

    await expect(
      withClient(pool, (_connection, discard) => {
        discard(unusable);
        return Promise.reject(new Error("boom"));
      }),
    ).rejects.toThrow("boom");

    expect(client.release).toHaveBeenCalledExactlyOnceWith(unusable);
    expect(client.listenerCount("error")).toBe(0);
  });
});

describe("a database that goes silent", () => {
  let database: FakePostgres;
  let pool: pg.Pool;
  beforeEach(async () => {
    database = new FakePostgres();
    pool = createPool(await database.start(), 1);
    pool.options.query_timeout = 50;
  });
  afterEach(async () => {
    await pool.end();
    await database.stop();
  });

  it("is asked with a limit for a statement and one for a transaction nobody goes on with", async () => {
    await pool.query("SELECT 1");
    expect(database.parameters[0]).toMatchObject({ statement_timeout: "5000", idle_in_transaction_session_timeout: "10000" });
    expect(createPool("postgres://user@db/trading", 1).options.query_timeout).toBe(6000);
  });

  it("costs the transaction its connection, without a rollback that would wait as long again; the next one gets a new one", async () => {
    const store = new PostgresStore(pool);
    const failure = await store
      .transaction(async ({ tenants }) => {
        database.silent = true;
        await tenants.list();
      })
      .catch((error: unknown) => error);

    expect(databaseUnavailable(failure), String(failure)).toBe(true);
    expect(database.statements).toEqual(["BEGIN", expect.stringContaining("shared.tenant_registry")]);
    await vi.waitFor(() => expect(database.open).toBe(0));

    database.silent = false;
    await store.ping();
    expect(database.parameters).toHaveLength(2);
  });
});

describe("a connection that the server ends in the moment it opens", () => {
  it("does not end the process, though its caller does not listen yet, and the next one is a new connection", async () => {
    const database = new FakePostgres();
    const pool = createPool(await database.start(), 1);

    const client = await pool.connect();
    const lost = new Error("Connection terminated unexpectedly");
    // Without a listener an emitter throws the error, which ends the process.
    expect(client.emit("error", lost)).toBe(true);
    client.release(lost);

    await new PostgresStore(pool).ping();
    expect(database.parameters).toHaveLength(2);
    await pool.end();
    await database.stop();
  });
});

describe("what ends the work on a connection", () => {
  const SILENCE = new Error("Query read timeout");
  function recorder(answer: (sql: string) => Promise<unknown> = () => Promise.resolve({ rows: [] })) {
    const statements: string[] = [];
    const query = (sql: string) => (statements.push(sql), answer(sql));
    return { db: { query } as unknown as pg.PoolClient, statements, discard: vi.fn() };
  }

  it("is a rollback after a failure, and the connection goes if that fails too", async () => {
    const { db, statements, discard } = recorder();
    await expect(inTransaction(db, discard, () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(statements).toEqual(["BEGIN", "ROLLBACK"]);
    expect(discard).not.toHaveBeenCalled();

    const lost = new Error("rollback failed");
    const broken = recorder((sql) => (sql === "ROLLBACK" ? Promise.reject(lost) : Promise.resolve()));
    await expect(inTransaction(broken.db, broken.discard, () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(broken.discard).toHaveBeenCalledExactlyOnceWith(lost);
  });

  it("is the unlock of a session lock, also after a failure, but not on a silent connection", async () => {
    const worked = recorder();
    expect(await thenUnlock(worked.db, 7, worked.discard, () => Promise.resolve("done"))).toBe("done");
    const failed = recorder();
    await expect(thenUnlock(failed.db, 7, failed.discard, () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect([worked.statements, failed.statements]).toEqual([["SELECT pg_advisory_unlock($1)"], ["SELECT pg_advisory_unlock($1)"]]);

    const silent = recorder();
    await expect(thenUnlock(silent.db, 7, silent.discard, () => Promise.reject(SILENCE))).rejects.toBe(SILENCE);
    expect(silent.statements).toEqual([]);
  });
});

describe("a purge", () => {
  it("goes on in batches until one is not full, and counts them all", async () => {
    const batches = [PURGE_BATCH, PURGE_BATCH, 3];
    const query = () => Promise.resolve({ rowCount: batches.shift() });
    const { repositories } = new PostgresStore({ query } as unknown as pg.Pool);

    expect(await repositories.inbox.purge(new Date(0))).toBe(2 * PURGE_BATCH + 3);
    expect(batches).toEqual([]);
  });
});

describe("migrationOrder", () => {
  it("orders by the number in front of the name, so 1000 follows 999 and 2 follows 1", () => {
    expect(migrationOrder(["1000_late.sql", "002_second.sql", "999_before.sql", "001_init.sql", "010_tenth.sql"])).toEqual([
      "001_init.sql",
      "002_second.sql",
      "010_tenth.sql",
      "999_before.sql",
      "1000_late.sql",
    ]);
  });

  it("breaks a tie by the whole name and leaves its input alone", () => {
    const names = ["001_b.sql", "001_a.sql", "01_c.sql"];
    expect(migrationOrder(names)).toEqual(["001_a.sql", "001_b.sql", "01_c.sql"]);
    expect(names).toEqual(["001_b.sql", "001_a.sql", "01_c.sql"]);
  });
});
