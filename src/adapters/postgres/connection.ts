import type pg from "pg";

/**
 * Runs `work` on a checked-out connection. While it is out the pool's own error listener does not cover it, and an
 * unhandled "error" event ends the process; here the first one is remembered instead. A connection that failed, or
 * that `discard` was called for, is destroyed on release, so the pool never hands out a dead one again.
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
  } finally {
    // Removed before the release, because the pool listens again from then on.
    client.removeListener("error", remember);
    client.release(broken);
  }
}
