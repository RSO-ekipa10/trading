import { DomainError } from "./errors.js";
import { addMicro, isMicroQuantity, subMicro } from "./units.js";
import type { Side } from "./units.js";

// The ledger as an event store (ADR-005, ADR-056). Every movement of credits and shares is an event appended to
// one stream: a stream per user account ("account:<userId>") and a stream per market's bot account ("bot:<marketId>",
// owned by the market's creator). Balances and positions are projections: the fold of `evolve` over a stream, rebuilt
// by replay. These event types are internal and never leave trading; the public events (TradeExecuted, ...)
// are separate types written in the same transaction as the ledger events they describe.
// Quantities are micro-units (src/domain/units.ts).

export type AccountKind = "user" | "bot";

// Identities and stream ids ---------------------------------------------------------------------------------------

/** A user id is the identity provider's subject: 1 to 255 characters without control characters. */
const USER_ID_PATTERN = /^[^\p{Cc}]{1,255}$/u;
const MARKET_ID_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function isUserId(value: unknown): value is string {
  return typeof value === "string" && value === value.trim() && USER_ID_PATTERN.test(value);
}

export function parseUserId(value: unknown, field = "userId"): string {
  if (isUserId(value)) return value;
  throw new DomainError("invalid_user_id", `${field} must be 1 to 255 characters without control characters or surrounding spaces`, field);
}

export function isMarketId(value: unknown): value is string {
  return typeof value === "string" && MARKET_ID_PATTERN.test(value);
}

/** A market id is markets' UUID; returned in lower case. */
export function parseMarketId(value: unknown, field = "marketId"): string {
  if (isMarketId(value)) return value.toLowerCase();
  throw new DomainError("invalid_market_id", `${field} must be a UUID`, field);
}

export const USER_STREAM_PREFIX = "account:";
export const BOT_STREAM_PREFIX = "bot:";

export function userStreamId(userId: string): string {
  return USER_STREAM_PREFIX + parseUserId(userId);
}

export function botStreamId(marketId: string): string {
  return BOT_STREAM_PREFIX + parseMarketId(marketId);
}

/** The kind and owner key of a stream id, or null when it is not one of ours. */
export function parseStreamId(streamId: string): { kind: "user"; userId: string } | { kind: "bot"; marketId: string } | null {
  if (streamId.startsWith(USER_STREAM_PREFIX)) {
    const userId = streamId.slice(USER_STREAM_PREFIX.length);
    return isUserId(userId) ? { kind: "user", userId } : null;
  }
  if (!streamId.startsWith(BOT_STREAM_PREFIX)) return null;
  const marketId = streamId.slice(BOT_STREAM_PREFIX.length);
  // Stream ids are written in lower case only; a differently cased id is another string for the same market.
  return isMarketId(marketId) && marketId === marketId.toLowerCase() ? { kind: "bot", marketId } : null;
}

// Events ----------------------------------------------------------------------------------------------------------

/** One price level of a trade: `sharesMicro` bought at `priceMicro` for `costMicro`. */
export interface Fill {
  sharesMicro: number;
  priceMicro: number;
  costMicro: number;
}

// A buy is SharesBought on the trader's stream and a sale is SharesSold; either one is BotSharesSold on the bot's: one
// event per stream. PairsRedeemed turns pairs back into credits and is valid on both kinds of stream; no decision writes
// it yet.
export type LedgerEvent =
  /** Test credits: seed data only, never a starting bonus. Key: grantId. */
  | { type: "CreditsGranted"; data: { grantId: string; amountMicro: number; reason: string } }
  /** DepositSucceeded of payments, credited once per deposit. Key: depositId. */
  | { type: "DepositCredited"; data: { depositId: string; amountMicro: number } }
  /** The debit of a withdrawal, whole credits only. Key: withdrawalId. */
  | { type: "WithdrawalDebited"; data: { withdrawalId: string; amountMicro: number } }
  /** The compensation of a failed payout. Key: withdrawalId. */
  | { type: "WithdrawalRefunded"; data: { withdrawalId: string; amountMicro: number } }
  /** The creator's credits that fund a market. Key: marketId. */
  | { type: "MarketFundingPaid"; data: { marketId: string; amountMicro: number } }
  /** The funding became pairs in the bot account: amountMicro YES and amountMicro NO microshares. Key: marketId. */
  | { type: "BotFunded"; data: { marketId: string; creatorId: string; amountMicro: number } }
  /** A trader's buy from the bot's offers. Key: tradeId. */
  | { type: "SharesBought"; data: { tradeId: string; marketId: string; side: Side; sharesMicro: number; costMicro: number; tradeSequence: number; fills: Fill[] } }
  /**
   * A trader's sale: `sharesMicro` of `side` leave the position. As many shares of the other side are bought from the
   * bot's offers for `costMicro` (`fills`) and the pairs are redeemed, so `proceedsMicro` = sharesMicro - costMicro
   * comes in. One event, not a buy and a redemption: the buy alone would take a balance below its cost under zero.
   * Key: tradeId.
   */
  | { type: "SharesSold"; data: { tradeId: string; marketId: string; side: Side; sharesMicro: number; costMicro: number; proceedsMicro: number; tradeSequence: number; fills: Fill[] } }
  /**
   * The bot's side of a trade. When the bot holds fewer shares of `side` than it sells, it first turns credits into
   * `pairsCreatedMicro` new pairs (the trader's payment of this trade included); one event keeps every recorded state
   * non-negative. Key: tradeId.
   */
  | { type: "BotSharesSold"; data: { tradeId: string; side: Side; sharesMicro: number; costMicro: number; pairsCreatedMicro: number; tradeSequence: number } }
  /** Pairs turned back into credits, 1 microcredit per pair. Key: `<redemptionId>/<streamId>`. */
  | { type: "PairsRedeemed"; data: { redemptionId: string; marketId: string; pairsMicro: number } }
  /** Resolution of a user's position: winning microshares pay 1 microcredit each, losing ones vanish. Key: marketId. */
  | { type: "PositionSettled"; data: { marketId: string; outcome: Side; yesMicro: number; noMicro: number; payoutMicro: number } }
  /** The bot account's own winning shares paid out at resolution. Key: marketId. */
  | { type: "BotSettled"; data: { marketId: string; outcome: Side; yesMicro: number; noMicro: number; payoutMicro: number } }
  /** What the bot account still held after its own payout, returned to the creator's account. Key: marketId. */
  | { type: "HoldingsReturned"; data: { marketId: string; amountMicro: number } }
  /** The bot account's credits leave for the creator (the other half of HoldingsReturned). Key: marketId. */
  | { type: "BotHoldingsReturned"; data: { marketId: string; creatorId: string; amountMicro: number } }
  /**
   * A user's position in a market resolved INVALID: the shares are voided and `refundMicro` comes back, which is
   * `paidMicro` less `returnedMicro`, never below zero, cut in proportion when the market held less (ADR-060). Key: marketId.
   */
  | { type: "PositionRefunded"; data: { marketId: string; yesMicro: number; noMicro: number; paidMicro: number; returnedMicro: number; refundMicro: number } }
  /**
   * The bot account of a market resolved INVALID: its shares are voided, the credit behind every pair of the market
   * (`releasedMicro`) comes in and the refunds go out; BotHoldingsReturned takes the rest. Key: marketId.
   */
  | { type: "BotVoided"; data: { marketId: string; yesMicro: number; noMicro: number; releasedMicro: number; refundedMicro: number } };

export type LedgerEventType = LedgerEvent["type"];

/** Who and what caused an event: ids only, never personal data. */
export interface LedgerMeta {
  correlationId: string;
  causationId: string;
  /** The user subject, a service client ("client:payments") or "system" for a consumed event. */
  actor: string;
}

// Account state ---------------------------------------------------------------------------------------------------

export interface Holding {
  yesMicro: number;
  noMicro: number;
}

export const EMPTY_HOLDING: Holding = Object.freeze({ yesMicro: 0, noMicro: 0 });

/**
 * The state of one account: the projection of its stream. `positions` holds only the markets that were loaded or that
 * the events touched; a caller loads every market its decision touches, because the projection is saved with the
 * absolute values of exactly these positions.
 */
export interface AccountState {
  streamId: string;
  kind: AccountKind;
  /** The version of the last event folded in; 0 before the first event (the expected version of the next append). */
  version: number;
  balanceMicro: number;
  positions: Readonly<Record<string, Holding>>;
  /** The user subject; for a bot account the market's creator, who gets its holdings back. Null only before BotFunded. */
  ownerId: string | null;
  /** The market of a bot account; null for a user account. */
  marketId: string | null;
}

function blankAccount(streamId: string, kind: AccountKind, ownerId: string | null, marketId: string | null): AccountState {
  return { streamId, kind, version: 0, balanceMicro: 0, positions: {}, ownerId, marketId };
}

export function emptyUserAccount(userId: string): AccountState {
  return blankAccount(userStreamId(userId), "user", userId, null);
}

/** A bot account before its BotFunded event; `creatorId` is known from the funding call or the market's copy. */
export function emptyBotAccount(marketId: string, creatorId: string | null = null): AccountState {
  const id = parseMarketId(marketId);
  return blankAccount(botStreamId(id), "bot", creatorId, id);
}

/** The empty state a stream starts from, given its id alone (replay). */
export function initialStateOf(streamId: string): AccountState {
  const parsed = parseStreamId(streamId);
  if (parsed === null) throw new DomainError("invariant_violated", `Unknown stream id ${streamId}`);
  return parsed.kind === "user" ? emptyUserAccount(parsed.userId) : emptyBotAccount(parsed.marketId);
}

export function holdingOf(state: AccountState, marketId: string): Holding {
  return state.positions[marketId] ?? EMPTY_HOLDING;
}

/** The positions a projection compares or saves: markets where the account holds no shares are left out. */
export function nonEmptyPositions(state: AccountState): Record<string, Holding> {
  const entries = Object.entries(state.positions).filter(([, holding]) => holding.yesMicro !== 0 || holding.noMicro !== 0);
  return Object.fromEntries(entries.map(([marketId, holding]) => [marketId, { ...holding }]));
}

// Applying events -------------------------------------------------------------------------------------------------

function invariant(condition: boolean, message: string): void {
  if (!condition) throw new DomainError("invariant_violated", message);
}

/** A balance or a holding after a change; below zero it means a bug or corrupt data. */
function nonNegative(value: number, what: string, state: AccountState): number {
  invariant(isMicroQuantity(value), `${what} of ${state.streamId} would be ${value}: balances and holdings never go below zero`);
  return value;
}

function changeBalance(state: AccountState, delta: number): AccountState {
  return { ...state, balanceMicro: nonNegative(addMicro(state.balanceMicro, delta), "The balance", state) };
}

function changeHolding(state: AccountState, marketId: string, yesDelta: number, noDelta: number): AccountState {
  const { yesMicro, noMicro } = holdingOf(state, marketId);
  const holding: Holding = {
    yesMicro: nonNegative(addMicro(yesMicro, yesDelta), "The YES holding", state),
    noMicro: nonNegative(addMicro(noMicro, noDelta), "The NO holding", state),
  };
  return { ...state, positions: { ...state.positions, [marketId]: holding } };
}

/** The YES and NO share of an amount that belongs to one side. */
function onSide(side: Side, amount: number): [yes: number, no: number] {
  return side === "YES" ? [amount, 0] : [0, amount];
}

function belongsToMarket(state: AccountState, marketId: string, type: LedgerEventType): void {
  invariant(state.marketId === marketId, `${type} of market ${marketId} cannot be applied to ${state.streamId}`);
}

/**
 * A settlement or refund closes the whole recorded position, so the event must carry exactly what the account holds;
 * the balance changes by `deltaMicro` and the position is emptied.
 */
function closePosition(state: AccountState, data: { marketId: string; yesMicro: number; noMicro: number }, deltaMicro: number, type: LedgerEventType): AccountState {
  const held = holdingOf(state, data.marketId);
  invariant(held.yesMicro === data.yesMicro && held.noMicro === data.noMicro, `${type} of ${data.marketId} does not match the ${state.kind === "bot" ? "holdings" : "position"} of ${state.streamId}`);
  return changeHolding(changeBalance(state, deltaMicro), data.marketId, -data.yesMicro, -data.noMicro);
}

type DataOf<T extends LedgerEventType> = Extract<LedgerEvent, { type: T }>["data"];

/** What the ledger knows about one event type. */
interface EventRule<T extends LedgerEventType> {
  /** The kinds of stream that may hold the event. */
  on: readonly AccountKind[];
  /** The business key: the ledger table holds UNIQUE (type, business_key), the last guard against doing a thing twice. */
  key(data: DataOf<T>, streamId: string): string;
  /** The state after the event, before the version moves. */
  apply(state: AccountState, data: DataOf<T>): AccountState;
}

const credit = (state: AccountState, data: { amountMicro: number }) => changeBalance(state, data.amountMicro);
const debit = (state: AccountState, data: { amountMicro: number }) => changeBalance(state, -data.amountMicro);

const RULES: { [T in LedgerEventType]: EventRule<T> } = {
  CreditsGranted: { on: ["user"], key: (d) => d.grantId, apply: credit },
  DepositCredited: { on: ["user"], key: (d) => d.depositId, apply: credit },
  // A debit and its refund are different types, so one withdrawal id may key both.
  WithdrawalDebited: { on: ["user"], key: (d) => d.withdrawalId, apply: debit },
  WithdrawalRefunded: { on: ["user"], key: (d) => d.withdrawalId, apply: credit },
  MarketFundingPaid: { on: ["user"], key: (d) => d.marketId, apply: debit },
  SharesBought: {
    on: ["user"],
    key: (d) => d.tradeId,
    apply: (state, d) => {
      const [yes, no] = onSide(d.side, d.sharesMicro);
      return changeHolding(changeBalance(state, -d.costMicro), d.marketId, yes, no);
    },
  },
  SharesSold: {
    on: ["user"],
    key: (d) => d.tradeId,
    apply: (state, d) => {
      invariant(
        isMicroQuantity(d.sharesMicro) && isMicroQuantity(d.costMicro) && isMicroQuantity(d.proceedsMicro) && subMicro(d.sharesMicro, d.costMicro) === d.proceedsMicro,
        `SharesSold of ${state.streamId} needs proceeds equal to the shares sold less the cost of the other side`,
      );
      // The other side is bought and redeemed at once, so its holding does not move.
      const [yes, no] = onSide(d.side, d.sharesMicro);
      return changeHolding(changeBalance(state, d.proceedsMicro), d.marketId, -yes, -no);
    },
  },
  // Unique per market and owner, so the key carries the stream.
  PositionSettled: { on: ["user"], key: (d, streamId) => `${d.marketId}/${streamId}`, apply: (state, d) => closePosition(state, d, d.payoutMicro, "PositionSettled") },
  HoldingsReturned: { on: ["user"], key: (d) => d.marketId, apply: credit },
  BotFunded: {
    on: ["bot"],
    key: (d) => d.marketId,
    apply: (state, d) => {
      belongsToMarket(state, d.marketId, "BotFunded");
      return changeHolding({ ...state, ownerId: d.creatorId }, d.marketId, d.amountMicro, d.amountMicro);
    },
  },
  BotSharesSold: {
    on: ["bot"],
    key: (d) => d.tradeId,
    apply: (state, d) => {
      // The trader's payment comes in and the missing pairs are created first, then the shares leave: one atomic step.
      const pairs = d.pairsCreatedMicro;
      const [yes, no] = onSide(d.side, d.sharesMicro);
      return changeHolding(changeBalance(state, subMicro(d.costMicro, pairs)), state.marketId ?? "", pairs - yes, pairs - no);
    },
  },
  BotSettled: {
    on: ["bot"],
    key: (d) => d.marketId,
    apply: (state, d) => {
      belongsToMarket(state, d.marketId, "BotSettled");
      return closePosition(state, d, d.payoutMicro, "BotSettled");
    },
  },
  BotHoldingsReturned: {
    on: ["bot"],
    key: (d) => d.marketId,
    apply: (state, d) => {
      belongsToMarket(state, d.marketId, "BotHoldingsReturned");
      return debit(state, d);
    },
  },
  PositionRefunded: {
    on: ["user"],
    key: (d, streamId) => `${d.marketId}/${streamId}`,
    apply: (state, d) => {
      invariant(isMicroQuantity(d.refundMicro), `PositionRefunded of ${state.streamId} needs a refund of zero or more`);
      return closePosition(state, d, d.refundMicro, "PositionRefunded");
    },
  },
  BotVoided: {
    on: ["bot"],
    key: (d) => d.marketId,
    apply: (state, d) => {
      belongsToMarket(state, d.marketId, "BotVoided");
      invariant(isMicroQuantity(d.releasedMicro) && isMicroQuantity(d.refundedMicro), `BotVoided of ${state.streamId} needs amounts of zero or more`);
      // One change of the balance: the released credits cover the refunds that leave with them.
      return closePosition(state, d, subMicro(d.releasedMicro, d.refundedMicro), "BotVoided");
    },
  },
  PairsRedeemed: {
    on: ["user", "bot"],
    // One redemption may write this event on the user's and on the bot's stream in one transaction, so the key names the
    // stream; a redemption id alone would collide on UNIQUE (type, business_key).
    key: (d, streamId) => `${d.redemptionId}/${streamId}`,
    apply: (state, d) => {
      if (state.kind === "bot") belongsToMarket(state, d.marketId, "PairsRedeemed");
      return changeHolding(changeBalance(state, d.pairsMicro), d.marketId, -d.pairsMicro, -d.pairsMicro);
    },
  },
};

/** The rule of an event's type; the table is keyed by type, so the data it receives is the event's own. */
function ruleOf(event: LedgerEvent): EventRule<LedgerEventType> {
  return RULES[event.type] as unknown as EventRule<LedgerEventType>;
}

const typesOn = (kind: AccountKind): LedgerEventType[] => (Object.keys(RULES) as LedgerEventType[]).filter((type) => RULES[type].on.includes(kind));

/** The event types a user stream may hold, and those a bot stream may hold (PairsRedeemed is on both lists). */
export const USER_EVENT_TYPES: readonly LedgerEventType[] = typesOn("user");
export const BOT_EVENT_TYPES: readonly LedgerEventType[] = typesOn("bot");
export const LEDGER_EVENT_TYPES: readonly LedgerEventType[] = Object.keys(RULES) as LedgerEventType[];

/**
 * The business key of an event: the ledger table holds UNIQUE (type, business_key), the last guard against crediting a
 * deposit, debiting or refunding a withdrawal, funding or settling a market twice.
 */
export function businessKeyOf(streamId: string, event: LedgerEvent): string {
  return ruleOf(event).key(event.data, streamId);
}

/**
 * Applies one event to the state of its stream (pure). Throws DomainError invariant_violated when the event does not
 * belong to the stream or would take a balance or a holding below zero; `version` grows by one.
 */
export function evolve(state: AccountState, event: LedgerEvent): AccountState {
  const rule = ruleOf(event);
  invariant(rule.on.includes(state.kind), `${event.type} belongs to a ${rule.on.join(" or ")} stream, not to ${state.streamId}`);
  return { ...rule.apply(state, event.data), version: state.version + 1 };
}

/** Folds events into a state, in order. */
export function evolveAll(state: AccountState, events: readonly LedgerEvent[]): AccountState {
  return events.reduce(evolve, state);
}

/** The projection of a whole stream from its first event (replay). */
export function replayStream(streamId: string, events: readonly LedgerEvent[]): AccountState {
  return evolveAll(initialStateOf(streamId), events);
}
