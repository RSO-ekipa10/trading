import { EventEmitter } from "node:events";
import type pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { withClient } from "../../src/adapters/postgres/connection.js";
import { migrationOrder } from "../../src/adapters/postgres/migrate.js";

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
