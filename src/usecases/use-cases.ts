import type { MarketEventNotice, PaymentEventNotice } from "../domain/consumed.js";
import type { TenantCreatedNotice } from "../domain/tenant.js";
import type { ServiceCaller } from "./ports.js";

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
  what: "missing" | "extra" | "balance" | "version" | "position" | "unfoldable";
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

/** What the internal web application needs. */
export interface InternalUseCases {
  fundMarket: FundMarketUseCase;
  debitWithdrawal: DebitWithdrawalUseCase;
}
