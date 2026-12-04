import { createHash } from "node:crypto";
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

// The names under which consumers record events in the inbox; each kind of consumed event has its own.
export const TENANT_CREATED_CONSUMER = "tenant-created";

/** JSON with the keys of every object in order and undefined members left out: equal requests give equal text. */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const members = Object.entries(value)
      .filter(([, member]) => member !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, member]) => `${JSON.stringify(key)}:${stableStringify(member)}`);
    return `{${members.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** The fingerprint kept with an Idempotency-Key, so the same key with another request can be told apart. */
export function requestHash(request: unknown): string {
  return createHash("sha256").update(stableStringify(request)).digest("hex");
}
