import { describe, expect, it } from "vitest";
import { DomainError } from "../../src/domain/errors.js";
import type { DomainErrorCode } from "../../src/domain/errors.js";
import type { Conflict } from "../../src/usecases/errors.js";
import {
  IdempotencyKeyReused,
  InsufficientCredits,
  LedgerConflict,
  MarketNotOpen,
  StaleSequence,
  TenantNotReady,
  UseCaseError,
  ValidationFailed,
  fromDomainError,
  guardDomain,
} from "../../src/usecases/errors.js";

describe("fromDomainError", () => {
  it.each<DomainErrorCode>(["invalid_amount", "invalid_side", "invalid_price", "invalid_shares", "invalid_offers", "invalid_market_id", "invalid_user_id", "invalid_tenant_id", "invalid_outcome"])(
    "turns %s into a validation failure that names the field",
    (code) => {
      const error = fromDomainError(new DomainError(code, "bad value", "amount"));
      expect(error).toBeInstanceOf(ValidationFailed);
      expect((error as ValidationFailed).fields).toEqual([{ field: "amount", message: "bad value" }]);
      expect((error as ValidationFailed).code).toBe("validation_failed");
    },
  );

  it("keeps crossed offers apart from other validation failures", () => {
    const error = fromDomainError(new DomainError("crossed_offers", "YES and NO cross", "offers")) as UseCaseError;
    expect([error.kind, error.code]).toEqual(["validation", "crossed_offers"]);
  });

  it("carries the details of a refusal that depends on state", () => {
    const poor = fromDomainError(new DomainError("insufficient_credits", "too few", "amount", { withdrawableCredits: 7 }));
    expect(poor).toBeInstanceOf(InsufficientCredits);
    expect((poor as InsufficientCredits).details).toEqual({ withdrawableCredits: 7 });
    expect(fromDomainError(new DomainError("market_not_open", "closed"))).toBeInstanceOf(MarketNotOpen);
    for (const code of ["insufficient_liquidity", "insufficient_holdings", "price_limit_exceeded", "market_closed"] as const) {
      const error = fromDomainError(new DomainError(code, "no", undefined, { maxAmount: 3 })) as Conflict;
      expect([error.kind, error.code, error.details]).toEqual(["conflict", code, { maxAmount: 3 }]);
    }
  });

  it("does not turn a broken invariant into something a caller could act on", () => {
    for (const code of ["invariant_violated", "amount_out_of_range"] as const) {
      const error = fromDomainError(new DomainError(code, "negative balance"));
      expect(error).not.toBeInstanceOf(UseCaseError);
      expect(error.message).toBe(`${code}: negative balance`);
      expect(error.cause).toBeInstanceOf(DomainError);
    }
  });
});

describe("guardDomain", () => {
  it("returns what the domain code returns", () => {
    expect(guardDomain(() => 42)).toBe(42);
  });

  it("converts a DomainError and lets any other error through unchanged", () => {
    const refuse = (): never => {
      throw new DomainError("invalid_side", "side", "side");
    };
    expect(() => guardDomain(refuse)).toThrow(ValidationFailed);
    const bug = new TypeError("boom");
    expect(() =>
      guardDomain(() => {
        throw bug;
      }),
    ).toThrow(bug);
  });
});

describe("the other errors", () => {
  it("tell the web layer how to answer", () => {
    expect(new IdempotencyKeyReused()).toMatchObject({ kind: "unprocessable", code: "idempotency_key_reused" });
    expect(new TenantNotReady()).toMatchObject({ kind: "unavailable", code: "tenant_not_ready", retryAfterSeconds: 5 });
    expect(new TenantNotReady(9).retryAfterSeconds).toBe(9);
    expect(new LedgerConflict("business_key", "account:a").message).toBe("Another append to account:a won (business_key)");
    expect(new InsufficientCredits().name).toBe("InsufficientCredits");
    expect(new StaleSequence(7)).toMatchObject({ kind: "conflict", code: "stale_sequence", details: { tradeSequence: 7 } });
  });
});
