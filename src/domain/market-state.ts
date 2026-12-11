import { DomainError } from "./errors.js";
import type { SettlementSummary } from "./settlement.js";
import type { Outcome } from "./units.js";

// trading's own copy of a market (EP-2, DM-12). It holds what trading needs without calling markets: status and close
// time to accept or refuse orders, the question for the portfolio, the starting price and funding for the market
// maker, and the market's trade sequence. The funding call and markets' lifecycle events write it, guarded by markets'
// version (DM-04): an event changes the status only with a version above the stored one, so a late or repeated event
// never rolls the market back. Either order of arrival works: funding first ("funded", version 0), or MarketOpened first.
// markets' lifecycle only moves forward and ends at resolved (DM-19), and so does the copy: an event never moves it to
// an earlier status whatever its version, and a resolved copy is final, with the outcome the ledger settled. An event
// that breaks this (a markets defect or a manual republish) counts as stale.

/** In lifecycle order; a status is "later" than the ones before it. */
export const MARKET_STATUSES = ["funded", "open", "closed", "resolved"] as const;
export type MarketStatus = (typeof MARKET_STATUSES)[number];

const stageOf = (status: MarketStatus): number => MARKET_STATUSES.indexOf(status);

/** Grouped by the lifecycle step that fills each field. */
export interface MarketState {
  marketId: string;
  /** "funded": the funding call arrived, MarketOpened not yet. */
  status: MarketStatus;
  /** markets' version of the last lifecycle event applied; 0 while only the funding call is known. */
  version: number;
  fundedAt: Date | null;
  /** Null until the funding call. */
  fundingMicro: number | null;
  /** From the funding call, MarketOpened or MarketResolved; null only for a market trading first saw as closed. */
  creatorId: string | null;
  openedAt: Date | null;
  /** From MarketOpened; null until it arrives. */
  question: string | null;
  closeTime: Date | null;
  startingPriceMicro: number | null;
  /** +1 for every trade; it orders the trades of a market (ADR-041). */
  tradeSequence: number;
  closedAt: Date | null;
  resolvedAt: Date | null;
  /** Set exactly when the market is resolved. */
  outcome: Outcome | null;
  payoutTotalMicro: number | null;
  returnedMicro: number | null;
  settledAt: Date | null;
  updatedAt: Date;
}

export interface OpenedFacts {
  marketId: string;
  version: number;
  creatorId: string;
  question: string;
  startingPriceMicro: number;
  closeTime: Date;
  openedAt: Date;
}

export interface ClosedFacts {
  marketId: string;
  version: number;
  closedAt: Date;
}

export interface ResolvedFacts {
  marketId: string;
  version: number;
  resolvedAt: Date;
  outcome: Outcome;
  creatorId: string;
}

/** "applied": status and version moved; "filled": only missing static fields of a late event; "stale": nothing. */
export type ApplyKind = "applied" | "filled" | "stale";

export interface Applied {
  state: MarketState;
  kind: ApplyKind;
}

// One line per lifecycle step, in the order of MarketState.
const emptyCopy = (marketId: string, now: Date): MarketState => ({
  marketId, status: "funded", version: 0,
  fundedAt: null, fundingMicro: null, creatorId: null,
  openedAt: null, question: null, closeTime: null, startingPriceMicro: null,
  tradeSequence: 0,
  closedAt: null,
  resolvedAt: null, outcome: null,
  payoutTotalMicro: null, returnedMicro: null, settledAt: null,
  updatedAt: now,
});

// Funding

/** The copy the funding call creates when no lifecycle event has arrived yet. */
export function newFundedMarket(marketId: string, creatorId: string, fundingMicro: number, now: Date): MarketState {
  return { ...emptyCopy(marketId, now), creatorId, fundingMicro, fundedAt: now };
}

/**
 * The funding call on a copy that exists already (MarketOpened came first). A closed or resolved market cannot be
 * funded any more (market_closed); a funded one is a programming error (repeats are answered from the idempotency key).
 */
export function recordFunding(state: MarketState, creatorId: string, fundingMicro: number, now: Date): MarketState {
  if (stageOf(state.status) >= stageOf("closed")) throw new DomainError("market_closed", `The market is ${state.status}`, "marketId");
  if (state.fundingMicro !== null) throw new DomainError("invariant_violated", `The market ${state.marketId} is funded already`);
  return { ...state, creatorId: state.creatorId ?? creatorId, fundingMicro, fundedAt: now, updatedAt: now };
}

// Lifecycle events

/**
 * Whether an event that leads to `target` with markets' `version` moves the stored copy: only with a higher version,
 * never to an earlier status, and never once the copy is resolved (a later MarketResolved would change the outcome that
 * was settled).
 */
function movesTo(state: MarketState, version: number, target: MarketStatus): boolean {
  if (state.status === "resolved" || version <= state.version) return false;
  return stageOf(target) >= stageOf(state.status);
}

/** Moves the copy (a new one when there is none) to `target`, or reports the event as stale. `fields` adds what the event brings. */
function advance(
  current: MarketState | null,
  event: { marketId: string; version: number },
  target: MarketStatus,
  now: Date,
  fields: (base: MarketState) => Partial<MarketState>,
): Applied {
  if (current !== null && !movesTo(current, event.version, target)) return { state: current, kind: "stale" };
  const base = current ?? emptyCopy(event.marketId, now);
  return { kind: "applied", state: { ...base, ...fields(base), status: target, version: event.version, updatedAt: now } };
}

const STATIC_FIELDS = ["question", "closeTime", "startingPriceMicro", "creatorId", "openedAt"] as const;

/** A MarketOpened that does not move the copy may still fill static fields that are empty; status and version stay. */
function fillGaps(state: MarketState, facts: OpenedFacts, now: Date): Applied {
  const gaps = STATIC_FIELDS.filter((field) => state[field] === null);
  if (gaps.length === 0) return { state, kind: "stale" };
  const fill = Object.fromEntries(gaps.map((field) => [field, facts[field]]));
  return { state: { ...state, ...fill, updatedAt: now }, kind: "filled" };
}

export function applyOpened(state: MarketState | null, facts: OpenedFacts, now: Date): Applied {
  const result = advance(state, facts, "open", now, (base) => ({
    question: facts.question,
    closeTime: facts.closeTime,
    startingPriceMicro: facts.startingPriceMicro,
    openedAt: facts.openedAt,
    creatorId: base.creatorId ?? facts.creatorId,
  }));
  return result.kind === "stale" ? fillGaps(result.state, facts, now) : result;
}

export function applyClosed(state: MarketState | null, facts: ClosedFacts, now: Date): Applied {
  return advance(state, facts, "closed", now, () => ({ closedAt: facts.closedAt }));
}

export function applyResolved(state: MarketState | null, facts: ResolvedFacts, now: Date): Applied {
  return advance(state, facts, "resolved", now, (base) => ({
    outcome: facts.outcome,
    resolvedAt: facts.resolvedAt,
    creatorId: base.creatorId ?? facts.creatorId,
  }));
}

// Orders and offers

/** The refusal shared by orders and offers: no funding yet, or the stored close time has passed. */
function fundingOrTimeRefusal(state: MarketState, now: Date): string | null {
  if (state.fundingMicro === null) return "The market is not funded yet";
  if (state.closeTime !== null && now >= state.closeTime) return "The market is past its close time";
  return null;
}

/**
 * Why the market takes no orders now, or null when it does: it must be open (MarketOpened processed, MarketClosed not
 * yet), funded, and before its stored close time.
 */
export function tradingRefusal(state: MarketState, now: Date): string | null {
  if (state.status === "funded") return "The market is not open yet";
  if (state.status !== "open") return `The market is ${state.status}`;
  return fundingOrTimeRefusal(state, now);
}

/**
 * Why the bot may not place offers now, or null when it may (PUT bot-orders, ADR-041). Wider than tradingRefusal: a
 * "funded" copy takes offers too. markets funds a market before it publishes MarketOpened (DM-19), so the market maker,
 * reacting to its own copy of MarketOpened, can get here before trading has processed it; its offers then rest until
 * the market opens, and orders still wait for "open". Never on a closed or resolved market, an unfunded one, or after
 * the stored close time.
 */
export function offerRefusal(state: MarketState, now: Date): string | null {
  if (stageOf(state.status) >= stageOf("closed")) return `The market is ${state.status}`;
  return fundingOrTimeRefusal(state, now);
}

function refuseWith(state: MarketState, reason: string | null): void {
  if (reason !== null) throw new DomainError("market_not_open", reason, "marketId", { marketStatus: state.status });
}

export const assertTradable = (state: MarketState, now: Date): void => refuseWith(state, tradingRefusal(state, now));

export const assertOffersAccepted = (state: MarketState, now: Date): void => refuseWith(state, offerRefusal(state, now));

// Trades and settlement

/** The copy after one more trade. */
export function withTrade(state: MarketState, now: Date): MarketState {
  return { ...state, tradeSequence: state.tradeSequence + 1, updatedAt: now };
}

/** A resolved market that has not been settled yet. */
export const needsSettlement = (state: MarketState): boolean => state.status === "resolved" && state.settledAt === null;

export function markSettled(state: MarketState, summary: SettlementSummary, now: Date): MarketState {
  if (!needsSettlement(state)) throw new DomainError("invariant_violated", `The market ${state.marketId} is not waiting for settlement`);
  const { payoutTotalMicro, returnedToCreatorMicro } = summary;
  return { ...state, settledAt: now, payoutTotalMicro, returnedMicro: returnedToCreatorMicro, updatedAt: now };
}
