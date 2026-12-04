import { ConcurrentUpdate, LedgerConflict } from "./errors.js";

/** How often a request is decided afresh after losing an append before it answers ConcurrentUpdate. */
export const CONFLICT_ATTEMPTS = 3;

/**
 * Runs one whole transaction again when its append lost to a concurrent one. The next attempt reads the new state and
 * usually finds the work done already (a completed key) and answers from it. Any other error passes through.
 */
export async function withConflictRetry<T>(transaction: () => Promise<T>, attempts = CONFLICT_ATTEMPTS): Promise<T> {
  for (let tried = 1; ; tried += 1) {
    try {
      return await transaction();
    } catch (error) {
      if (!(error instanceof LedgerConflict)) throw error;
      if (tried >= attempts) throw new ConcurrentUpdate();
    }
  }
}
