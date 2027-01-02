import { createServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { describe, expect, it } from "vitest";
import { MigrationLockTimeout } from "../../src/adapters/postgres/migrate.js";
import { createPool } from "../../src/adapters/postgres/postgres-store.js";
import { databaseUnavailable } from "../../src/adapters/postgres/unavailable.js";

const failing = (message: string, code?: unknown) => Object.assign(new Error(message), code === undefined ? {} : { code });

describe("databaseUnavailable", () => {
  it.each([
    ["a lock that is not free", failing("canceling statement due to lock timeout", "55P03")],
    ["a migration that did not get its lock", new MigrationLockTimeout("nothing of it was kept")],
    ["a statement over its timeout", failing("canceling statement due to statement timeout", "57014")],
    ["a transaction that was idle too long", failing("terminating connection due to idle-in-transaction timeout", "25P03")],
    ["a server that says nothing at all", failing("Query read timeout")],
    ["a server that shuts down", failing("terminating connection due to administrator command", "57P01")],
    ["a server that starts", failing("the database system is starting up", "57P03")],
    ["a server without a free connection", failing("sorry, too many clients already", "53300")],
    ["a transaction ended to resolve a deadlock", failing("deadlock detected", "40P01")],
    ["a database that is being replaced and lets nobody in", failing('database "x" is not currently accepting connections', "55000")],
    ["a database that has another name for a moment", failing('database "x" does not exist', "3D000")],
    ["any connection exception", failing("connection failure", "08006")],
    ["nobody listening", failing("connect ECONNREFUSED 127.0.0.1:5432", "ECONNREFUSED")],
    ["a name that does not resolve", failing("getaddrinfo ENOTFOUND postgres", "ENOTFOUND")],
    ["a full pool", failing("timeout exceeded when trying to connect")],
    ["a connection that ended in the middle of a query", failing("Connection terminated unexpectedly")],
  ])("is true for %s", (_case, error) => {
    expect(databaseUnavailable(error)).toBe(true);
  });

  it.each([
    ["a unique violation", failing("duplicate key value violates unique constraint", "23505")],
    ["a syntax error", failing("syntax error at or near", "42601")],
    ["a check violation", failing("violates check constraint", "23514")],
    ["a fault of the service", new TypeError("Cannot read properties of undefined")],
    ["a code that is a number", failing("odd", 57014)],
    ["something that is no error", "timeout exceeded when trying to connect"],
  ])("is false for %s", (_case, error) => {
    expect(databaseUnavailable(error)).toBe(false);
  });

  it("knows what the driver throws when nothing listens, and when the only connection is taken by a silent server", async () => {
    const sockets: Socket[] = [];
    const silent = createServer((socket) => sockets.push(socket.on("error", () => undefined)));
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const { port } = silent.address() as AddressInfo;
    const pool = createPool(`postgres://user@127.0.0.1:${port}/none`, 1);
    pool.options.connectionTimeoutMillis = 50;
    const answers = await Promise.allSettled([pool.query("SELECT 1"), pool.query("SELECT 1")]);
    sockets.forEach((socket) => socket.destroy());
    await new Promise((resolve) => silent.close(resolve));
    const refused = await createPool(`postgres://user@127.0.0.1:${port}/none`, 1).query("SELECT 1").catch((error: unknown) => error);

    for (const answer of answers) expect(databaseUnavailable((answer as PromiseRejectedResult).reason), String((answer as PromiseRejectedResult).reason)).toBe(true);
    expect(databaseUnavailable(refused), String(refused)).toBe(true);
  });
});
