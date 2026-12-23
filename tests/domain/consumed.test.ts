import { describe, expect, it } from "vitest";
import {
  DEPOSIT_SUCCEEDED_TYPE,
  MARKET_CLOSED_TYPE,
  MARKET_OPENED_TYPE,
  MARKET_RESOLVED_TYPE,
  WITHDRAWAL_FAILED_TYPE,
  readMarketEvent,
  readPaymentEvent,
} from "../../src/domain/consumed.js";
import { CREATOR, MARKET_1, TENANT_A, TENANT_B, TRADER } from "../support/fakes.js";

const AT = "2026-11-01T10:00:00.000Z";
const EVENT_ID = "018f3c1e-7a00-7000-8000-00000000e001";
const PAYMENT_ID = "018f3c1e-7a00-7000-8000-00000000a001";

/** A parsed message as it arrives from NATS; `overrides` replaces top-level attributes. */
function message(type: string, data: unknown, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    specversion: "1.0",
    id: EVENT_ID,
    source: "/chance/x",
    type,
    subject: "x",
    time: AT,
    tenantid: TENANT_A.toUpperCase(),
    correlationid: "corr-9",
    data,
    ...overrides,
  };
}

describe("market events", () => {
  const opened = {
    marketId: MARKET_1.toUpperCase(),
    question: "Will it snow in Ljubljana?",
    closeTime: "2026-12-01T12:00:00Z",
    startingPrice: 0.55,
    fundingAmount: 30,
    creatorId: CREATOR,
    version: 3,
    openedAt: AT,
    somethingNew: "ignored",
  };
  const resolved = (outcome: string) => ({ marketId: MARKET_1, outcome, version: 5, resolvedAt: AT, resolvedBy: CREATOR, creatorId: CREATOR });

  describe("when well formed", () => {
    it("reads MarketOpened with the tenant from tenantid and the price in micro-units", () => {
      expect(readMarketEvent(message(MARKET_OPENED_TYPE, opened))).toMatchObject({
        kind: "market_opened",
        eventId: EVENT_ID,
        tenantId: TENANT_A,
        correlationId: "corr-9",
        fundingAmount: 30,
        facts: { marketId: MARKET_1, version: 3, startingPriceMicro: 550_000, creatorId: CREATOR, closeTime: new Date("2026-12-01T12:00:00Z") },
      });
    });

    it("reads MarketClosed", () => {
      const read = readMarketEvent(message(MARKET_CLOSED_TYPE, { marketId: MARKET_1, version: 4, closedAt: AT, closedBy: CREATOR }));
      expect(read).toMatchObject({ kind: "market_closed", closedBy: CREATOR, facts: { version: 4, closedAt: new Date(AT) } });
    });

    it("reads MarketResolved, and an empty correlation id as none", () => {
      const read = readMarketEvent(message(MARKET_RESOLVED_TYPE, resolved("NO"), { correlationid: "" }));
      expect(read).toMatchObject({ kind: "market_resolved", correlationId: null, facts: { outcome: "NO", version: 5, creatorId: CREATOR } });
    });
  });

  describe("when it cannot be trusted", () => {
    it("ignores a message that is no object, without an event id", () => {
      expect(readMarketEvent("text")).toEqual({ kind: "ignored", reason: "The message is not a JSON object", eventId: null });
    });

    it.each([
      ["another market event type", message("si.chance.markets.MarketDrafted.v1", {}), EVENT_ID],
      ["a CloudEvents version other than 1.0", message(MARKET_OPENED_TYPE, opened, { specversion: "0.3" }), EVENT_ID],
      ["a tenantid that is not a UUID", message(MARKET_OPENED_TYPE, opened, { tenantid: "acme" }), EVENT_ID],
      ["data that is no object", message(MARKET_OPENED_TYPE, opened, { data: "x" }), EVENT_ID],
      ["an id that is not a UUID", message(MARKET_OPENED_TYPE, opened, { id: "x" }), null],
    ])("ignores %s", (_label, body, eventId) => {
      expect(readMarketEvent(body)).toMatchObject({ kind: "ignored", eventId });
    });

    it.each([
      ["a price with more than six decimals of credit", { startingPrice: 0.555 }],
      ["a price given as text", { startingPrice: "0.55" }],
      ["a version of zero", { version: 0 }],
      ["a close time that is no date", { closeTime: "tomorrow" }],
      ["a market id that is no UUID", { marketId: "m-1" }],
      ["an empty creator", { creatorId: "" }],
      ["an empty question", { question: "" }],
      ["a data.tenantId of another tenant", { tenantId: TENANT_B }],
    ])("ignores MarketOpened with %s", (_label, change) => {
      expect(readMarketEvent(message(MARKET_OPENED_TYPE, { ...opened, ...change }))).toMatchObject({ kind: "ignored", eventId: EVENT_ID });
    });

    it.each(["MAYBE", "yes"])("ignores MarketResolved with the outcome %s", (outcome) => {
      expect(readMarketEvent(message(MARKET_RESOLVED_TYPE, resolved(outcome)))).toMatchObject({ kind: "ignored", eventId: EVENT_ID });
    });

    it("names the price that is no number before a bad market id", () => {
      const body = message(MARKET_OPENED_TYPE, { ...opened, startingPrice: "0.55", marketId: "m-1" });
      expect(readMarketEvent(body)).toMatchObject({ reason: "data.startingPrice must be a number" });
    });

    it("reads a resolution as INVALID", () => {
      expect(readMarketEvent(message(MARKET_RESOLVED_TYPE, resolved("INVALID")))).toMatchObject({ kind: "market_resolved", facts: { outcome: "INVALID" } });
    });

    it("says why an outcome is refused", () => {
      expect(readMarketEvent(message(MARKET_RESOLVED_TYPE, resolved("MAYBE")))).toMatchObject({ reason: "data.outcome must be YES, NO or INVALID" });
    });
  });

  it("does not swallow a failure that is not a malformed event", () => {
    const hostile = {
      get marketId(): string {
        throw new TypeError("not an event problem");
      },
    };
    expect(() => readMarketEvent(message(MARKET_CLOSED_TYPE, hostile))).toThrow(TypeError);
  });
});

describe("payment events", () => {
  it("reads DepositSucceeded in whole credits, with the id in lower case", () => {
    const body = message(DEPOSIT_SUCCEEDED_TYPE, { depositId: PAYMENT_ID.toUpperCase(), tenantId: TENANT_A, userId: TRADER, amount: 500, succeededAt: AT });
    expect(readPaymentEvent(body)).toMatchObject({ kind: "deposit_succeeded", depositId: PAYMENT_ID, userId: TRADER, amount: 500, tenantId: TENANT_A });
  });

  it("reads WithdrawalFailed with its reason", () => {
    const body = message(WITHDRAWAL_FAILED_TYPE, { withdrawalId: PAYMENT_ID, tenantId: TENANT_A, userId: TRADER, amount: 25, reason: "forced", failedAt: AT });
    expect(readPaymentEvent(body)).toMatchObject({ kind: "withdrawal_failed", withdrawalId: PAYMENT_ID, amount: 25, reason: "forced" });
  });

  it("ignores payment events trading does not act on", () => {
    expect(readPaymentEvent(message("si.chance.payments.DepositFailed.v1", {}))).toMatchObject({ kind: "ignored" });
  });

  const deposit = { depositId: PAYMENT_ID, userId: TRADER, amount: 5 };
  it.each([
    ["an amount of zero", { amount: 0 }],
    ["an amount above the limit", { amount: 1_000_001 }],
    ["a fractional amount", { amount: 2.5 }],
    ["a deposit id that is no UUID", { depositId: "d-1" }],
    ["a data.tenantId of another tenant", { tenantId: TENANT_B }],
  ])("ignores DepositSucceeded with %s", (_label, change) => {
    expect(readPaymentEvent(message(DEPOSIT_SUCCEEDED_TYPE, { ...deposit, ...change }))).toMatchObject({ kind: "ignored" });
  });
});
