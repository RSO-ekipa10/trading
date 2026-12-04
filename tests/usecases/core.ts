import { expect } from "vitest";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import type { MarketEventNotice, PaymentEventNotice } from "../../src/domain/consumed.js";
import type { Outcome } from "../../src/domain/units.js";
import { DebitWithdrawal } from "../../src/usecases/debit-withdrawal.js";
import { FundMarket } from "../../src/usecases/fund-market.js";
import { GrantCredits } from "../../src/usecases/grant-credits.js";
import type { Actor, Store, TenantRepositories } from "../../src/usecases/ports.js";
import { ProvisionTenant } from "../../src/usecases/provision-tenant.js";
import { RecordMarketEvent } from "../../src/usecases/record-market-event.js";
import { RecordPaymentEvent } from "../../src/usecases/record-payment-event.js";
import { ReplayLedger } from "../../src/usecases/replay-ledger.js";
import { CREATOR, MARKET_1, MARKET_2, RecordingLogger, SequentialIds, TENANT_A, TENANT_B, TRADER, TestClock, actor, closeTimeIn, serviceCaller } from "../support/fakes.js";

// The use cases wired over a memory store, and the scenario helpers the use-case tests share.

export { CREATOR, MARKET_1, MARKET_2, TENANT_A, TENANT_B, TRADER };

export interface CoreOptions {
  /** Register tenants A and B up front (default). Without it a use case meets an unknown tenant. */
  provision?: boolean;
  /** The store registers an unknown tenant on first use, as a local run does. */
  autoProvision?: boolean;
}

export async function createCore(options: CoreOptions = {}) {
  const store = new MemoryStore({ autoProvision: options.autoProvision ?? false });
  const clock = new TestClock();
  const ids = new SequentialIds();
  const logger = new RecordingLogger();
  if (options.provision !== false) {
    for (const tenantId of [TENANT_A, TENANT_B]) await store.repositories.tenants.provision(tenantId, clock.now());
  }
  const deps = { store, clock, ids, logger };
  const useCases = {
    provisionTenant: new ProvisionTenant(deps),
    grantCredits: new GrantCredits(deps),
    fundMarket: new FundMarket(deps),
    recordMarketEvent: new RecordMarketEvent(deps),
    debitWithdrawal: new DebitWithdrawal(deps),
    recordPaymentEvent: new RecordPaymentEvent(deps),
    replayLedger: new ReplayLedger(deps),
  };
  return { store, clock, ids, logger, deps, useCases };
}

export type Core = Awaited<ReturnType<typeof createCore>>;

export const trader = (userId = TRADER, tenantId = TENANT_A): Actor => actor(userId, "trader", tenantId);
export const tenantAdmin = (userId = CREATOR, tenantId = TENANT_A): Actor => actor(userId, "tenant-admin", tenantId);

/** One credit in microcredits. */
export const CREDIT = 1_000_000;

/** Gives a user `credits` through GrantCredits, with a grant id of its own. */
export async function grant(core: Core, userId: string, credits: number, tenantId = TENANT_A): Promise<void> {
  const grantId = `grant-${core.ids.newId()}`;
  const result = await core.useCases.grantCredits.execute({ tenantId, userId, amount: credits, grantId, reason: "test" });
  expect(result).toBe("granted");
}

interface MarketEventOverrides {
  marketId?: string;
  tenantId?: string;
  version?: number;
}

/** MarketOpened of markets: version 1, closing in 24 hours, unless told otherwise. */
export function marketOpened(core: Core, overrides: MarketEventOverrides & { closeTime?: Date; creatorId?: string; question?: string } = {}): MarketEventNotice {
  return {
    kind: "market_opened",
    eventId: core.ids.newId(),
    eventType: "si.chance.markets.MarketOpened.v1",
    tenantId: overrides.tenantId ?? TENANT_A,
    correlationId: "corr-markets",
    facts: {
      marketId: overrides.marketId ?? MARKET_1,
      version: overrides.version ?? 1,
      question: overrides.question ?? "Will the bridge open before 2027?",
      closeTime: overrides.closeTime ?? closeTimeIn(core.clock, 24),
      startingPriceMicro: 400_000,
      creatorId: overrides.creatorId ?? CREATOR,
      openedAt: core.clock.now(),
    },
    fundingAmount: 1000,
  };
}

/** MarketClosed of markets: version 2. */
export function marketClosed(core: Core, overrides: MarketEventOverrides = {}): MarketEventNotice {
  return {
    kind: "market_closed",
    eventId: core.ids.newId(),
    eventType: "si.chance.markets.MarketClosed.v1",
    tenantId: overrides.tenantId ?? TENANT_A,
    correlationId: "corr-markets",
    facts: { marketId: overrides.marketId ?? MARKET_1, version: overrides.version ?? 2, closedAt: core.clock.now() },
    closedBy: CREATOR,
  };
}

/** MarketResolved of markets: version 3. */
export function marketResolved(core: Core, outcome: Outcome, overrides: MarketEventOverrides & { creatorId?: string } = {}): MarketEventNotice {
  return {
    kind: "market_resolved",
    eventId: core.ids.newId(),
    eventType: "si.chance.markets.MarketResolved.v1",
    tenantId: overrides.tenantId ?? TENANT_A,
    correlationId: "corr-markets",
    facts: { marketId: overrides.marketId ?? MARKET_1, version: overrides.version ?? 3, outcome, resolvedAt: core.clock.now(), creatorId: overrides.creatorId ?? CREATOR },
    resolvedBy: CREATOR,
  };
}

/** The input of FundMarket from markets; the key is the market id unless told otherwise (also to leave it out). */
export function fundInput(marketId = MARKET_1, amount = 1000, overrides: { tenantId?: string; creatorId?: string; idempotencyKey?: string | undefined } = {}) {
  return {
    caller: serviceCaller("markets"),
    idempotencyKey: "idempotencyKey" in overrides ? overrides.idempotencyKey : marketId,
    marketId,
    tenantId: overrides.tenantId ?? TENANT_A,
    creatorId: overrides.creatorId ?? CREATOR,
    amount,
  };
}

/** DepositSucceeded of payments, with fresh event and deposit ids unless given. */
export function depositSucceeded(core: Core, userId: string, amount: number, overrides: { depositId?: string; tenantId?: string } = {}): PaymentEventNotice {
  return {
    kind: "deposit_succeeded",
    eventId: core.ids.newId(),
    eventType: "si.chance.payments.DepositSucceeded.v1",
    tenantId: overrides.tenantId ?? TENANT_A,
    correlationId: "corr-payments",
    depositId: overrides.depositId ?? core.ids.newId(),
    userId,
    amount,
  };
}

/** WithdrawalFailed of payments for a withdrawal. */
export function withdrawalFailed(core: Core, withdrawalId: string, userId: string, amount: number, overrides: { tenantId?: string } = {}): PaymentEventNotice {
  return {
    kind: "withdrawal_failed",
    eventId: core.ids.newId(),
    eventType: "si.chance.payments.WithdrawalFailed.v1",
    tenantId: overrides.tenantId ?? TENANT_A,
    correlationId: "corr-payments",
    withdrawalId,
    userId,
    amount,
    reason: "payout_failed",
  };
}

/** The accounts a tenant holds, as the store has them right now. */
export function accountsOf(core: Core, tenantId = TENANT_A) {
  return core.store.snapshot().tenantData[tenantId]?.accounts ?? [];
}

export function balanceOf(core: Core, userId: string, tenantId = TENANT_A): number {
  return accountsOf(core, tenantId).find((account) => account.streamId === `account:${userId}`)?.balanceMicro ?? 0;
}

/**
 * Everything a tenant's system is worth in microcredits: all balances, bot accounts included, plus the pairs in
 * existence. A pair (one YES and one NO microshare) is worth one microcredit, so the YES holdings of a market are the
 * worth of its shares and must equal its NO holdings. Trades and settlement leave the total as it is; only grants,
 * deposits and debits change it, by exactly their amount.
 */
export function systemValue(core: Core, tenantId = TENANT_A): number {
  const yes: Record<string, number> = {};
  const no: Record<string, number> = {};
  let balances = 0;
  for (const account of accountsOf(core, tenantId)) {
    balances += account.balanceMicro;
    for (const [marketId, holding] of Object.entries(account.positions)) {
      yes[marketId] = (yes[marketId] ?? 0) + holding.yesMicro;
      no[marketId] = (no[marketId] ?? 0) + holding.noMicro;
    }
  }
  expect(yes).toEqual(no);
  return balances + Object.values(yes).reduce((sum, shares) => sum + shares, 0);
}

/** The stored projections equal the replay of the ledger (DM-07). */
export async function expectReplayEqual(core: Core, tenantId = TENANT_A): Promise<void> {
  const report = await core.useCases.replayLedger.execute({ tenantId, rebuild: false });
  expect(report.differences).toEqual([]);
}

/** A store whose tenant repositories are wrapped on every transaction, to play a concurrent writer between steps. */
export function wrapRepositories(store: Store, wrap: (repositories: TenantRepositories) => TenantRepositories): Store {
  const wrapped = (tenant: Awaited<ReturnType<Store["ensureTenant"]>>) => ({
    tenantId: tenant.tenantId,
    repositories: tenant.repositories,
    transaction: <T>(work: (repositories: TenantRepositories) => Promise<T>) => tenant.transaction((repositories) => work(wrap(repositories))),
  });
  return {
    repositories: store.repositories,
    transaction: (work) => store.transaction(work),
    ping: () => store.ping(),
    ensureTenant: async (tenantId, now) => wrapped(await store.ensureTenant(tenantId, now)),
    forTenant: async (tenantId) => {
      const tenant = await store.forTenant(tenantId);
      return tenant === null ? null : wrapped(tenant);
    },
  };
}
