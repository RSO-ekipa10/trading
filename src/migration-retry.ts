import type { Logger } from "./usecases/ports.js";

/**
 * A database that is still starting when the Pod does, or a table in use, gets this many tries, `pauseMs` apart. One
 * try waits up to 3 s to connect and up to 26 s for the migration lock (MIGRATION_LOCK_WAIT_MS, and a second for pg). The
 * startup probe of the chart has to outlast 20 x (3 + 26 + 3) s = 640 s, so keep helm/values.yaml in step.
 */
export const MIGRATION_ATTEMPTS = 20;
export const MIGRATION_PAUSE_MS = 3000;

export interface MigrationRetry {
  migrate: () => Promise<unknown>;
  logger: Logger;
  attempts?: number;
  pauseMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** Runs `migrate` until it works. After the last attempt the error of that attempt is thrown. */
export async function migrateWhenReachable({ migrate, logger, attempts = MIGRATION_ATTEMPTS, pauseMs = MIGRATION_PAUSE_MS, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }: MigrationRetry): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await migrate();
      return;
    } catch (error) {
      if (attempt >= attempts) throw error;
      logger.warn({ attempt, err: error }, "The migrations did not run; trying again");
      await sleep(pauseMs);
    }
  }
}
