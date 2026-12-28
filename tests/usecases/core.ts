import { expect } from "vitest";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import type { MarketEventNotice, PaymentEventNotice } from "../../src/domain/consumed.js";
import type { Offer } from "../../src/domain/order-book.js";
import type { Outcome, Side } from "../../src/domain/units.js";
import { DebitWithdrawal } from "../../src/usecases/debit-withdrawal.js";
import { FundMarket } from "../../src/usecases/fund-market.js";
import { GetBotBook } from "../../src/usecases/get-bot-book.js";
import { GetPortfolio } from "../../src/usecases/get-portfolio.js";
import { GetQuote } from "../../src/usecases/get-quote.js";
import { GetSaleQuote } from "../../src/usecases/get-sale-quote.js";
import { GrantCredits } from "../../src/usecases/grant-credits.js";
import { ListOpenMarkets } from "../../src/usecases/list-open-markets.js";
import { PlaceOrder } from "../../src/usecases/place-order.js";
import { SellShares } from "../../src/usecases/sell-shares.js";
import type { Actor, Store, TenantRepositories } from "../../src/usecases/ports.js";
import { ChangeTenantStatus } from "../../src/usecases/change-tenant-status.js";
import { ProvisionTenant } from "../../src/usecases/provision-tenant.js";
import { RecordMarketEvent } from "../../src/usecases/record-market-event.js";
import { RecordPaymentEvent } from "../../src/usecases/record-payment-event.js";
import { ReplaceBotOrders } from "../../src/usecases/replace-bot-orders.js";
import { ReplayLedger } from "../../src/usecases/replay-ledger.js";
import { CREATOR, MARKET_1, MARKET_2, RecordingLogger, SequentialIds, TENANT_A, TENANT_B, TRADER, TestClock, TestRules, actor, closeTimeIn, serviceCaller } from "../support/fakes.js";

// The use cases wired over a memory store, and the scenario helpers the use-case tests share.

export { CREATOR, MARKET_1, MARKET_2, TENANT_A, TENANT_B, TRADER };

/** One credit in microcredits. */
export const CREDIT = 1_000_000;

export interface CoreOptions {
  /** Register tenants A and B up front (default). Without it a use case meets an unknown tenant. */
  provision?: boolean;
  /** The store registers an unknown tenant on first use, as a local run does. */
  autoProvision?: boolean;
}

export async function createCore({ provision = true, autoProvision = false }: CoreOptions = {}) {
  const clock = new TestClock();
  const ids = new SequentialIds();
  const logger = new RecordingLogger();
  const rules = new TestRules();
  const store = new MemoryStore({ autoProvision });
  if (provision) {
    for (const tenantId of [TENANT_A, TENANT_B]) await store.repositories.tenants.provision(tenantId, clock.now());
  }
  const deps = { store, clock, ids, logger };
  const useCases = {
    getQuote: new GetQuote(deps),
    getPortfolio: new GetPortfolio(deps),
    placeOrder: new PlaceOrder({ ...deps, rules }),
    getSaleQuote: new GetSaleQuote(deps),
    sellShares: new SellShares({ ...deps, rules }),
    provisionTenant: new ProvisionTenant(deps),
    changeTenantStatus: new ChangeTenantStatus(deps),
    recordMarketEvent: new RecordMarketEvent(deps),
    recordPaymentEvent: new RecordPaymentEvent(deps),
    fundMarket: new FundMarket(deps),
    debitWithdrawal: new DebitWithdrawal(deps),
    listOpenMarkets: new ListOpenMarkets(deps),
    getBotBook: new GetBotBook({ ...deps, rules }),
    replaceBotOrders: new ReplaceBotOrders({ ...deps, rules }),
    grantCredits: new GrantCredits(deps),
    replayLedger: new ReplayLedger(deps),
  };
  return { store, clock, ids, logger, rules, deps, useCases };
}

export type Core = Awaited<ReturnType<typeof createCore>>;

// --- Callers and credits ---

export const trader = (userId = TRADER, tenantId = TENANT_A): Actor => actor(userId, "trader", tenantId);
export const tenantAdmin = (userId = CREATOR, tenantId = TENANT_A): Actor => actor(userId, "tenant-admin", tenantId);

/** Gives a user `credits` through GrantCredits, with a grant id of its own. */
export async function grant(core: Core, userId: string, credits: number, tenantId = TENANT_A): Promise<void> {
  const outcome = await core.useCases.grantCredits.execute({ tenantId, userId, amount: credits, grantId: `grant-${core.ids.newId()}`, reason: "test" });
  expect(outcome).toBe("granted");
}

// --- Events of markets ---

interface MarketEventOverrides {
  marketId?: string;
  tenantId?: string;
  version?: number;
}

/** The envelope every consumed event of markets or payments shares; `type` is the event name. */
function envelope(core: Core, source: "markets" | "payments", type: string, tenantId: string | undefined) {
  return {
    eventId: core.ids.newId(),
    eventType: `si.chance.${source}.${type}.v1`,
    tenantId: tenantId ?? TENANT_A,
    correlationId: `corr-${source}`,
  };
}

/** MarketOpened of markets: version 1, closing in 24 hours, unless told otherwise. */
export function marketOpened(core: Core, overrides: MarketEventOverrides & { closeTime?: Date; creatorId?: string; question?: string } = {}): MarketEventNotice {
  return {
    ...envelope(core, "markets", "MarketOpened", overrides.tenantId),
    kind: "market_opened",
    facts: {
      marketId: overrides.marketId ?? MARKET_1,
      version: overrides.version ?? 1,
      question: overrides.question ?? "Will the bridge open before 2027?",
      closeTime: overrides.closeTime ?? closeTimeIn(core.clock, 24),
      creatorId: overrides.creatorId ?? CREATOR,
      startingPriceMicro: 400_000,
      openedAt: core.clock.now(),
    },
    fundingAmount: 1000,
  };
}

/** MarketClosed of markets: version 2. */
export function marketClosed(core: Core, overrides: MarketEventOverrides = {}): MarketEventNotice {
  const { marketId = MARKET_1, version = 2 } = overrides;
  return {
    ...envelope(core, "markets", "MarketClosed", overrides.tenantId),
    kind: "market_closed",
    facts: { marketId, version, closedAt: core.clock.now() },
    closedBy: CREATOR,
  };
}

/** MarketResolved of markets: version 3. */
export function marketResolved(core: Core, outcome: Outcome, overrides: MarketEventOverrides & { creatorId?: string } = {}): MarketEventNotice {
  const { marketId = MARKET_1, version = 3, creatorId = CREATOR } = overrides;
  return {
    ...envelope(core, "markets", "MarketResolved", overrides.tenantId),
    kind: "market_resolved",
    facts: { marketId, version, outcome, creatorId, resolvedAt: core.clock.now() },
    resolvedBy: CREATOR,
  };
}

/** The input of FundMarket from markets; the key is the market id unless told otherwise (also to leave it out). */
export function fundInput(marketId = MARKET_1, amount = 1000, overrides: { tenantId?: string; creatorId?: string; idempotencyKey?: string | undefined } = {}) {
  const idempotencyKey = "idempotencyKey" in overrides ? overrides.idempotencyKey : marketId;
  return {
    caller: serviceCaller("markets"),
    idempotencyKey,
    marketId,
    amount,
    tenantId: overrides.tenantId ?? TENANT_A,
    creatorId: overrides.creatorId ?? CREATOR,
  };
}

// --- The bot's book ---

/** Backed by a market funded with 1000 credits, and not crossed: the cheapest YES and NO together cost 1.00. */
export const DEFAULT_OFFERS: Offer[] = [
  { side: "YES", priceMicro: 400_000, sharesMicro: 100 * CREDIT },
  { side: "YES", priceMicro: 450_000, sharesMicro: 200 * CREDIT },
  { side: "NO", priceMicro: 600_000, sharesMicro: 100 * CREDIT },
  { side: "NO", priceMicro: 650_000, sharesMicro: 200 * CREDIT },
];

/** Replaces the bot's book the way the market maker does: based on the trade sequence it has just read. */
export async function putOffers(core: Core, marketId: string, offers: readonly Offer[]) {
  const caller = serviceCaller("market-maker");
  const { tradeSequence } = await core.useCases.getBotBook.execute({ caller, marketId });
  return core.useCases.replaceBotOrders.execute({ caller, marketId, basedOnSequence: tradeSequence, offers });
}

export interface OpenMarketOptions {
  marketId?: string;
  tenantId?: string;
  creatorId?: string;
  /** Credits the creator is given and funds the market with. */
  credits?: number;
  closeTime?: Date;
  offers?: readonly Offer[];
}

/** A market whose creator is granted `credits` and funds it, that is then opened and quoted with `offers`. */
export async function openMarket(core: Core, options: OpenMarketOptions = {}): Promise<string> {
  const { marketId = MARKET_1, tenantId = TENANT_A, creatorId = CREATOR, credits = 1000, closeTime, offers = DEFAULT_OFFERS } = options;
  await grant(core, creatorId, credits, tenantId);
  await core.useCases.fundMarket.execute(fundInput(marketId, credits, { tenantId, creatorId }));
  await core.useCases.recordMarketEvent.execute(marketOpened(core, { marketId, tenantId, creatorId, ...(closeTime ? { closeTime } : {}) }));
  await putOffers(core, marketId, offers);
  return marketId;
}

// --- Orders ---

export interface OrderOptions {
  marketId?: string;
  side?: Side;
  amount: number;
  /** The Idempotency-Key; a fresh one for every call unless given. */
  key?: string;
  maxAveragePriceMicro?: number;
}

/** A trader's buy, by default of YES in the first market, with a key of its own. */
export function order(core: Core, userId: string, options: OrderOptions, tenantId = TENANT_A) {
  const { marketId = MARKET_1, side = "YES", amount, key = `key-${core.ids.newId()}`, maxAveragePriceMicro } = options;
  return core.useCases.placeOrder.execute({ actor: trader(userId, tenantId), idempotencyKey: key, marketId, side, amount, ...(maxAveragePriceMicro === undefined ? {} : { maxAveragePriceMicro }) });
}

export interface SaleOptions {
  marketId?: string;
  side?: Side;
  sharesMicro: number;
  /** The Idempotency-Key; a fresh one for every call unless given. */
  key?: string;
  minProceedsMicro?: number;
}

/** A trader's sale, by default of YES in the first market, with a key of its own. */
export function sell(core: Core, userId: string, options: SaleOptions, tenantId = TENANT_A) {
  const { marketId = MARKET_1, side = "YES", sharesMicro, key = `key-${core.ids.newId()}`, minProceedsMicro } = options;
  return core.useCases.sellShares.execute({ actor: trader(userId, tenantId), idempotencyKey: key, marketId, side, sharesMicro, ...(minProceedsMicro === undefined ? {} : { minProceedsMicro }) });
}

// --- Events of payments ---

/** DepositSucceeded of payments, with fresh event and deposit ids unless given. */
export function depositSucceeded(core: Core, userId: string, amount: number, overrides: { depositId?: string; tenantId?: string } = {}): PaymentEventNotice {
  return {
    ...envelope(core, "payments", "DepositSucceeded", overrides.tenantId),
    kind: "deposit_succeeded",
    depositId: overrides.depositId ?? core.ids.newId(),
    userId,
    amount,
  };
}

/** WithdrawalFailed of payments for a withdrawal. */
export function withdrawalFailed(core: Core, withdrawalId: string, userId: string, amount: number, overrides: { tenantId?: string } = {}): PaymentEventNotice {
  return {
    ...envelope(core, "payments", "WithdrawalFailed", overrides.tenantId),
    kind: "withdrawal_failed",
    withdrawalId,
    userId,
    amount,
    reason: "payout_failed",
  };
}

// --- Looking at the store ---

/** The accounts a tenant holds, as the store has them right now. */
export function accountsOf(core: Core, tenantId = TENANT_A) {
  const tenantData = core.store.snapshot().tenantData[tenantId];
  return tenantData?.accounts ?? [];
}

export function balanceOf(core: Core, userId: string, tenantId = TENANT_A): number {
  const account = accountsOf(core, tenantId).find((candidate) => candidate.streamId === `account:${userId}`);
  return account?.balanceMicro ?? 0;
}

/**
 * Everything a tenant's system is worth in microcredits: all balances, bot accounts included, plus the pairs in
 * existence. A pair (one YES and one NO microshare) is worth one microcredit, so the YES holdings of a market are the
 * worth of its shares and must equal its NO holdings. Trades and settlement leave the total as it is; only grants,
 * deposits and debits change it, by exactly their amount.
 */
export function systemValue(core: Core, tenantId = TENANT_A): number {
  const accounts = accountsOf(core, tenantId);
  const holdings = accounts.flatMap((account) => Object.entries(account.positions));
  const sharesBy = (side: "yesMicro" | "noMicro") => {
    const perMarket: Record<string, number> = {};
    for (const [marketId, holding] of holdings) perMarket[marketId] = (perMarket[marketId] ?? 0) + holding[side];
    return perMarket;
  };
  const yes = sharesBy("yesMicro");
  expect(yes).toEqual(sharesBy("noMicro"));
  const cash = accounts.reduce((sum, account) => sum + account.balanceMicro, 0);
  return cash + Object.values(yes).reduce((sum, shares) => sum + shares, 0);
}

/** The stored projections equal the replay of the ledger. */
export async function expectReplayEqual(core: Core, tenantId = TENANT_A): Promise<void> {
  const { differences } = await core.useCases.replayLedger.execute({ tenantId, rebuild: false });
  expect(differences).toEqual([]);
}

// --- A concurrent writer ---

/** A store whose tenant repositories are wrapped on every transaction, to play a concurrent writer between steps. */
export function wrapRepositories(store: Store, wrap: (repositories: TenantRepositories) => TenantRepositories): Store {
  const wrapTenant = (tenant: Awaited<ReturnType<Store["ensureTenant"]>>) => ({
    tenantId: tenant.tenantId,
    repositories: tenant.repositories,
    transaction: <T>(body: (repositories: TenantRepositories) => Promise<T>) => tenant.transaction((repositories) => body(wrap(repositories))),
  });
  return {
    repositories: store.repositories,
    transaction: (body) => store.transaction(body),
    ping: () => store.ping(),
    withRelayLock: (work) => store.withRelayLock(work),
    ensureTenant: async (tenantId, when) => wrapTenant(await store.ensureTenant(tenantId, when)),
    forTenant: async (tenantId) => {
      const tenant = await store.forTenant(tenantId);
      return tenant === null ? null : { ...wrapTenant(tenant), suspended: tenant.suspended };
    },
  };
}
