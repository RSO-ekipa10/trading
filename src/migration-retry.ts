import type { Logger } from "./usecases/ports.js";

/**
 * A database that is still starting when the Pod does, or a table in use, gets this many tries, `pauseMs` apart (and up to three seconds
 * each to connect). The startup probe of the chart has to outlast 20 x 6 s, so keep helm/values.yaml in step.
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
