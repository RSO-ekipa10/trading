import type pg from "pg";
import { connectionSilent } from "./unavailable.js";

/**
 * Runs `work` on a checked-out connection. While it is out the pool's own error listener does not cover it, and an
 * unhandled "error" event ends the process; here the first one is remembered instead. A connection that failed, or
 * that `discard` was called for, is destroyed on release, so the pool never hands out a dead one again. So is one whose
 * server went silent: the answer to the statement given up on could still come, to whoever asks next.
 */
export async function withClient<T>(
  pool: Pick<pg.Pool, "connect">,
  work: (client: pg.PoolClient, discard: (reason: Error) => void) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  const remember = (error: Error): void => {
    broken ??= error;
  };
  client.on("error", remember);
  try {
    return await work(client, remember);
  } catch (error) {
    if (connectionSilent(error)) remember(error);
    throw error;
  } finally {
    // Removed before the release, because the pool listens again from then on.
    client.removeListener("error", remember);
    client.release(broken);
  }
}

/** BEGIN, `work`, COMMIT on one connection. A connection whose rollback fails is in an unknown state and goes to `discard`. */
export async function inTransaction<T>(db: Pick<pg.PoolClient, "query">, discard: (reason: Error) => void, work: () => Promise<T>): Promise<T> {
  await db.query("BEGIN");
  try {
    const result = await work();
    await db.query("COMMIT");
    return result;
  } catch (error) {
    // A silent server would let the rollback wait as well; closing the connection rolls back too.
    if (!connectionSilent(error)) await db.query("ROLLBACK").catch(discard);
    throw error;
  }
}

/**
 * `work` while the session holds the advisory lock `key`, which outlives a transaction. A connection that cannot drop it
 * afterwards is destroyed, which drops it too; a silent one is not even asked.
 */
export async function thenUnlock<T>(db: Pick<pg.PoolClient, "query">, key: number, discard: (reason: Error) => void, work: () => Promise<T>): Promise<T> {
  let silent = false;
  try {
    return await work();
  } catch (error) {
    silent = connectionSilent(error);
    throw error;
  } finally {
    if (!silent) await db.query("SELECT pg_advisory_unlock($1)", [key]).catch(discard);
  }
}
