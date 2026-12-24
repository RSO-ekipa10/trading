import { MICROS_PER_UNIT, subMicro } from "./units.js";
import type { Outcome, Side } from "./units.js";

// Public integration events of trading, as CloudEvents 1.0 in structured JSON like the ones markets and tenants
// publish (ADR-053). contracts/asyncapi.yaml holds the shapes. The ledger's own event types never leave trading; a
// public event is stored in the same transaction as the ledger events it describes. Payloads carry ids and numbers,
// never names or e-mails. Money and shares are micro-units (units.ts); only `amount` fields are whole credits, as
// payments and markets send them.

// Payloads

/**
 * The market is settled: the winning shares are paid (for INVALID, the traders are refunded instead) and the creator got
 * back what the bot account held.
 */
export interface MarketSettledData {
  outcome: Outcome;
  marketId: string;
  creatorId: string;
  settledAt: string;
  /** Paid to users for winning shares, or refunded to them. */
  payoutTotalMicro: number;
  payoutCount: number;
  returnedToCreatorMicro: number;
}

/** The credits of a failed withdrawal are back in the balance (payments' proposal, its asyncapi.yaml). */
export interface WithdrawalRefundedData {
  userId: string;
  withdrawalId: string;
  refundedAt: string;
  /** Whole credits, the amount the debit took. */
  amount: number;
}

/** The creator's funding became pairs in the market's bot account. */
export interface MarketFundedData {
  marketId: string;
  creatorId: string;
  fundedAt: string;
  /** Whole credits, as in the funding call and markets' fundingAmount. */
  amount: number;
}

export const TRADE_KINDS = ["buy", "sale"] as const;
export type TradeKind = (typeof TRADE_KINDS)[number];

/**
 * A trade against the bot's offers. A sale buys shares of the other side from them, and this describes that buy: the
 * book and the price move as for any buy of `side`.
 */
export interface TradeExecutedData {
  marketId: string;
  tradeId: string;
  /** The trader's subject id: the buyer, or the seller of a sale. */
  userId: string;
  executedAt: string;
  /** The market's trade sequence after this trade (1, 2, ...); the bot sends it back as basedOnSequence. */
  tradeSequence: number;
  kind: TradeKind;
  /** The side bought from the bot's offers; for a sale the side other than the one sold. */
  side: Side;
  /** Microshares of `side` bought (the trade's share volume); a sale sells as many of the other side. */
  sharesMicro: number;
  /** Microcredits paid for them (the trade's credit volume). A seller received sharesMicro - costMicro. */
  costMicro: number;
  /** Of the side bought. */
  averagePriceMicro: number;
  /** The price of the most expensive level the trade used, of the side bought. */
  lastPriceMicro: number;
  /**
   * lastPriceMicro as the price of YES (market-data's price_yes). A YES buy keeps it; a NO buy gets 1 000 000 minus
   * it, since one YES share plus one NO share is worth exactly one credit.
   */
  yesPriceMicro: number;
}

/** What callers pass in: yesPriceMicro is derived here so that no caller can get the conversion wrong. */
export type TradeExecutedInput = Omit<TradeExecutedData, "yesPriceMicro">;

// Names, types and subjects

export type EventName = "TradeExecuted" | "MarketFunded" | "MarketSettled" | "WithdrawalRefunded";

export const EVENT_SOURCE = "/chance/trading";
export const SUBJECT_PREFIX = "chance.trading";

export const eventType = (name: EventName): string => `si.chance.trading.${name}.v1`;

/** NATS subject of an event: chance.trading.<Event>.<tenantId> (stream TRADING). */
export const natsSubject = (name: EventName, tenantId: string): string => [SUBJECT_PREFIX, name, tenantId].join(".");

export const marketSubject = (marketId: string): string => "market/" + marketId;

export const withdrawalSubject = (withdrawalId: string): string => "withdrawal/" + withdrawalId;

/** The price of YES that corresponds to `priceMicro` of `side`. */
export function yesPriceOf(side: Side, priceMicro: number): number {
  return side === "NO" ? subMicro(MICROS_PER_UNIT, priceMicro) : priceMicro;
}

// Envelope

/** What the caller knows about the event it is writing. */
export interface EventContext {
  eventId: string;
  tenantId: string;
  now: Date;
  correlationId: string;
  causationId: string;
}

export interface CloudEvent<TData> {
  specversion: "1.0";
  id: string;
  type: string;
  source: string;
  subject: string;
  datacontenttype: "application/json";
  time: string;
  /** Extension attributes: the tenant and the ids that tie the event to a request. */
  tenantid: string;
  correlationid: string;
  causationid: string;
  data: TData;
}

function wrap<TData>(name: EventName, subject: string, data: TData, ctx: EventContext): CloudEvent<TData> {
  return {
    specversion: "1.0",
    id: ctx.eventId,
    type: eventType(name),
    source: EVENT_SOURCE,
    subject,
    datacontenttype: "application/json",
    time: ctx.now.toISOString(),
    tenantid: ctx.tenantId,
    correlationid: ctx.correlationId,
    causationid: ctx.causationId,
    data,
  };
}

export function tradeExecutedEvent(input: TradeExecutedInput, ctx: EventContext): CloudEvent<TradeExecutedData> {
  const yesPriceMicro = yesPriceOf(input.side, input.lastPriceMicro);
  return wrap("TradeExecuted", marketSubject(input.marketId), { ...input, yesPriceMicro }, ctx);
}

export const marketFundedEvent = (data: MarketFundedData, ctx: EventContext): CloudEvent<MarketFundedData> =>
  wrap("MarketFunded", marketSubject(data.marketId), data, ctx);

export const marketSettledEvent = (data: MarketSettledData, ctx: EventContext): CloudEvent<MarketSettledData> =>
  wrap("MarketSettled", marketSubject(data.marketId), data, ctx);

export const withdrawalRefundedEvent = (data: WithdrawalRefundedData, ctx: EventContext): CloudEvent<WithdrawalRefundedData> =>
  wrap("WithdrawalRefunded", withdrawalSubject(data.withdrawalId), data, ctx);
