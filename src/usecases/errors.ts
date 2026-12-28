import { DomainError } from "../domain/errors.js";
import type { DomainErrorCode } from "../domain/errors.js";

// Failures of use cases carry no transport detail. Only src/web decides the HTTP status, from `kind`.
export type UseCaseErrorKind = "validation" | "forbidden" | "not_found" | "conflict" | "unprocessable" | "too_many" | "unavailable";

export interface FieldError {
  field: string;
  message: string;
}

/** What a failure may add to its message. */
export interface ErrorExtras {
  fields?: readonly FieldError[];
  /** Facts for the caller; the web layer copies them into the problem as extension members. */
  details?: Readonly<Record<string, unknown>>;
  cause?: unknown;
}

export class UseCaseError extends Error {
  readonly fields: readonly FieldError[];
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    readonly kind: UseCaseErrorKind,
    /** Stable code for clients, such as "insufficient_credits". */
    readonly code: string,
    message: string,
    extras: ErrorExtras = {},
  ) {
    super(message, extras.cause === undefined ? undefined : { cause: extras.cause });
    this.name = new.target.name;
    this.fields = extras.fields ?? [];
    this.details = extras.details ?? {};
  }
}

export class ValidationFailed extends UseCaseError {
  constructor(fields: readonly FieldError[], message = "The request is invalid", code = "validation_failed") {
    super("validation", code, message, { fields });
  }
}

export class NotFound extends UseCaseError {
  constructor(message = "No such market") {
    super("not_found", "not_found", message);
  }
}

/** The caller's role does not allow the action. */
export class Forbidden extends UseCaseError {
  constructor(message: string) {
    super("forbidden", "forbidden", message);
  }
}

/** The same key or id came before for a different request (HTTP 422). */
export class IdempotencyKeyReused extends UseCaseError {
  constructor(message = "The Idempotency-Key was used before with another request") {
    super("unprocessable", "idempotency_key_reused", message);
  }
}

/** A valid request that the present state turns down. */
export class Conflict extends UseCaseError {
  constructor(code: string, message: string, extra: Readonly<Record<string, unknown>> = {}) {
    super("conflict", code, message, { details: extra });
  }
}

/** The market takes no such request now: not open yet, closed, resolved or past its close time. */
export class MarketNotOpen extends Conflict {
  constructor(message = "The market does not take trades now", extra: Readonly<Record<string, unknown>> = {}) {
    super("market_not_open", message, extra);
  }
}

/** The market maker priced its offers on a book that a trade has changed since (ADR-041); it reads the book again. */
export class StaleSequence extends Conflict {
  constructor(tradeSequence: number) {
    super("stale_sequence", "A trade happened since basedOnSequence; read the book again", { tradeSequence });
  }
}

/** The average price would be above the caller's limit, so nothing was bought; `details.quote` is a fresh quote. */
export class PriceLimitExceeded extends Conflict {
  constructor(details: Readonly<Record<string, unknown>>) {
    super("price_limit_exceeded", "The price moved above maxAveragePriceMicro; nothing was bought", details);
  }
}

/** The proceeds would be below the caller's limit, so nothing was sold; `details.quote` is a fresh sale quote. */
export class ProceedsBelowMinimum extends Conflict {
  constructor(details: Readonly<Record<string, unknown>>) {
    super("proceeds_below_minimum", "The proceeds would be below minProceedsMicro; nothing was sold", details);
  }
}

/** The balance cannot cover the request. */
export class InsufficientCredits extends Conflict {
  constructor(message = "The balance cannot cover the request", extra: Readonly<Record<string, unknown>> = {}) {
    super("insufficient_credits", message, extra);
  }
}

/** The trader or the whole organization has made all the trades that 24 hours allow (HTTP 429 with Retry-After). */
export class TooManyTrades extends UseCaseError {
  constructor(
    whose: "user" | "organization",
    max: number,
    /** Until the oldest trade that counts is a day old and makes room for one more. */
    readonly retryAfterSeconds: number,
  ) {
    super("too_many", "too_many_trades", `${whose === "user" ? "You have" : "Your organization has"} reached the limit of ${max} trades in 24 hours; nothing was traded`);
  }
}

/**
 * A ledger repository throws this when an append lost its race: another transaction took the stream version or the
 * business key. It is no UseCaseError; withConflictRetry decides the request again from the new state.
 */
export class LedgerConflict extends Error {
  constructor(
    readonly reason: "version" | "business_key",
    readonly streamId: string,
    message = `Another append to ${streamId} won (${reason})`,
  ) {
    super(message);
    this.name = "LedgerConflict";
  }
}

/** Worth repeating after a pause (HTTP 503 with Retry-After). */
export class Unavailable extends UseCaseError {
  constructor(
    code: string,
    message: string,
    public readonly retryAfterSeconds: number,
  ) {
    super("unavailable", code, message);
  }
}

export const TENANT_NOT_READY_RETRY_AFTER_SECONDS = 5;
const ORDERS_PAUSED_RETRY_AFTER_SECONDS = 30;

/** The tenant's tables do not exist here yet: its TenantCreated event has not been processed. */
export class TenantNotReady extends Unavailable {
  constructor(retryAfterSeconds = TENANT_NOT_READY_RETRY_AFTER_SECONDS) {
    super("tenant_not_ready", "The tenant is being set up in this service; try again shortly", retryAfterSeconds);
  }
}

/** The tenant's organization is suspended: it can read and withdraw, but not trade (HTTP 403). */
export class TenantSuspended extends UseCaseError {
  constructor() {
    super("forbidden", "tenant_suspended", "This organization is suspended; it cannot trade until it is reactivated");
  }
}

/** ORDERS_ENABLED=false pauses new orders and sales (ADR-037); quotes and everything else go on. */
export class OrdersPaused extends Unavailable {
  constructor(retryAfterSeconds = ORDERS_PAUSED_RETRY_AFTER_SECONDS) {
    super("orders_paused", "New orders and sales are paused; try again later", retryAfterSeconds);
  }
}

/** Competing appends won every attempt. */
export class ConcurrentUpdate extends Unavailable {
  constructor(retryAfterSeconds = 1) {
    super("concurrent_update", "The accounts changed while the request was decided; try again", retryAfterSeconds);
  }
}

type Mapping = "validation" | "crossed" | "credits" | "not_open" | "conflict" | "bug";

// Every domain code has an entry, so a new code is a compile error until it is placed here.
const MAPPING: Record<DomainErrorCode, Mapping> = {
  invalid_amount: "validation",
  invalid_side: "validation",
  invalid_price: "validation",
  invalid_shares: "validation",
  invalid_offers: "validation",
  invalid_market_id: "validation",
  invalid_user_id: "validation",
  invalid_tenant_id: "validation",
  invalid_outcome: "validation",
  crossed_offers: "crossed",
  insufficient_credits: "credits",
  market_not_open: "not_open",
  insufficient_liquidity: "conflict",
  insufficient_holdings: "conflict",
  insufficient_shares: "conflict",
  price_limit_exceeded: "conflict",
  proceeds_below_minimum: "conflict",
  market_closed: "conflict",
  amount_out_of_range: "bug",
  invariant_violated: "bug",
};

/** The error a caller can act on for a rule the domain refused. */
export function fromDomainError(error: DomainError): Error {
  const field = error.field ?? "request";
  const details = error.details ?? {};
  switch (MAPPING[error.code]) {
    case "validation":
      return new ValidationFailed([{ field, message: error.message }]);
    case "crossed":
      return new ValidationFailed([{ field, message: error.message }], error.message, "crossed_offers");
    case "credits":
      return new InsufficientCredits(error.message, details);
    case "not_open":
      return new MarketNotOpen(error.message, details);
    case "conflict":
      return new Conflict(error.code, error.message, details);
    case "bug":
      // Never the caller's fault: a defect or damaged data. It ends as a 500 with the stack in the log.
      return new Error(`${error.code}: ${error.message}`, { cause: error });
  }
}

/** Runs domain code and passes its rule violations on as use-case errors. */
export function guardDomain<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    throw error instanceof DomainError ? fromDomainError(error) : error;
  }
}
