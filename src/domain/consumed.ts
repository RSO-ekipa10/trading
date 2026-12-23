import { DomainError } from "./errors.js";
import { ignored, isUuid, readEnvelope } from "./envelope.js";
import type { Envelope, IgnoredEvent } from "./envelope.js";
import { isMarketId, isUserId } from "./ledger.js";
import type { ClosedFacts, OpenedFacts, ResolvedFacts } from "./market-state.js";
import { CREDIT_AMOUNT_MAX, decimalPriceToMicro, isCreditAmount, isOutcome } from "./units.js";

// The events trading consumes from the MARKETS and PAYMENTS streams (the contracts/asyncapi.yaml of markets and of
// payments). The envelope rules are in envelope.ts; here the data of each type is read field by field. An event whose
// data cannot be trusted is ignored and acknowledged like any other unusable one.

export const MARKET_OPENED_TYPE = "si.chance.markets.MarketOpened.v1";
export const MARKET_CLOSED_TYPE = "si.chance.markets.MarketClosed.v1";
export const MARKET_RESOLVED_TYPE = "si.chance.markets.MarketResolved.v1";
export const DEPOSIT_SUCCEEDED_TYPE = "si.chance.payments.DepositSucceeded.v1";
export const WITHDRAWAL_FAILED_TYPE = "si.chance.payments.WithdrawalFailed.v1";

export type MarketEventNotice =
  | (Envelope & { kind: "market_opened"; facts: OpenedFacts; fundingAmount: number })
  | (Envelope & { kind: "market_closed"; facts: ClosedFacts; closedBy: string })
  | (Envelope & { kind: "market_resolved"; facts: ResolvedFacts; resolvedBy: string });

export type PaymentEventNotice =
  | (Envelope & { kind: "deposit_succeeded"; depositId: string; userId: string; amount: number })
  | (Envelope & { kind: "withdrawal_failed"; withdrawalId: string; userId: string; amount: number; reason: string });

const DATE_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/** A data field that is missing or has the wrong shape. */
class Malformed extends Error {}

/** Typed access to the data object of one event; every accessor throws Malformed for a field it cannot accept. */
class Fields {
  constructor(private readonly data: Record<string, unknown>) {}

  private reject(name: string, expectation = "is missing or invalid"): never {
    throw new Malformed(`data.${name} ${expectation}`);
  }

  raw(name: string): unknown {
    return this.data[name];
  }

  /** A string that passes `accept`. */
  string(name: string, accept: (value: string) => boolean): string {
    const value = this.data[name];
    return typeof value === "string" && accept(value) ? value : this.reject(name);
  }

  question(): string {
    return this.string("question", (value) => value.trim() !== "");
  }

  marketId(): string {
    const value = this.data["marketId"];
    return isMarketId(value) ? value.toLowerCase() : this.reject("marketId");
  }

  userId(name: string): string {
    const value = this.data[name];
    return isUserId(value) ? value : this.reject(name);
  }

  /** The id of a deposit or a withdrawal: a UUID, lower-cased. */
  uuid(name: string): string {
    return this.string(name, isUuid).toLowerCase();
  }

  positiveInteger(name: string): number {
    const value = this.data[name];
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : this.reject(name, "must be a positive integer");
  }

  dateTime(name: string): Date {
    const value = this.data[name];
    if (typeof value === "string" && DATE_TIME_PATTERN.test(value)) {
      const parsed = new Date(value);
      if (!Number.isNaN(parsed.getTime())) return parsed;
    }
    return this.reject(name, "is not an RFC 3339 date-time");
  }

  creditAmount(): number {
    const value = this.data["amount"];
    return isCreditAmount(value) ? value : this.reject("amount", `must be a whole number of credits from 1 to ${CREDIT_AMOUNT_MAX}`);
  }

  number(name: string): number {
    const value = this.data[name];
    return typeof value === "number" ? value : this.reject(name, "must be a number");
  }
}

type NoticeReader<Notice> = (envelope: Envelope, fields: Fields) => Notice;

// The fields are checked in a fixed order, so an event with several bad fields is always ignored for the same one.
const readMarketOpened: NoticeReader<MarketEventNotice> = (envelope, f) => {
  const question = f.question();
  const startingPrice = f.number("startingPrice");
  return {
    ...envelope,
    kind: "market_opened",
    facts: {
      marketId: f.marketId(),
      version: f.positiveInteger("version"),
      question,
      closeTime: f.dateTime("closeTime"),
      startingPriceMicro: decimalPriceToMicro(startingPrice, "data.startingPrice"),
      creatorId: f.userId("creatorId"),
      openedAt: f.dateTime("openedAt"),
    },
    fundingAmount: f.positiveInteger("fundingAmount"),
  };
};

const readMarketClosed: NoticeReader<MarketEventNotice> = (envelope, f) => ({
  ...envelope,
  kind: "market_closed",
  facts: { marketId: f.marketId(), version: f.positiveInteger("version"), closedAt: f.dateTime("closedAt") },
  closedBy: f.userId("closedBy"),
});

const readMarketResolved: NoticeReader<MarketEventNotice> = (envelope, f) => {
  const outcome = f.raw("outcome");
  if (!isOutcome(outcome)) throw new Malformed("data.outcome must be YES, NO or INVALID");
  return {
    ...envelope,
    kind: "market_resolved",
    facts: { marketId: f.marketId(), version: f.positiveInteger("version"), outcome, resolvedAt: f.dateTime("resolvedAt"), creatorId: f.userId("creatorId") },
    resolvedBy: f.userId("resolvedBy"),
  };
};

const readDepositSucceeded: NoticeReader<PaymentEventNotice> = (envelope, f) => ({
  ...envelope,
  kind: "deposit_succeeded",
  depositId: f.uuid("depositId"),
  userId: f.userId("userId"),
  amount: f.creditAmount(),
});

const readWithdrawalFailed: NoticeReader<PaymentEventNotice> = (envelope, f) => {
  const reason = f.raw("reason");
  return {
    ...envelope,
    kind: "withdrawal_failed",
    withdrawalId: f.uuid("withdrawalId"),
    userId: f.userId("userId"),
    amount: f.creditAmount(),
    reason: typeof reason === "string" ? reason : "unknown",
  };
};

/** Runs the reader of the event's type; a field the reader cannot accept makes the whole event ignored. */
function readWith<Notice>(body: unknown, readers: ReadonlyMap<string, NoticeReader<Notice>>): Notice | IgnoredEvent {
  const read = readEnvelope(body, [...readers.keys()], true);
  if ("kind" in read) return read;
  const { envelope, data } = read;
  try {
    return readers.get(envelope.eventType)!(envelope, new Fields(data));
  } catch (error) {
    if (error instanceof Malformed || error instanceof DomainError) return ignored(error.message, envelope.eventId);
    throw error;
  }
}

const MARKET_READERS: ReadonlyMap<string, NoticeReader<MarketEventNotice>> = new Map([
  [MARKET_OPENED_TYPE, readMarketOpened],
  [MARKET_CLOSED_TYPE, readMarketClosed],
  [MARKET_RESOLVED_TYPE, readMarketResolved],
]);

const PAYMENT_READERS: ReadonlyMap<string, NoticeReader<PaymentEventNotice>> = new Map([
  [DEPOSIT_SUCCEEDED_TYPE, readDepositSucceeded],
  [WITHDRAWAL_FAILED_TYPE, readWithdrawalFailed],
]);

/** A message of the MARKETS stream. */
export function readMarketEvent(body: unknown): MarketEventNotice | IgnoredEvent {
  return readWith(body, MARKET_READERS);
}

/** A message of the PAYMENTS stream; only DepositSucceeded and WithdrawalFailed concern trading. */
export function readPaymentEvent(body: unknown): PaymentEventNotice | IgnoredEvent {
  return readWith(body, PAYMENT_READERS);
}
