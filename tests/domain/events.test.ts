import { describe, expect, it } from "vitest";
import type { EventContext } from "../../src/domain/events.js";
import {
  eventType,
  marketFundedEvent,
  marketSettledEvent,
  marketSubject,
  natsSubject,
  tradeExecutedEvent,
  withdrawalRefundedEvent,
  withdrawalSubject,
  yesPriceOf,
} from "../../src/domain/events.js";
import { eventErrors } from "../support/contracts.js";
import { CREATOR, MARKET_1, TENANT_A, TRADER } from "../support/fakes.js";

const AT = "2026-11-01T10:00:00.000Z";
const WITHDRAWAL = "018f3c1e-7a00-7000-8000-00000000a001";
const ctx: EventContext = { eventId: "00000000-0000-7000-8000-000000000001", tenantId: TENANT_A, now: new Date(AT), correlationId: "corr-1", causationId: "req-1" };

const tradeInput = {
  tradeId: "018f3c1e-7a00-7000-8000-00000000f001",
  marketId: MARKET_1,
  userId: TRADER,
  kind: "buy" as const,
  sharesMicro: 10,
  costMicro: 6,
  averagePriceMicro: 600_000,
  tradeSequence: 4,
  executedAt: AT,
};

describe("yesPriceOf", () => {
  it.each([
    ["YES", 300_000, 300_000],
    ["YES", 10_000, 10_000],
    ["NO", 300_000, 700_000],
    ["NO", 990_000, 10_000],
  ] as const)("a %s price of %i is %i as the price of YES", (side, price, expected) => {
    expect(yesPriceOf(side, price)).toBe(expected);
  });
});

describe("subjects and types", () => {
  it("names the event type by service, event and version", () => {
    expect(eventType("MarketFunded")).toBe("si.chance.trading.MarketFunded.v1");
  });

  it("puts the tenant last in the NATS subject", () => {
    expect(natsSubject("TradeExecuted", TENANT_A)).toBe(`chance.trading.TradeExecuted.${TENANT_A}`);
  });

  it("subjects an event by its market or withdrawal", () => {
    expect(marketSubject(MARKET_1)).toBe(`market/${MARKET_1}`);
    expect(withdrawalSubject(WITHDRAWAL)).toBe(`withdrawal/${WITHDRAWAL}`);
  });
});

describe("TradeExecuted", () => {
  it("carries the last price as the YES price for market-data, converted for a NO buy", () => {
    const yes = tradeExecutedEvent({ ...tradeInput, side: "YES", lastPriceMicro: 300_000 }, ctx);
    const no = tradeExecutedEvent({ ...tradeInput, side: "NO", lastPriceMicro: 300_000 }, ctx);
    expect([yes.data.yesPriceMicro, no.data.yesPriceMicro]).toEqual([300_000, 700_000]);
    expect(no.data.lastPriceMicro).toBe(300_000);
  });

  it("says of a sale that it is one, and the contract takes it with or without the kind", () => {
    const sale = tradeExecutedEvent({ ...tradeInput, kind: "sale", side: "NO", lastPriceMicro: 300_000 }, ctx);
    const { kind, ...withoutKind } = sale.data;

    expect([kind, sale.data.yesPriceMicro]).toEqual(["sale", 700_000]);
    expect(eventErrors("TradeExecutedEvent", sale)).toEqual([]);
    expect(eventErrors("TradeExecutedEvent", { ...sale, data: withoutKind })).toEqual([]);
    expect(eventErrors("TradeExecutedEvent", { ...sale, data: { ...sale.data, kind: "gift" } })).not.toEqual([]);
  });
});

describe("the four published events", () => {
  const events = {
    trade: tradeExecutedEvent({ ...tradeInput, side: "YES", lastPriceMicro: 600_000 }, ctx),
    funded: marketFundedEvent({ marketId: MARKET_1, creatorId: CREATOR, amount: 30, fundedAt: AT }, ctx),
    settled: marketSettledEvent(
      { marketId: MARKET_1, outcome: "NO", creatorId: CREATOR, payoutTotalMicro: 1, payoutCount: 1, returnedToCreatorMicro: 2, settledAt: AT },
      ctx,
    ),
    refunded: withdrawalRefundedEvent({ withdrawalId: WITHDRAWAL, userId: TRADER, amount: 25, refundedAt: AT }, ctx),
  };

  it("fill the CloudEvents envelope from the context", () => {
    expect(events.trade).toMatchObject({
      specversion: "1.0",
      id: ctx.eventId,
      source: "/chance/trading",
      type: "si.chance.trading.TradeExecuted.v1",
      datacontenttype: "application/json",
      time: AT,
      tenantid: TENANT_A,
      correlationid: "corr-1",
      causationid: "req-1",
    });
  });

  it.each([
    ["trade", "TradeExecuted", `market/${MARKET_1}`],
    ["funded", "MarketFunded", `market/${MARKET_1}`],
    ["settled", "MarketSettled", `market/${MARKET_1}`],
    ["refunded", "WithdrawalRefunded", `withdrawal/${WITHDRAWAL}`],
  ] as const)("%s has the %s type and subject %s", (key, name, subject) => {
    expect(events[key].type).toBe(eventType(name));
    expect(events[key].subject).toBe(subject);
  });

  it("hand the payload through unchanged", () => {
    expect(events.refunded.data).toEqual({ withdrawalId: WITHDRAWAL, userId: TRADER, amount: 25, refundedAt: AT });
    expect(events.funded.data).toEqual({ marketId: MARKET_1, creatorId: CREATOR, amount: 30, fundedAt: AT });
  });

  it.each([
    ["TradeExecutedEvent", "trade"],
    ["MarketFundedEvent", "funded"],
    ["MarketSettledEvent", "settled"],
    ["WithdrawalRefundedEvent", "refunded"],
  ] as const)("match %s in contracts/asyncapi.yaml", (schema, key) => {
    expect(eventErrors(schema, events[key])).toEqual([]);
  });

  it("match the contract for a market settled as INVALID", () => {
    const refunds = marketSettledEvent({ marketId: MARKET_1, outcome: "INVALID", creatorId: CREATOR, payoutTotalMicro: 1, payoutCount: 1, returnedToCreatorMicro: 2, settledAt: AT }, ctx);
    expect(refunds.data.outcome).toBe("INVALID");
    expect(eventErrors("MarketSettledEvent", refunds)).toEqual([]);
  });

  it("are checked by a schema that can fail", () => {
    expect(eventErrors("MarketFundedEvent", events.trade)).not.toEqual([]);
    expect(eventErrors("MarketFundedEvent", { ...events.funded, data: { ...events.funded.data, extra: 1 } })).not.toEqual([]);
  });
});
