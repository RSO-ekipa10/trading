// Rule violations of the domain. Each carries a stable code; whoever catches one decides what it means for a caller.

/** Input that breaks a rule of its own (a bad request, 400). */
const INPUT_CODES = [
  "invalid_amount",
  "invalid_side",
  "invalid_price",
  "invalid_shares",
  "invalid_offers",
  "invalid_market_id",
  "invalid_user_id",
  "invalid_tenant_id",
  "invalid_outcome",
  "crossed_offers",
] as const;

/** A valid request that the current state refuses (a conflict, 409). */
const REFUSED_BY_STATE_CODES = [
  "insufficient_credits",
  "insufficient_liquidity",
  "insufficient_holdings",
  "insufficient_shares",
  "price_limit_exceeded",
  "proceeds_below_minimum",
  "market_not_open",
  "market_closed",
] as const;

/**
 * A number left the range of exact integers, or an event would make a balance or a holding negative. Both mean a bug or
 * corrupt data: the transaction is refused and nothing is written.
 */
const INTEGRITY_CODES = ["amount_out_of_range", "invariant_violated"] as const;

export const DOMAIN_ERROR_CODES = [...INPUT_CODES, ...REFUSED_BY_STATE_CODES, ...INTEGRITY_CODES] as const;
export type DomainErrorCode = (typeof DOMAIN_ERROR_CODES)[number];

export class DomainError extends Error {
  readonly code: DomainErrorCode;
  /** The request field at fault, when there is one. */
  readonly field: string | undefined;
  /** Machine-readable facts for the caller, for example the largest amount the offers can fill. */
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(code: DomainErrorCode, message: string, field?: string, details?: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = "DomainError";
    this.code = code;
    this.field = field;
    this.details = details;
  }
}
