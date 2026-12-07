import { createHash } from "node:crypto";
import type { LedgerMeta } from "../domain/ledger.js";
import { natsSubject } from "../domain/events.js";
import type { CloudEvent, EventContext, EventName } from "../domain/events.js";
import { ConcurrentUpdate, LedgerConflict } from "./errors.js";
import type { IdGenerator, OutboxMessage, ServiceCaller } from "./ports.js";

// --- Names: inbox consumers and idempotency scopes ---

/** One inbox consumer name per kind of consumed event. */
export const TENANT_CREATED_CONSUMER = "tenant-created";
export const MARKET_EVENTS_CONSUMER = "market-events";
export const PAYMENT_EVENTS_CONSUMER = "payment-events";

/** Idempotency scope of market funding; the key is the market id. */
export const FUNDING_SCOPE = "funding";

/** Idempotency scope of the withdrawal debits; the key is the withdrawal id and is kept for good. */
export const DEBIT_SCOPE = "debit";

// --- Request fingerprints ---

/** JSON with the keys of every object in order and undefined members left out: equal requests give equal text. */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (typeof value !== "object" || value === null) return JSON.stringify(value) ?? "null";
  const members = Object.entries(value)
    .filter(([, member]) => member !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, member]) => `${JSON.stringify(key)}:${stableStringify(member)}`);
  return `{${members.join(",")}}`;
}

/** The fingerprint kept with an Idempotency-Key, so the same key with another request can be told apart. */
export function requestHash(request: unknown): string {
  return createHash("sha256").update(stableStringify(request)).digest("hex");
}

// --- Ledger meta: who and what caused an append ---

/** Ledger meta of a call from another service: the actor is "client:<name>". */
export function serviceMeta({ correlationId, causationId, client }: ServiceCaller): LedgerMeta {
  return { correlationId, causationId, actor: `client:${client}` };
}

/** Ledger meta of a consumed event: the event is the cause, and its correlation id continues (or the event id starts one). */
export function eventMeta({ eventId, correlationId }: { eventId: string; correlationId: string | null }): LedgerMeta {
  return { correlationId: correlationId ?? eventId, causationId: eventId, actor: "system" };
}

// --- Events to publish ---

/** The ids an event carries: its own, and the correlation and causation it continues. */
export function eventContext(deps: { ids: IdGenerator }, tenantId: string, trace: { correlationId: string; causationId: string }, now: Date): EventContext {
  const { correlationId, causationId } = trace;
  return { eventId: deps.ids.newId(), tenantId, now, correlationId, causationId };
}

/** The outbox row that publishes `event`; the row id is the event id, which the broker deduplicates on. */
export function outboxMessage(name: EventName, event: CloudEvent<unknown>, aggregateId: string, now: Date): OutboxMessage {
  return { id: event.id, aggregateId, subject: natsSubject(name, event.tenantid), type: event.type, payload: event, createdAt: now };
}

// --- Concurrent writers ---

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
