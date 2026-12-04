import type { MarketEventNotice, PaymentEventNotice } from "../domain/consumed.js";
import type { TenantCreatedNotice } from "../domain/tenant.js";
import type { ServiceCaller } from "./ports.js";

// The use cases as their callers (the web layer, consumers, startup code) see them. Each is a class in its own file
// next to this one. Callers depend on these interfaces; the composition root wires the classes. Failures are the
// errors of ./errors.ts. `amount` is whole credits, every other quantity is in micro-units.

// --- Consumed events ---

export type ProvisionTenantResult = "provisioned" | "duplicate";

/** TenantCreated: register the tenant and make its tables, once per event. */
export interface ProvisionTenantUseCase {
  execute(notice: TenantCreatedNotice): Promise<ProvisionTenantResult>;
}

/** "settled" is "applied" for a MarketResolved that also settled the market. */
export type MarketEventResult = "applied" | "filled" | "stale" | "settled" | "duplicate";

/**
 * MarketOpened, MarketClosed and MarketResolved of markets: each updates the market copy, and MarketResolved settles
 * the market exactly once. Each runs in one transaction with its inbox entry.
 */
export interface RecordMarketEventUseCase {
  execute(notice: MarketEventNotice): Promise<MarketEventResult>;
}

/** "no_debit": a failed withdrawal that was never debited here; logged, nothing refunded or published. */
export type PaymentEventResult = "credited" | "refunded" | "duplicate" | "no_debit";

/** DepositSucceeded (credited once per deposit) and WithdrawalFailed (refunded once, WithdrawalRefunded published). */
export interface RecordPaymentEventUseCase {
  execute(notice: PaymentEventNotice): Promise<PaymentEventResult>;
}

// --- Internal API (the internal port, services only) ---

export interface FundMarketInput {
  caller: ServiceCaller;
  /** The Idempotency-Key header; it must equal `marketId`. */
  idempotencyKey: string | undefined;
  marketId: string;
  tenantId: string;
  creatorId: string;
  /** Whole credits. */
  amount: number;
}

export interface MarketFunding {
  marketId: string;
  amount: number;
  fundedAt: Date;
}

export interface FundMarketResult {
  funding: MarketFunding;
  /** True for the funding itself, false for a repeat that was answered from its key. */
  created: boolean;
}

/**
 * Markets opens a market by funding it from its creator's credits, which become pairs in the market's bot account.
 * Only a completed funding is stored under the key; a refusal leaves nothing behind.
 * Errors: ValidationFailed, InsufficientCredits, Conflict market_closed, IdempotencyKeyReused.
 */
export interface FundMarketUseCase {
  execute(input: FundMarketInput): Promise<FundMarketResult>;
}

export interface DebitInput {
  caller: ServiceCaller;
  /** The optional Idempotency-Key header; when given it must equal `withdrawalId`. */
  idempotencyKey: string | undefined;
  withdrawalId: string;
  tenantId: string;
  userId: string;
  /** Whole credits. */
  amount: number;
}

/** Both answers are final and kept under the withdrawal id: a repeat gets the same one. */
export type DebitResult = { kind: "debited"; withdrawalId: string } | { kind: "insufficient_credits"; withdrawalId: string };

/** The debit of a withdrawal for payments. Errors: ValidationFailed, IdempotencyKeyReused. */
export interface DebitWithdrawalUseCase {
  execute(input: DebitInput): Promise<DebitResult>;
}

/** What the internal web application needs. */
export interface InternalUseCases {
  fundMarket: FundMarketUseCase;
  debitWithdrawal: DebitWithdrawalUseCase;
}

// --- Operations ---

export interface GrantCreditsInput {
  tenantId: string;
  userId: string;
  /** Whole credits. */
  amount: number;
  /** The business key: a grant id credits at most once. */
  grantId: string;
  reason: string;
}

/** Test credits for a local run. Errors: ValidationFailed, TenantNotReady. */
export interface GrantCreditsUseCase {
  execute(input: GrantCreditsInput): Promise<"granted" | "duplicate">;
}

export interface ReplayInput {
  tenantId: string;
  /** Replace the stored projections with the replayed ones. */
  rebuild: boolean;
}

export interface ProjectionDifference {
  streamId: string;
  /** "unfoldable": the stream's events break an invariant; `expected` then holds the message. */
  what: "missing" | "extra" | "balance" | "version" | "position" | "unfoldable";
  marketId?: string | undefined;
  expected: unknown;
  actual: unknown;
}

export interface ReplayReport {
  tenantId: string;
  events: number;
  streams: number;
  /** Empty when the stored projections equal the replay of the ledger. */
  differences: ProjectionDifference[];
  /** True only when the projections were actually rewritten. */
  rebuilt: boolean;
}

/** Folds the tenant's ledger and compares it with the stored accounts and positions, optionally rebuilding them. */
export interface ReplayLedgerUseCase {
  execute(input: ReplayInput): Promise<ReplayReport>;
}
