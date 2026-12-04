import type { PaymentEventNotice } from "../domain/consumed.js";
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

/** "no_debit": a failed withdrawal that was never debited here; logged, nothing refunded or published. */
export type PaymentEventResult = "credited" | "refunded" | "duplicate" | "no_debit";

/** DepositSucceeded (credited once per deposit) and WithdrawalFailed (refunded once, WithdrawalRefunded published). */
export interface RecordPaymentEventUseCase {
  execute(notice: PaymentEventNotice): Promise<PaymentEventResult>;
}

// --- Internal API (the internal port, services only) ---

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
