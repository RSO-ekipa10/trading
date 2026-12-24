import { DomainError } from "./errors.js";
import { decision } from "./accounts.js";
import { holdingOf } from "./ledger.js";
import {
  MICROS_PER_UNIT,
  addMicro,
  subMicro,
  costOfShares,
  sharesForBudget,
  averagePriceMicro,
  averageWithin,
  creditsToMicro,
  wholeCredits,
  isMicroQuantity,
  isSide,
  parsePriceMicro,
  mulDivFloor,
  otherSide,
} from "./units.js";
import type { StreamDecision } from "./accounts.js";
import type { AccountState, Fill, Holding } from "./ledger.js";
import type { Side } from "./units.js";

// The order book of a market (ADR-019, ADR-041) holds only the bot's resting offers, a short list per side. A trader's
// buy is a market order: it takes the cheapest offers first, everything in one transaction, and spends exactly its
// amount or nothing (fill or kill: an amount the offers cannot absorb is refused, naming the largest one they can).
// A sale buys too: a YES and a NO share together always pay 1 credit, so S shares of a side are sold by buying S shares
// of the other side and redeeming the S pairs.

const SIDES: readonly Side[] = ["YES", "NO"];

export interface Offer {
  side: Side;
  /** Microcredits per share, on the grid of units.ts (0.01 .. 0.99). */
  priceMicro: number;
  /** Microshares offered at that price, at least 1. */
  sharesMicro: number;
}

/** The most offers per side the bot may rest; the runtime setting MAX_OFFERS_PER_SIDE stays within it. */
export const MAX_OFFERS_PER_SIDE_LIMIT = 50;

const sharesOnSide = (holding: Holding, side: Side): number => (side === "YES" ? holding.yesMicro : holding.noMicro);

// Reading the book

/** YES before NO, cheapest first within a side: the order the book is stored and shown in. */
export function sortOffers(offers: readonly Offer[]): Offer[] {
  const rank = (side: Side): number => SIDES.indexOf(side);
  return [...offers].sort((a, b) => rank(a.side) - rank(b.side) || a.priceMicro - b.priceMicro);
}

/** The offers of one side, cheapest first. */
export function offersOf(offers: readonly Offer[], side: Side): Offer[] {
  return sortOffers(offers.filter((offer) => offer.side === side));
}

/** What all offers of one side cost together: the most a buy of that side can spend. */
export function liquidityMicro(offers: readonly Offer[], side: Side): number {
  let total = 0;
  for (const { sharesMicro, priceMicro } of offersOf(offers, side)) total = addMicro(total, costOfShares(sharesMicro, priceMicro));
  return total;
}

// Planning a buy

export interface BuyPlan {
  side: Side;
  /** The amount of the order in microcredits; a plan always spends all of it. */
  budgetMicro: number;
  /** The whole book after the buy (both sides): used levels reduced, emptied levels removed. */
  remaining: Offer[];
  /** One entry per level used, cheapest first. */
  fills: Fill[];
  /** The price of the last (most expensive) level that was used. */
  worstPriceMicro: number;
  /** ceil(cost x 10^6 / shares). */
  averagePriceMicro: number;
  costMicro: number;
  sharesMicro: number;
}

const total = (fills: readonly Fill[], key: "sharesMicro" | "costMicro"): number => fills.reduce((sum, fill) => addMicro(sum, fill[key]), 0);

/**
 * Spends exactly `budgetMicro` on `levels` (one side, cheapest first): whole levels while the budget covers them, then
 * floor(budget x 10^6 / price) microshares of the next one. Those cost exactly what is left, because the rest is below
 * the price of one share and so ceil(shares x price / 10^6) equals it.
 */
function spendBudget(levels: readonly Offer[], budgetMicro: number): Fill[] {
  const fills: Fill[] = [];
  let left = budgetMicro;
  for (const { priceMicro, sharesMicro: offered } of levels) {
    if (left === 0) break;
    const wholeCost = costOfShares(offered, priceMicro);
    const takesWhole = wholeCost <= left;
    const sharesMicro = takesWhole ? offered : sharesForBudget(left, priceMicro);
    if (sharesMicro === 0) break;
    const costMicro = takesWhole ? wholeCost : costOfShares(sharesMicro, priceMicro);
    fills.push({ priceMicro, sharesMicro, costMicro });
    left = subMicro(left, costMicro);
  }
  if (left !== 0) throw new DomainError("invariant_violated", `A buy left ${left} microcredits unspent although the offers could absorb them`);
  return fills;
}

/** The book with the filled shares of `side` taken off; emptied levels disappear. */
function bookAfter(offers: readonly Offer[], side: Side, fills: readonly Fill[]): Offer[] {
  const taken = new Map(fills.map((fill) => [fill.priceMicro, fill.sharesMicro]));
  return sortOffers(offers)
    .map((offer) => {
      const shares = offer.side === side ? taken.get(offer.priceMicro) : undefined;
      return shares === undefined ? offer : { ...offer, sharesMicro: offer.sharesMicro - shares };
    })
    .filter((offer) => offer.sharesMicro > 0);
}

/**
 * Plans a buy of `budgetMicro` on `side` from the cheapest offer up. If the offers cannot absorb the whole amount:
 * insufficient_liquidity, with `maxAmount` the most whole credits they can take.
 */
export function planBuy(offers: readonly Offer[], side: Side, budgetMicro: number): BuyPlan {
  if (!isMicroQuantity(budgetMicro) || budgetMicro < 1) throw new DomainError("invalid_amount", "The amount must be positive", "amount");
  const capacity = liquidityMicro(offers, side);
  if (capacity < budgetMicro) {
    throw new DomainError("insufficient_liquidity", "The offers of the market maker cannot fill this amount now", "amount", { maxAmount: wholeCredits(capacity) });
  }
  const fills = spendBudget(offersOf(offers, side), budgetMicro);
  const sharesMicro = total(fills, "sharesMicro");
  const costMicro = total(fills, "costMicro");
  return {
    side,
    budgetMicro,
    remaining: bookAfter(offers, side, fills),
    fills,
    worstPriceMicro: fills.at(-1)?.priceMicro ?? 0,
    averagePriceMicro: averagePriceMicro(costMicro, sharesMicro) ?? 0,
    costMicro,
    sharesMicro,
  };
}

/** A quote (GET /v1/trading/quote): the plan of a buy of `credits` now, without any change. */
export const quoteBuy = (offers: readonly Offer[], side: Side, credits: number): BuyPlan => planBuy(offers, side, creditsToMicro(credits));

// Planning a sale

export interface SalePlan {
  /** The side sold. */
  side: Side;
  /** Microshares sold, and as many of the other side bought. */
  sharesMicro: number;
  /** The whole book after the sale (both sides). */
  remaining: Offer[];
  /** The levels of the other side used, cheapest first. */
  fills: Fill[];
  /** The price of the dearest level used, of the side bought. */
  worstPriceMicro: number;
  /** What the shares of the other side cost. */
  costMicro: number;
  /** sharesMicro - costMicro: what comes to the seller. */
  proceedsMicro: number;
  /** floor(proceeds x 10^6 / shares): received per share sold. */
  averagePriceMicro: number;
}

/** Takes exactly `sharesMicro` from `levels` (one side, cheapest first), which must hold at least that many. */
function takeShares(levels: readonly Offer[], sharesMicro: number): Fill[] {
  const fills: Fill[] = [];
  let left = sharesMicro;
  for (const { priceMicro, sharesMicro: offered } of levels) {
    if (left === 0) break;
    const taken = Math.min(left, offered);
    fills.push({ priceMicro, sharesMicro: taken, costMicro: costOfShares(taken, priceMicro) });
    left = subMicro(left, taken);
  }
  return fills;
}

/**
 * Plans a sale of `sharesMicro` of `side` (also the sale quote). If the offers of the other side hold fewer shares:
 * insufficient_liquidity, with `maxSharesMicro`. Each fill's cost rounds up, so the rounding stays in the bot's favour,
 * and every price is below 1 credit, so the proceeds are never negative.
 */
export function planSale(offers: readonly Offer[], side: Side, sharesMicro: number): SalePlan {
  if (!isMicroQuantity(sharesMicro) || sharesMicro < 1) throw new DomainError("invalid_shares", "sharesMicro must be a positive safe integer", "sharesMicro");
  const bought = otherSide(side);
  const levels = offersOf(offers, bought);
  // BigInt: offers that are each valid can add up past the range of exact integers.
  const offered = levels.reduce((sum, offer) => sum + BigInt(offer.sharesMicro), 0n);
  if (offered < BigInt(sharesMicro)) {
    throw new DomainError("insufficient_liquidity", "The offers of the market maker cannot take these shares now", "sharesMicro", { maxSharesMicro: Number(offered) });
  }
  const fills = takeShares(levels, sharesMicro);
  const costMicro = total(fills, "costMicro");
  const proceedsMicro = subMicro(sharesMicro, costMicro);
  return {
    side,
    sharesMicro,
    remaining: bookAfter(offers, bought, fills),
    fills,
    worstPriceMicro: fills.at(-1)?.priceMicro ?? 0,
    costMicro,
    proceedsMicro,
    averagePriceMicro: mulDivFloor(proceedsMicro, MICROS_PER_UNIT, sharesMicro),
  };
}

// Deciding a buy

export interface BuyInput {
  marketId: string;
  tradeId: string;
  /** The market's trade sequence after this trade (the stored one + 1). */
  tradeSequence: number;
  offers: readonly Offer[];
  side: Side;
  /** Whole credits to spend (the order's amount). */
  credits: number;
  /** Fill only if the average price stays at or below this; null for no limit. */
  maxAveragePriceMicro: number | null;
  /** The buyer's user account. */
  trader: AccountState;
  /** The market's bot account, with the market's holding loaded. */
  bot: AccountState;
}

export interface BuyDecision {
  plan: BuyPlan;
  /** Pairs the bot created from its credits for this trade (0 when its holding sufficed). */
  pairsCreatedMicro: number;
  bot: StreamDecision;
  trader: StreamDecision;
}

interface Trade {
  tradeId: string;
  side: Side;
  sharesMicro: number;
  costMicro: number;
  tradeSequence: number;
}

/**
 * The bot's side of a trade: it delivers `sharesMicro` of `side` for `costMicro`, first creating the pairs it lacks
 * from its credits (the payment included). A backed book never fails this check.
 */
function deliverFromBot(bot: AccountState, trade: Trade, field: "amount" | "sharesMicro"): { decision: StreamDecision; pairsCreatedMicro: number } {
  const held = sharesOnSide(holdingOf(bot, bot.marketId ?? ""), trade.side);
  const pairsCreatedMicro = Math.max(0, subMicro(trade.sharesMicro, held));
  if (addMicro(bot.balanceMicro, trade.costMicro) < pairsCreatedMicro) {
    throw new DomainError("insufficient_holdings", "The bot account cannot deliver these shares", field);
  }
  const { tradeId, side, sharesMicro, costMicro, tradeSequence } = trade;
  return {
    decision: decision(bot, [{ type: "BotSharesSold", data: { tradeId, side, sharesMicro, costMicro, pairsCreatedMicro, tradeSequence } }]),
    pairsCreatedMicro,
  };
}

function assertParties(trader: AccountState, bot: AccountState, marketId: string): void {
  if (trader.kind !== "user") throw new DomainError("invariant_violated", `${trader.streamId} is not a user account`);
  if (bot.kind !== "bot" || bot.marketId !== marketId) {
    throw new DomainError("invariant_violated", `${bot.streamId} is not the bot account of ${marketId}`);
  }
}

/**
 * A trader's buy, decided on the states of both accounts: the trader pays exactly `credits`, the bot delivers
 * the planned microshares, first creating the pairs it lacks from its credits (the payment included).
 * Errors: insufficient_credits (balance), insufficient_liquidity (offers), price_limit_exceeded,
 * insufficient_holdings (a book that was not backed; the bot account never goes below zero).
 */
export function decideBuy(input: BuyInput): BuyDecision {
  const { trader, bot, marketId, side, tradeId, tradeSequence, maxAveragePriceMicro } = input;
  assertParties(trader, bot, marketId);

  const budgetMicro = creditsToMicro(input.credits);
  if (budgetMicro > trader.balanceMicro) {
    throw new DomainError("insufficient_credits", "The balance is lower than the amount", "amount", { withdrawableCredits: wholeCredits(trader.balanceMicro) });
  }
  const plan = planBuy(input.offers, side, budgetMicro);
  const { sharesMicro, costMicro, fills } = plan;
  if (maxAveragePriceMicro !== null && !averageWithin(costMicro, sharesMicro, maxAveragePriceMicro)) {
    throw new DomainError("price_limit_exceeded", "The average price would be above maxAveragePriceMicro", "maxAveragePriceMicro", {
      averagePriceMicro: plan.averagePriceMicro,
      maxAveragePriceMicro,
    });
  }

  const delivery = deliverFromBot(bot, { tradeId, side, sharesMicro, costMicro, tradeSequence }, "amount");
  return {
    trader: decision(trader, [{ type: "SharesBought", data: { tradeId, marketId, side, sharesMicro, costMicro, tradeSequence, fills } }]),
    bot: delivery.decision,
    plan,
    pairsCreatedMicro: delivery.pairsCreatedMicro,
  };
}

// Deciding a sale

export interface SaleInput {
  marketId: string;
  tradeId: string;
  /** The market's trade sequence after this trade (the stored one + 1). */
  tradeSequence: number;
  offers: readonly Offer[];
  /** The side sold. */
  side: Side;
  sharesMicro: number;
  /** Sell only if the proceeds are at least this; null for no limit (a sale still has to return something). */
  minProceedsMicro: number | null;
  /** The seller's user account, with the market's position loaded. */
  trader: AccountState;
  /** The market's bot account, with the market's holding loaded. */
  bot: AccountState;
}

export interface SaleDecision {
  plan: SalePlan;
  pairsCreatedMicro: number;
  bot: StreamDecision;
  trader: StreamDecision;
}

/**
 * A trader's sale, decided on the states of both accounts: the trader gives up `sharesMicro` of `side` for the
 * proceeds, and the bot delivers as many shares of the other side, which are redeemed with them.
 * Errors: insufficient_shares (the position), insufficient_liquidity (offers), proceeds_below_minimum,
 * insufficient_holdings (a book that was not backed).
 */
export function decideSale(input: SaleInput): SaleDecision {
  const { trader, bot, marketId, side, sharesMicro, tradeId, tradeSequence } = input;
  assertParties(trader, bot, marketId);

  const heldMicro = sharesOnSide(holdingOf(trader, marketId), side);
  if (sharesMicro > heldMicro) {
    throw new DomainError("insufficient_shares", `The position holds fewer ${side} shares than the sale`, "sharesMicro", { heldMicro });
  }
  const plan = planSale(input.offers, side, sharesMicro);
  const { costMicro, proceedsMicro, fills } = plan;
  // Shares are never given away for nothing.
  const minProceedsMicro = input.minProceedsMicro ?? 1;
  if (proceedsMicro < minProceedsMicro) {
    throw new DomainError("proceeds_below_minimum", "The proceeds would be below minProceedsMicro, which is at least 1", "minProceedsMicro", {
      proceedsMicro,
      minProceedsMicro,
    });
  }

  const delivery = deliverFromBot(bot, { tradeId, side: otherSide(side), sharesMicro, costMicro, tradeSequence }, "sharesMicro");
  return {
    trader: decision(trader, [{ type: "SharesSold", data: { tradeId, marketId, side, sharesMicro, costMicro, proceedsMicro, tradeSequence, fills } }]),
    bot: delivery.decision,
    plan,
    pairsCreatedMicro: delivery.pairsCreatedMicro,
  };
}

// The bot's replacement book

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** One entry of a replacement book, validated; `index` only names the field in the error. */
function parseOffer(item: unknown, index: number): Offer {
  const field = `offers[${index}]`;
  if (!isObject(item)) throw new DomainError("invalid_offers", `${field} must be an object`, field);
  const side = item["side"];
  if (!isSide(side)) throw new DomainError("invalid_side", `${field}.side must be YES or NO`, `${field}.side`);
  const priceMicro = parsePriceMicro(item["priceMicro"], `${field}.priceMicro`);
  const sharesMicro = item["sharesMicro"];
  if (!isMicroQuantity(sharesMicro) || sharesMicro < 1) {
    throw new DomainError("invalid_shares", `${field}.sharesMicro must be a positive safe integer`, `${field}.sharesMicro`);
  }
  return { side, priceMicro, sharesMicro };
}

/**
 * Checks a replacement book from the bot (PUT bot-orders): each offer is {side, priceMicro, sharesMicro} with a price
 * on the grid (outside 0.01 .. 0.99 is refused) and at least one microshare; one offer per side and price; at most
 * `maxPerSide` per side; and the cheapest YES and the cheapest NO together cost at least 1 credit, because a pair bought
 * for less than 1 pays 1 at resolution whatever the outcome (crossed_offers). An empty list cancels every offer.
 */
export function parseOffers(raw: unknown, maxPerSide: number): Offer[] {
  if (!Array.isArray(raw)) throw new DomainError("invalid_offers", "offers must be an array", "offers");

  const taken = new Set<string>();
  const offers = raw.map((item: unknown, index) => {
    const offer = parseOffer(item, index);
    const slot = `${offer.side}:${offer.priceMicro}`;
    if (taken.has(slot)) throw new DomainError("invalid_offers", `offers[${index}] repeats the price ${offer.priceMicro} of side ${offer.side}`, `offers[${index}]`);
    taken.add(slot);
    return offer;
  });

  for (const side of SIDES) {
    const count = offers.filter((offer) => offer.side === side).length;
    if (count > maxPerSide) throw new DomainError("invalid_offers", `At most ${maxPerSide} offers per side are allowed (${side}: ${count})`, "offers");
  }

  const [bestYes, bestNo] = SIDES.map((side) => offersOf(offers, side)[0]);
  if (bestYes && bestNo && bestYes.priceMicro + bestNo.priceMicro < MICROS_PER_UNIT) {
    throw new DomainError("crossed_offers", "The cheapest YES and the cheapest NO offer together cost less than 1 credit", "offers", {
      yesPriceMicro: bestYes.priceMicro,
      noPriceMicro: bestNo.priceMicro,
    });
  }
  return sortOffers(offers);
}

/**
 * The bot can never sell more than its account holds: per side, the offered microshares must not exceed the shares it
 * holds plus the pairs its credits can create. A book that passes this check can always be filled, because every fill
 * adds the trader's payment to the credits and so the backing of the other offers never shrinks.
 */
export function assertOffersBacked(offers: readonly Offer[], bot: AccountState): void {
  if (bot.kind !== "bot" || bot.marketId === null) throw new DomainError("invariant_violated", `${bot.streamId} is not a bot account`);
  const holding = holdingOf(bot, bot.marketId);
  for (const side of SIDES) {
    // BigInt: offers that are each valid can add up past the range of exact integers, and that sum must come out as an
    // answer (409), never as an internal error.
    const offered = offersOf(offers, side).reduce((sum, offer) => sum + BigInt(offer.sharesMicro), 0n);
    const deliverable = BigInt(sharesOnSide(holding, side)) + BigInt(bot.balanceMicro);
    if (offered <= deliverable) continue;
    throw new DomainError("insufficient_holdings", `The bot account cannot back ${offered} offered microshares of ${side} (it can deliver ${deliverable})`, "offers", {
      side,
      offeredMicro: Number(offered),
      availableMicro: Number(deliverable),
    });
  }
}
