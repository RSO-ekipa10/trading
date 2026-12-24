import type { MarketEventNotice, PaymentEventNotice } from "../domain/consumed.js";
import type { TradeKind } from "../domain/events.js";
import type { Fill } from "../domain/ledger.js";
import type { MarketStatus } from "../domain/market-state.js";
import type { Offer } from "../domain/order-book.js";
import type { TenantCreatedNotice, TenantStatusNotice } from "../domain/tenant.js";
import type { Outcome, Side } from "../domain/units.js";
import type { Actor, ServiceCaller } from "./ports.js";

// What callers (the web layer, the consumers, startup code) hold of the use cases. Every use case is a class in its own
// file next to this one; the composition root wires the classes and callers see only the contracts below. Failures are
// the errors of ./errors.ts. `amount` is whole credits, every other quantity is in micro-units.

/** One operation: a typed input in, an answer out. */
export interface UseCase<Input, Output> {
  execute(input: Input): Promise<Output>;
}

// --- Operations: seed credits and the ledger check ---

export type GrantCreditsInput = {
  tenantId: string;
  userId: string;
  /** The business key: a grant id credits at most once. */
  grantId: string;
  reason: string;
  /** Whole credits. */
  amount: number;
};

/** Test credits for a local run. Errors: ValidationFailed, TenantNotReady. */
export type GrantCreditsUseCase = UseCase<GrantCreditsInput, "granted" | "duplicate">;

export type ReplayInput = {
  tenantId: string;
  /** Replace the stored projections with the replayed ones. */
  rebuild: boolean;
};

export type ProjectionDifference = {
  streamId: string;
  marketId?: string | undefined;
  /** "unfoldable": the stream's events break an invariant; `expected` then holds the message. */
  what: "missing" | "extra" | "balance" | "version" | "owner" | "position" | "unfoldable";
  expected: unknown;
  actual: unknown;
};

export type ReplayReport = {
  tenantId: string;
  /** Events read and streams folded. */
  events: number;
  streams: number;
  /** Empty when the stored projections equal the replay of the ledger. */
  differences: ProjectionDifference[];
  /** True only when the projections were actually rewritten. */
  rebuilt: boolean;
};

/** Folds the tenant's ledger and compares it with the stored accounts and positions, optionally rebuilding them. */
export type ReplayLedgerUseCase = UseCase<ReplayInput, ReplayReport>;

// --- Consumed events ---

export type ProvisionTenantResult = "provisioned" | "duplicate";

/** TenantCreated: register the tenant and make its tables, once per event. */
export type ProvisionTenantUseCase = UseCase<TenantCreatedNotice, ProvisionTenantResult>;

/** "duplicate": the event id was in the inbox already. "stale": its version is not above the one the tenant holds. */
export type ChangeTenantStatusResult = "applied" | "stale" | "duplicate";

/**
 * TenantSuspended and TenantReactivated: in one transaction record the event in the inbox, register the tenant if its
 * TenantCreated has not been handled yet, and apply the status when its version is above the stored one.
 */
export type ChangeTenantStatusUseCase = UseCase<TenantStatusNotice, ChangeTenantStatusResult>;

/** "settled" is "applied" for a MarketResolved that also settled the market. */
export type MarketEventResult = "applied" | "filled" | "stale" | "settled" | "duplicate";

/**
 * MarketOpened, MarketClosed and MarketResolved of markets: each updates the market copy, and MarketResolved settles
 * the market exactly once. Each runs in one transaction with its inbox entry.
 */
export type RecordMarketEventUseCase = UseCase<MarketEventNotice, MarketEventResult>;

/** "no_debit": a failed withdrawal that was never debited here; logged, nothing refunded or published. */
export type PaymentEventResult = "credited" | "refunded" | "duplicate" | "no_debit";

/** DepositSucceeded (credited once per deposit) and WithdrawalFailed (refunded once, WithdrawalRefunded published). */
export type RecordPaymentEventUseCase = UseCase<PaymentEventNotice, PaymentEventResult>;

// --- Public API: what a trader or a tenant admin asks of the market ---

export type QuoteInput = {
  actor: Actor;
  marketId: string;
  /** "YES" or "NO"; the domain checks it. */
  side: string;
  /** Whole credits to spend. */
  amount: number;
};

export type Quote = {
  marketId: string;
  side: Side;
  amount: number;
  /** One entry per level of the book the buy would use, cheapest first. */
  fills: Fill[];
  sharesMicro: number;
  costMicro: number;
  /** The price paid per share on average, and the price of the dearest level used. */
  averagePriceMicro: number;
  worstPriceMicro: number;
  /** The market's trade sequence the quote was made on. */
  tradeSequence: number;
  quotedAt: Date;
};

/**
 * Prices a buy without placing it; traders and tenant admins.
 * Errors: ValidationFailed, NotFound, MarketNotOpen, Conflict insufficient_liquidity, TenantNotReady.
 */
export type GetQuoteUseCase = UseCase<QuoteInput, Quote>;

export type PlaceOrderInput = QuoteInput & {
  /** The Idempotency-Key header as it came; the use case checks its form. */
  idempotencyKey: string | undefined;
  /** Buy only when the average price is at or below this (microcredits per share). */
  maxAveragePriceMicro?: number | undefined;
};

export type OrderResult = {
  tradeId: string;
  marketId: string;
  side: Side;
  amount: number;
  fills: Fill[];
  sharesMicro: number;
  costMicro: number;
  averagePriceMicro: number;
  worstPriceMicro: number;
  /** The market's trade sequence after this trade, so a chart can wait for it. */
  tradeSequence: number;
  executedAt: Date;
  /** The balance and the position after the trade, read from the write model. */
  balanceMicro: number;
  position: { marketId: string; yesMicro: number; noMicro: number };
};

export type PlacedOrder = {
  result: OrderResult;
  /** True when the Idempotency-Key had completed before: the stored result is returned and nothing was bought again. */
  replayed: boolean;
};

/**
 * A trader's buy for exactly `amount` credits from the cheapest offers, fill or kill, in one transaction; tenant admins
 * are refused. A completed key answers with its stored result before the runtime rules apply, so a retry of an
 * executed order still succeeds after ORDER_AMOUNT_MAX was lowered, ORDERS_ENABLED switched off or the tenant suspended.
 * Errors: Forbidden, ValidationFailed, NotFound, MarketNotOpen, InsufficientCredits, Conflict insufficient_liquidity,
 * PriceLimitExceeded, IdempotencyKeyReused, OrdersPaused, ConcurrentUpdate, TenantNotReady, TenantSuspended.
 */
export type PlaceOrderUseCase = UseCase<PlaceOrderInput, PlacedOrder>;

export type SaleQuoteInput = {
  actor: Actor;
  marketId: string;
  /** The side to sell, "YES" or "NO"; the domain checks it. */
  side: string;
  /** Microshares to sell. */
  sharesMicro: number;
};

export type SaleQuote = {
  marketId: string;
  /** The side sold. */
  side: Side;
  sharesMicro: number;
  /** What the sale would add to the balance: sharesMicro - costMicro. */
  proceedsMicro: number;
  /** Received per share sold, rounded down. */
  averagePriceMicro: number;
  /** What as many shares of the other side cost, level by level. */
  costMicro: number;
  fills: Fill[];
  /** The market's trade sequence the quote was made on. */
  tradeSequence: number;
  quotedAt: Date;
};

/**
 * Prices a sale without placing it; traders and tenant admins.
 * Errors: ValidationFailed, NotFound, MarketNotOpen, Conflict insufficient_liquidity, TenantNotReady.
 */
export type GetSaleQuoteUseCase = UseCase<SaleQuoteInput, SaleQuote>;

export type SellSharesInput = SaleQuoteInput & {
  /** The Idempotency-Key header as it came; the use case checks its form. */
  idempotencyKey: string | undefined;
  /** Sell only when the proceeds are at least this (microcredits). */
  minProceedsMicro?: number | undefined;
};

export type SaleResult = Omit<SaleQuote, "quotedAt"> & {
  tradeId: string;
  /** The market's trade sequence after this trade. */
  tradeSequence: number;
  executedAt: Date;
  balanceMicro: number;
  position: { marketId: string; yesMicro: number; noMicro: number };
};

export type PlacedSale = {
  result: SaleResult;
  /** True when the Idempotency-Key had completed before and nothing was sold again. */
  replayed: boolean;
};

/**
 * A trader's sale of shares it holds, fill or kill, in one transaction; tenant admins are refused. Orders and sales
 * share the user's Idempotency-Keys, and a completed key answers as for an order.
 * Errors: Forbidden, ValidationFailed, NotFound, MarketNotOpen, Conflict insufficient_shares or insufficient_liquidity,
 * ProceedsBelowMinimum, IdempotencyKeyReused, OrdersPaused, ConcurrentUpdate, TenantNotReady, TenantSuspended.
 */
export type SellSharesUseCase = UseCase<SellSharesInput, PlacedSale>;

export type PortfolioInput = {
  actor: Actor;
  /** At most this many recent trades and, separately, payouts (1 to 100, default 20). */
  limit?: number | undefined;
};

/** A market the caller holds shares in. The market's fields are null while trading knows nothing of the market. */
export type PortfolioPosition = {
  marketId: string;
  yesMicro: number;
  noMicro: number;
  question: string | null;
  status: MarketStatus | null;
  closeTime: Date | null;
};

/** A buy or a sale of the caller. */
export type TradeEntry = {
  tradeId: string;
  marketId: string;
  kind: TradeKind;
  /** The side bought, or the side sold. */
  side: Side;
  sharesMicro: number;
  /** What the shares bought cost; for a sale, those of the other side. */
  costMicro: number;
  /** What a sale added to the balance; null for a buy. */
  proceedsMicro: number | null;
  /** Per share: paid for a buy, rounded up; received for a sale, rounded down. */
  averagePriceMicro: number;
  tradeSequence: number;
  executedAt: Date;
};

/**
 * Credits that came back from a settled market: "winnings" for winning shares (also zero for a losing position),
 * "refund" for what the caller paid into a market resolved INVALID, "returned" for what the bot account of a market the
 * caller funded still held. `outcome` is null for "returned".
 */
export type PayoutEntry = {
  marketId: string;
  kind: "winnings" | "refund" | "returned";
  amountMicro: number;
  outcome: Outcome | null;
  paidAt: Date;
};

/** A market the tenant admin funded, from the market copy. */
export type FundedMarket = {
  marketId: string;
  question: string | null;
  status: MarketStatus | null;
  fundingMicro: number | null;
  /** What the bot account handed back at settlement; null until then. */
  returnedMicro: number | null;
  settledAt: Date | null;
};

export type Portfolio = {
  balanceMicro: number;
  /** The whole credits a withdrawal could take now. */
  withdrawableCredits: number;
  positions: PortfolioPosition[];
  /** Newest first. */
  recentTrades: TradeEntry[];
  /** Newest first. */
  payouts: PayoutEntry[];
  /** Null for a trader. */
  fundedMarkets: FundedMarket[] | null;
};

/**
 * The caller's balance, positions, recent trades and payouts, and for a tenant admin the markets funded. A user
 * without an account gets zeros. Errors: ValidationFailed, TenantNotReady.
 */
export type GetPortfolioUseCase = UseCase<PortfolioInput, Portfolio>;

/** What the public web application needs. */
export interface TradingUseCases {
  getQuote: GetQuoteUseCase;
  placeOrder: PlaceOrderUseCase;
  getSaleQuote: GetSaleQuoteUseCase;
  sellShares: SellSharesUseCase;
  getPortfolio: GetPortfolioUseCase;
}

// --- Internal API (the internal port, services only) ---

export type FundMarketInput = {
  caller: ServiceCaller;
  tenantId: string;
  marketId: string;
  creatorId: string;
  /** The Idempotency-Key header; it must equal `marketId`. */
  idempotencyKey: string | undefined;
  /** Whole credits. */
  amount: number;
};

export type MarketFunding = {
  marketId: string;
  amount: number;
  fundedAt: Date;
};

export type FundMarketResult = {
  funding: MarketFunding;
  /** True for the funding itself, false for a repeat that was answered from its key. */
  created: boolean;
};

/**
 * Markets opens a market by funding it from its creator's credits, which become pairs in the market's bot account.
 * Only a completed funding is stored under the key; a refusal leaves nothing behind.
 * Errors: ValidationFailed, InsufficientCredits, Conflict market_closed, IdempotencyKeyReused.
 */
export type FundMarketUseCase = UseCase<FundMarketInput, FundMarketResult>;

export type DebitInput = {
  caller: ServiceCaller;
  tenantId: string;
  userId: string;
  withdrawalId: string;
  /** The optional Idempotency-Key header; when given it must equal `withdrawalId`. */
  idempotencyKey: string | undefined;
  /** Whole credits. */
  amount: number;
};

/** Both answers are final and kept under the withdrawal id: a repeat gets the same one. */
export type DebitResult = { kind: "debited" | "insufficient_credits"; withdrawalId: string };

/** The debit of a withdrawal for payments. Errors: ValidationFailed, IdempotencyKeyReused. */
export type DebitWithdrawalUseCase = UseCase<DebitInput, DebitResult>;

// The market maker's endpoints. The bot's offers live in trading (ADR-019, ADR-041).

export type PageOf<T> = {
  items: T[];
  /** Opaque; pass it back to get the page after this one. Null on the last page. */
  nextCursor: string | null;
};

/** A market copy as the market maker sees it. */
export type BotMarket = {
  marketId: string;
  tenantId: string;
  status: MarketStatus;
  version: number;
  closeTime: Date | null;
  startingPriceMicro: number | null;
  fundingMicro: number | null;
  tradeSequence: number;
};

export type ListOpenMarketsInput = {
  caller: ServiceCaller;
  /** A page of at most this many markets (1 to 500, default 100). */
  limit?: number | undefined;
  cursor?: string | undefined;
};

/** The open markets of every tenant, by tenant id and then market id. Errors: ValidationFailed. */
export type ListOpenMarketsUseCase = UseCase<ListOpenMarketsInput, PageOf<BotMarket>>;

export type BotBookInput = {
  caller: ServiceCaller;
  marketId: string;
};

export type BotBook = {
  market: BotMarket;
  /** The market's bot account: its credits and both holdings. */
  holdings: { balanceMicro: number; yesMicro: number; noMicro: number };
  offers: Offer[];
  /** The market's trade sequence now, which the next ReplaceBotOrders must send as `basedOnSequence`. */
  tradeSequence: number;
  /**
   * The trade sequence the resting offers were priced on, null without offers. For information only: a fill leaves it
   * as it was, so after a trade it is behind `tradeSequence`.
   */
  offersPricedOnSequence: number | null;
  /** The offers per side trading accepts now (`MAX_OFFERS_PER_SIDE`); a replacement with more is refused. */
  maxOffersPerSide: number;
};

/** The tenant comes from the market directory. Errors: ValidationFailed, NotFound. */
export type GetBotBookUseCase = UseCase<BotBookInput, BotBook>;

export type ReplaceBotOrdersInput = BotBookInput & {
  /** Must equal the market's trade sequence now (`BotBook.tradeSequence`). */
  basedOnSequence: number;
  /** The shape was checked by the web layer; the domain checks the rest. */
  offers: unknown;
};

/**
 * Replaces all offers of one market in one transaction; only that market's bot account is read, the ledger is not
 * written. The offers are accepted while the copy is funded or open: markets funds before it announces MarketOpened, so
 * the bot may quote before trading has handled that event, while orders wait for "open".
 * Errors: ValidationFailed (also crossed_offers), NotFound, Conflict stale_sequence, market_not_open, insufficient_holdings.
 */
export type ReplaceBotOrdersUseCase = UseCase<ReplaceBotOrdersInput, BotBook>;

/** What the internal web application needs. */
export interface InternalUseCases {
  fundMarket: FundMarketUseCase;
  debitWithdrawal: DebitWithdrawalUseCase;
  listOpenMarkets: ListOpenMarketsUseCase;
  getBotBook: GetBotBookUseCase;
  replaceBotOrders: ReplaceBotOrdersUseCase;
}
