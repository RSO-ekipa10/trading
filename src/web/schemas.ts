import { TRADE_KINDS } from "../domain/events.js";
import { MARKET_STATUSES } from "../domain/market-state.js";
import { MAX_OFFERS_PER_SIDE_LIMIT } from "../domain/order-book.js";
import { MAX_PRICE_MICRO, MIN_PRICE_MICRO, OUTCOMES, PRICE_STEP_MICRO, SIDES } from "../domain/units.js";
import { MAX_BOT_PAGE_SIZE, MAX_LIMIT_PRICE_MICRO, MAX_PORTFOLIO_LIMIT } from "../usecases/support.js";

// Route schemas. Input schemas validate; a response schema also whitelists what leaves, since the serializer drops
// every member it does not name, and writes the named ones in the order listed here.
const whole = { type: "integer" } as const;
const text = { type: "string" } as const;
const id = { type: "string", format: "uuid" } as const;
const timestamp = { type: "string", format: "date-time" } as const;

/** Whole credits, as the payments and markets services carry them. */
const credits = { type: "integer", minimum: 1, maximum: 1_000_000 } as const;
const userRef = { type: "string", minLength: 1, maxLength: 255 } as const;

function shape<const P extends Record<string, unknown>>(properties: P) {
  return { type: "object", properties } as const;
}

/** A request body that names every member it accepts and refuses any other. */
function strictBody<const P extends Record<string, unknown>>(required: readonly (keyof P & string)[], properties: P) {
  return { type: "object", additionalProperties: false, required, properties } as const;
}

// A problem may carry members beyond the fixed ones (RFC 9457), and lists the wrong fields of an invalid request.
export const problemSchema = {
  ...shape({
    type: text,
    title: text,
    status: whole,
    detail: text,
    instance: text,
    code: text,
    errors: { type: "array", items: shape({ field: text, message: text }) },
  }),
  additionalProperties: true,
} as const;

const failures = { "4xx": problemSchema, "5xx": problemSchema } as const;

const funding = shape({ marketId: id, amount: whole, fundedAt: timestamp });

const nullableWhole = { type: ["integer", "null"] } as const;
const side = { type: "string", enum: [...SIDES] } as const;

const botMarket = shape({
  marketId: id,
  tenantId: id,
  status: { type: "string", enum: [...MARKET_STATUSES] },
  version: whole,
  closeTime: { type: ["string", "null"] },
  startingPriceMicro: nullableWhole,
  fundingMicro: nullableWhole,
  tradeSequence: whole,
});

const botBook = shape({
  market: botMarket,
  holdings: shape({ balanceMicro: whole, yesMicro: whole, noMicro: whole }),
  offers: { type: "array", items: shape({ side, priceMicro: whole, sharesMicro: whole }) },
  tradeSequence: whole,
  offersPricedOnSequence: nullableWhole,
  maxOffersPerSide: whole,
});

const fill = shape({ priceMicro: whole, sharesMicro: whole, costMicro: whole });

const quote = shape({
  marketId: id,
  side,
  amount: whole,
  sharesMicro: whole,
  costMicro: whole,
  averagePriceMicro: whole,
  worstPriceMicro: whole,
  fills: { type: "array", items: fill },
  tradeSequence: whole,
  quotedAt: timestamp,
});

/** What the trader holds of the market once the trade is made. */
const position = shape({ marketId: id, yesMicro: whole, noMicro: whole });

const order = shape({
  tradeId: text,
  marketId: id,
  side,
  amount: whole,
  sharesMicro: whole,
  costMicro: whole,
  averagePriceMicro: whole,
  worstPriceMicro: whole,
  fills: { type: "array", items: fill },
  tradeSequence: whole,
  executedAt: timestamp,
  balanceMicro: whole,
  position,
});

/** Microshares or microcredits a request names. */
const positiveMicro = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER } as const;

const sold = {
  marketId: id,
  side,
  sharesMicro: whole,
  proceedsMicro: whole,
  averagePriceMicro: whole,
  costMicro: whole,
  fills: { type: "array", items: fill },
  tradeSequence: whole,
} as const;

const saleQuote = shape({ ...sold, quotedAt: timestamp });

const sale = shape({ tradeId: text, ...sold, executedAt: timestamp, balanceMicro: whole, position });

const nullableText = { type: ["string", "null"] } as const;
const nullableStatus = { type: ["string", "null"], enum: [...MARKET_STATUSES, null] } as const;

const portfolio = shape({
  balanceMicro: whole,
  withdrawableCredits: whole,
  positions: {
    type: "array",
    items: shape({ marketId: id, yesMicro: whole, noMicro: whole, question: nullableText, status: nullableStatus, closeTime: nullableText }),
  },
  recentTrades: {
    type: "array",
    items: shape({
      tradeId: text,
      marketId: id,
      kind: { type: "string", enum: [...TRADE_KINDS] },
      side,
      sharesMicro: whole,
      costMicro: whole,
      proceedsMicro: nullableWhole,
      averagePriceMicro: whole,
      tradeSequence: whole,
      executedAt: timestamp,
    }),
  },
  payouts: {
    type: "array",
    items: shape({
      marketId: id,
      kind: { type: "string", enum: ["winnings", "refund", "returned"] },
      amountMicro: whole,
      outcome: { type: ["string", "null"], enum: [...OUTCOMES, null] },
      paidAt: timestamp,
    }),
  },
  fundedMarkets: {
    type: ["array", "null"],
    items: shape({ marketId: id, question: nullableText, status: nullableStatus, fundingMicro: nullableWhole, returnedMicro: nullableWhole, settledAt: nullableText }),
  },
});

const marketPath = { type: "object", required: ["marketId"], properties: { marketId: id } } as const;

/** An offer the market maker sends. The domain checks the same grid again; this keeps malformed JSON out. */
const offerInput = strictBody(["side", "priceMicro", "sharesMicro"], {
  side,
  priceMicro: { type: "integer", minimum: MIN_PRICE_MICRO, maximum: MAX_PRICE_MICRO, multipleOf: PRICE_STEP_MICRO },
  sharesMicro: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
});

export const schemas = {
  health: {
    response: { 200: shape({ status: text }), ...failures },
  },

  // Internal API.
  fundMarket: {
    body: strictBody(["marketId", "tenantId", "creatorId", "amount"], { marketId: id, tenantId: id, creatorId: userRef, amount: credits }),
    response: { 200: funding, 201: funding, ...failures },
  },
  debitCredits: {
    body: strictBody(["withdrawalId", "tenantId", "userId", "amount"], { withdrawalId: id, tenantId: id, userId: userRef, amount: credits }),
    response: { 200: shape({ withdrawalId: id, status: text }), ...failures },
  },
  listOpenMarkets: {
    querystring: strictBody(["status"], {
      status: { type: "string", enum: ["open"] },
      limit: { type: "integer", minimum: 1, maximum: MAX_BOT_PAGE_SIZE },
      cursor: { type: "string", minLength: 1, maxLength: 512 },
    }),
    response: { 200: shape({ items: { type: "array", items: botMarket }, nextCursor: { type: ["string", "null"] } }), ...failures },
  },
  getBotBook: {
    params: marketPath,
    response: { 200: botBook, ...failures },
  },
  replaceBotOrders: {
    params: marketPath,
    body: strictBody(["basedOnSequence", "offers"], {
      basedOnSequence: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      offers: { type: "array", maxItems: 2 * MAX_OFFERS_PER_SIDE_LIMIT, items: offerInput },
    }),
    response: { 200: botBook, ...failures },
  },

  // Public API.
  getQuote: {
    querystring: strictBody(["marketId", "side", "amount"], { marketId: id, side, amount: credits }),
    response: { 200: quote, ...failures },
  },
  placeOrder: {
    body: strictBody(["marketId", "side", "amount"], {
      marketId: id,
      side,
      amount: credits,
      maxAveragePriceMicro: { type: "integer", minimum: 1, maximum: MAX_LIMIT_PRICE_MICRO },
    }),
    response: { 200: order, 201: order, ...failures },
  },
  getSaleQuote: {
    querystring: strictBody(["marketId", "side", "sharesMicro"], { marketId: id, side, sharesMicro: positiveMicro }),
    response: { 200: saleQuote, ...failures },
  },
  sellShares: {
    body: strictBody(["marketId", "side", "sharesMicro"], { marketId: id, side, sharesMicro: positiveMicro, minProceedsMicro: positiveMicro }),
    response: { 200: sale, 201: sale, ...failures },
  },
  localEvent: {
    body: { type: "object" },
    response: { 200: shape({ kind: text, result: text }), ...failures },
  },
  getPortfolio: {
    querystring: strictBody([], { limit: { type: "integer", minimum: 1, maximum: MAX_PORTFOLIO_LIMIT } }),
    response: { 200: portfolio, ...failures },
  },
};
