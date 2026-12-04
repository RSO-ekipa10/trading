import type { TenantCreatedNotice } from "../domain/tenant.js";

// The use cases as their callers (the web layer, consumers, startup code) see them. Each is a class in its own file
// next to this one. Callers depend on these interfaces; the composition root wires the classes. Failures are the
// errors of ./errors.ts. `amount` is whole credits, every other quantity is in micro-units.

// --- Consumed events ---

export type ProvisionTenantResult = "provisioned" | "duplicate";

/** TenantCreated: register the tenant and make its tables, once per event. */
export interface ProvisionTenantUseCase {
  execute(notice: TenantCreatedNotice): Promise<ProvisionTenantResult>;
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
