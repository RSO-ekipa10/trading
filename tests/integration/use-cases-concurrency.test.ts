import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../src/adapters/postgres/migrate.js";
import { PostgresStore, createPool } from "../../src/adapters/postgres/postgres-store.js";
import { randomIds, systemClock } from "../../src/adapters/system.js";
import type { MarketEventNotice, PaymentEventNotice } from "../../src/domain/consumed.js";
import { botStreamId } from "../../src/domain/ledger.js";
import type { AccountState } from "../../src/domain/ledger.js";
import type { Offer } from "../../src/domain/order-book.js";
import { creditsToMicro } from "../../src/domain/units.js";
import type { Outcome, Side } from "../../src/domain/units.js";
import { DebitWithdrawal } from "../../src/usecases/debit-withdrawal.js";
import { UseCaseError } from "../../src/usecases/errors.js";
import { FundMarket } from "../../src/usecases/fund-market.js";
import { GetBotBook } from "../../src/usecases/get-bot-book.js";
import { GrantCredits } from "../../src/usecases/grant-credits.js";
import { PlaceOrder } from "../../src/usecases/place-order.js";
import type { TenantStore } from "../../src/usecases/ports.js";
import { RecordMarketEvent } from "../../src/usecases/record-market-event.js";
import { RecordPaymentEvent } from "../../src/usecases/record-payment-event.js";
import { ReplaceBotOrders } from "../../src/usecases/replace-bot-orders.js";
import { ReplayLedger } from "../../src/usecases/replay-ledger.js";
import { SellShares } from "../../src/usecases/sell-shares.js";
import { RecordingLogger, TestRules, actor, serviceCaller } from "../support/fakes.js";

// The real use cases on a real PostgresStore, called at the same time (npm run test:integration). The memory store runs
// one transaction at a time and cannot show a race; this file does. Every test uses a tenant of its own and, besides its
// own claim, checks the same things afterwards: no deadlock reported by the database, no negative balance or holding,
// credits conserved (every balance plus the pairs in existence equals what was granted or deposited) and a replay of the
// ledger that finds every projection equal.

const logger = new RecordingLogger();
const rules = new TestRules();
let store: PostgresStore;
let pool: pg.Pool;
let container: StartedPostgreSqlContainer;

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const tenantNo = (n: number): string => `00000000-0000-7000-8000-0000000002${String(n).padStart(2, "0")}`;
const marketNo = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const numbers = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const numerically = (a: number, b: number): number => a - b;
const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);

function buildUseCases() {
  const deps = { store, clock: systemClock, ids: randomIds, logger };
  return {
    placeOrder: new PlaceOrder({ ...deps, rules }),
    sellShares: new SellShares({ ...deps, rules }),
    fundMarket: new FundMarket(deps),
    debitWithdrawal: new DebitWithdrawal(deps),
    getBotBook: new GetBotBook({ ...deps, rules }),
    replaceBotOrders: new ReplaceBotOrders({ ...deps, rules }),
    recordMarketEvent: new RecordMarketEvent(deps),
    recordPaymentEvent: new RecordPaymentEvent(deps),
    grantCredits: new GrantCredits(deps),
    replayLedger: new ReplayLedger({ store, clock: systemClock, logger }),
  };
}

let cases: ReturnType<typeof buildUseCases>;

beforeAll(async () => {
  container = await new PostgreSqlContainer("postgres:18").withDatabase("trading").start();
  // A connection for every call of a test at once: the pool waits only 3 seconds for a free one.
  pool = createPool(container.getConnectionUri(), 40, logger);
  // On a slow machine many appends can wait behind a replay for longer than a statement may take in production.
  Object.assign(pool.options, { statement_timeout: 60_000, query_timeout: 61_000 });
  await runMigrations(pool, logger);
  store = new PostgresStore(pool, logger);
  cases = buildUseCases();
}, 180_000);

afterAll(async () => {
  await pool?.end();
  await container?.stop();
});

// --- Scenario building blocks ---

const MARKET_MAKER = serviceCaller("market-maker");

const baseEvent = (tenant: string, eventType: string) => ({ eventId: randomIds.newId(), eventType, tenantId: tenant, correlationId: "corr-concurrency" });

function openingOf(tenant: string, market: string, creatorId: string): MarketEventNotice {
  const at = systemClock.now();
  return {
    ...baseEvent(tenant, "si.chance.markets.MarketOpened.v1"),
    kind: "market_opened",
    facts: { marketId: market, version: 1, question: "Will the bridge open before 2027?", closeTime: new Date(at.getTime() + 86_400_000), startingPriceMicro: 400_000, creatorId, openedAt: at },
    fundingAmount: 1000,
  };
}

const closingOf = (tenant: string, market: string, creatorId: string): MarketEventNotice => ({
  ...baseEvent(tenant, "si.chance.markets.MarketClosed.v1"),
  kind: "market_closed",
  facts: { marketId: market, version: 2, closedAt: systemClock.now() },
  closedBy: creatorId,
});

const resolutionOf = (tenant: string, market: string, creatorId: string, outcome: Outcome): MarketEventNotice => ({
  ...baseEvent(tenant, "si.chance.markets.MarketResolved.v1"),
  kind: "market_resolved",
  facts: { marketId: market, version: 3, outcome, resolvedAt: systemClock.now(), creatorId },
  resolvedBy: creatorId,
});

const depositOf = (tenant: string, userId: string, amount: number, paymentId = randomIds.newId()): PaymentEventNotice => ({
  ...baseEvent(tenant, "si.chance.payments.DepositSucceeded.v1"),
  kind: "deposit_succeeded",
  depositId: paymentId,
  userId,
  amount,
});

const failedWithdrawalOf = (tenant: string, payoutId: string, userId: string, amount: number): PaymentEventNotice => ({
  ...baseEvent(tenant, "si.chance.payments.WithdrawalFailed.v1"),
  kind: "withdrawal_failed",
  withdrawalId: payoutId,
  userId,
  amount,
  reason: "payout_failed",
});

const fundingCall = (tenant: string, market: string, creatorId: string, amount: number) => ({ caller: serviceCaller("markets"), idempotencyKey: market, marketId: market, tenantId: tenant, creatorId, amount });

const buyOf = (tenant: string, market: string, userId: string, side: Side, amount: number, key = `order-${userId}-0001`) => ({
  actor: actor(userId, "trader", tenant),
  idempotencyKey: key,
  marketId: market,
  side,
  amount,
});

async function giveCredits(tenant: string, userId: string, credits: number): Promise<void> {
  expect(await cases.grantCredits.execute({ tenantId: tenant, userId, amount: credits, grantId: `giveCredits-${randomIds.newId()}`, reason: "test" })).toBe("granted");
}

async function registerTenant(n: number): Promise<string> {
  const id = tenantNo(n);
  await store.ensureTenant(id, systemClock.now());
  return id;
}

async function quote(market: string, offers: readonly Offer[]): Promise<void> {
  const book = await cases.getBotBook.execute({ caller: MARKET_MAKER, marketId: market });
  await cases.replaceBotOrders.execute({ caller: MARKET_MAKER, marketId: market, basedOnSequence: book.tradeSequence, offers });
}

/** The creator is granted `credits` (plus `extra`), funds the market with `credits`, the market opens and the bot quotes `offers`. */
async function launchMarket(tenant: string, market: string, creatorId: string, credits: number, offers: readonly Offer[], extra = 0): Promise<void> {
  await giveCredits(tenant, creatorId, credits + extra);
  await cases.fundMarket.execute(fundingCall(tenant, market, creatorId, credits));
  await cases.recordMarketEvent.execute(openingOf(tenant, market, creatorId));
  await quote(market, offers);
}

async function storeOf(tenant: string): Promise<TenantStore> {
  const found = await store.forTenant(tenant);
  if (found === null) throw new Error(`tenant ${tenant} is not registered`);
  return found;
}

const accountsIn = async (tenant: string): Promise<AccountState[]> => (await storeOf(tenant)).repositories.accounts.all();
const balanceIn = (accounts: readonly AccountState[], userId: string): number | undefined => accounts.find((account) => account.streamId === `account:${userId}`)?.balanceMicro;

/**
 * Microcredits in a tenant: all balances plus the pairs in existence. One YES and one NO microshare together are worth
 * one microcredit, so a market's YES holdings are the value of its shares, and they must equal its NO holdings.
 */
function worthOf(accounts: readonly AccountState[]): number {
  const yes = new Map<string, number>();
  const no = new Map<string, number>();
  for (const account of accounts) {
    for (const [market, holding] of Object.entries(account.positions)) {
      yes.set(market, (yes.get(market) ?? 0) + holding.yesMicro);
      no.set(market, (no.get(market) ?? 0) + holding.noMicro);
    }
  }
  expect(Object.fromEntries(yes)).toEqual(Object.fromEntries(no));
  return sum(accounts.map((account) => account.balanceMicro)) + sum([...yes.values()]);
}

function expectNoNegatives(accounts: readonly AccountState[]): void {
  for (const account of accounts) {
    expect(account.balanceMicro, account.streamId).toBeGreaterThanOrEqual(0);
    for (const holding of Object.values(account.positions)) {
      expect(holding.yesMicro, account.streamId).toBeGreaterThanOrEqual(0);
      expect(holding.noMicro, account.streamId).toBeGreaterThanOrEqual(0);
    }
  }
}

/** The replay agrees with the stored projections; the check every test ends with. */
async function expectReplayAgrees(tenant: string): Promise<void> {
  expect((await cases.replayLedger.execute({ tenantId: tenant, rebuild: false })).differences).toEqual([]);
}

/** Deadlocks the database has resolved so far. The statistics reach the view within about a second. */
async function deadlockCount(): Promise<number> {
  await pause(1500);
  const stats = await pool.query<{ resolved: string }>("SELECT deadlocks AS resolved FROM pg_stat_database WHERE datname = current_database()");
  return Number(stats.rows[0]?.resolved ?? 0);
}

const failureCodes = (outcomes: readonly PromiseSettledResult<unknown>[]): string[] =>
  outcomes.flatMap((entry) => (entry.status === "rejected" ? [entry.reason instanceof UseCaseError ? entry.reason.code : String(entry.reason)] : []));

const successesOf = <T>(outcomes: readonly PromiseSettledResult<T>[]): T[] => outcomes.flatMap((entry) => (entry.status === "fulfilled" ? [entry.value] : []));

const outboxRows = async (type: string, aggregateId: string): Promise<number> =>
  (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM shared.outbox WHERE type = $1 AND aggregate_id = $2", [`si.chance.trading.${type}.v1`, aggregateId])).rows[0]?.n ?? 0;

/**
 * Starts the calls of several groups round-robin in one tick, so calls of different groups reach the database together
 * (starting group after group would begin the second only once the first is under way).
 */
function launchTogether<T>(...groups: Array<ReadonlyArray<() => Promise<T>>>): Array<Array<Promise<T>>> {
  const started = groups.map(() => [] as Array<Promise<T>>);
  for (let index = 0; index < Math.max(...groups.map((group) => group.length)); index += 1) {
    groups.forEach((group, which) => {
      const call = group[index];
      if (call !== undefined) started[which]?.push(call());
    });
  }
  return started;
}

const bookOf = (yesPrice: number, noPrice: number, shares: number): Offer[] => [
  { side: "YES", priceMicro: yesPrice, sharesMicro: shares },
  { side: "NO", priceMicro: noPrice, sharesMicro: shares },
];

// --- 1. Orders on one market ---

describe("orders on one market", () => {
  it("24 buyers order at once, each twice with one key: no offer is sold twice and the trade sequences are contiguous", async () => {
    const tenant = await registerTenant(1);
    const market = marketNo(1);
    // 5000 credits back 3000 shares a side, and the book is not crossed.
    const offers: Offer[] = [
      { side: "YES", priceMicro: 400_000, sharesMicro: 1_500_000_000 },
      { side: "YES", priceMicro: 450_000, sharesMicro: 1_500_000_000 },
      { side: "NO", priceMicro: 600_000, sharesMicro: 1_500_000_000 },
      { side: "NO", priceMicro: 650_000, sharesMicro: 1_500_000_000 },
    ];
    await launchMarket(tenant, market, "creator-1", 5000, offers);
    const buyers = numbers(1, 24).map((n) => `buyer-${String(n)}`);
    for (const buyer of buyers) await giveCredits(tenant, buyer, 1000);
    const deadlocksAtStart = await deadlockCount();

    // 60 credits each: the 12 YES orders run past the first price level into the second.
    const inputs = buyers.map((buyer, index) => buyOf(tenant, market, buyer, index % 2 === 0 ? "YES" : "NO", 60));
    const outcomes = await Promise.allSettled(inputs.flatMap((input) => [cases.placeOrder.execute(input), cases.placeOrder.execute(input)]));
    expect(failureCodes(outcomes)).toEqual([]);
    const answers = successesOf(outcomes);

    // Of two calls with one key one executes and the other answers the stored result.
    const executed = answers.filter((answer) => !answer.replayed).map((answer) => answer.result);
    expect(executed).toHaveLength(24);
    expect(answers.filter((answer) => answer.replayed)).toHaveLength(24);
    expect(new Set(answers.map((answer) => answer.result.tradeId)).size).toBe(24);
    expect(executed.map((order) => order.tradeSequence).sort(numerically)).toEqual(numbers(1, 24));

    const tenantStore = await storeOf(tenant);
    expect((await tenantStore.repositories.marketStates.find(market))?.tradeSequence).toBe(24);
    const accounts = await accountsIn(tenant);
    expectNoNegatives(accounts);
    for (const buyer of buyers) expect(balanceIn(accounts, buyer), buyer).toBe(creditsToMicro(940));

    // Every offered share is still on the book or held by exactly one buyer.
    const book = await tenantStore.repositories.botOrders.get(market);
    for (const side of ["YES", "NO"] as const) {
      const sold = sum(executed.filter((order) => order.side === side).map((order) => order.sharesMicro));
      const resting = sum(book.offers.filter((offer) => offer.side === side).map((offer) => offer.sharesMicro));
      const held = sum(accounts.filter((account) => account.kind === "user").map((account) => (side === "YES" ? account.positions[market]?.yesMicro : account.positions[market]?.noMicro) ?? 0));
      expect(resting + sold, side).toBe(3_000_000_000);
      expect(held, side).toBe(sold);
    }

    expect(worthOf(accounts)).toBe(creditsToMicro(5000 + 24 * 1000));
    await expectReplayAgrees(tenant);
    expect(await deadlockCount()).toBe(deadlocksAtStart);
  });
});

// --- 2. Funding racing the events of a new market ---

describe("funding racing MarketOpened and MarketClosed", () => {
  it("repeated fundings and the events of 12 new markets at once: one funding each, one lock order, no deadlock", async () => {
    const tenant = await registerTenant(2);
    const markets = numbers(1, 12).map((n) => ({ id: marketNo(100 + n), creator: `creator-${String(n)}`, closes: n > 8 }));
    for (const { creator } of markets) await giveCredits(tenant, creator, 1000);
    const deadlocksAtStart = await deadlockCount();

    const fundings = markets.flatMap(({ id, creator }) => numbers(1, 3).map(() => () => cases.fundMarket.execute(fundingCall(tenant, id, creator, 1000))));
    const events = markets.flatMap(({ id, creator, closes }) => [
      () => cases.recordMarketEvent.execute(openingOf(tenant, id, creator)),
      () => cases.recordMarketEvent.execute(openingOf(tenant, id, creator)),
      ...(closes ? [() => cases.recordMarketEvent.execute(closingOf(tenant, id, creator))] : []),
    ]);
    const outcomes = await Promise.allSettled(launchTogether<unknown>(fundings, events).flat());
    // A funding that comes after MarketClosed is refused; nothing else may fail.
    expect(failureCodes(outcomes).filter((code) => code !== "market_closed")).toEqual([]);

    const tenantStore = await storeOf(tenant);
    for (const { id, creator, closes } of markets) {
      const market = await tenantStore.repositories.marketStates.find(id);
      expect(market?.status, id).toBe(closes ? "closed" : "open");
      const funded = market?.fundingMicro !== null;
      if (!closes) expect(funded, id).toBe(true);
      // The funding becomes pairs in the bot's holdings and the creator pays it once.
      const bot = await tenantStore.repositories.accounts.load(botStreamId(id), { marketIds: [id] });
      expect(bot?.positions[id]?.yesMicro ?? 0, id).toBe(funded ? creditsToMicro(1000) : 0);
      expect(bot?.positions[id]?.noMicro ?? 0, id).toBe(funded ? creditsToMicro(1000) : 0);
      expect((await tenantStore.repositories.accounts.load(`account:${creator}`))?.balanceMicro, id).toBe(funded ? 0 : creditsToMicro(1000));
      expect(await outboxRows("MarketFunded", id), id).toBe(funded ? 1 : 0);
      expect(await store.repositories.marketDirectory.tenantOf(id), id).toBe(tenant);
    }
    const accounts = await accountsIn(tenant);
    expectNoNegatives(accounts);
    expect(worthOf(accounts)).toBe(creditsToMicro(12 * 1000));
    await expectReplayAgrees(tenant);
    expect(await deadlockCount()).toBe(deadlocksAtStart);
  });
});

// --- 3. Resolution racing orders ---

describe("MarketResolved racing orders", () => {
  it("settles each market once; an order is filled before the settlement or refused after it; credits are conserved", async () => {
    const tenant = await registerTenant(3);
    const markets = numbers(1, 4).map((n) => ({ id: marketNo(200 + n), creator: `creator-${String(n)}`, buyers: numbers(1, 6).map((t) => `m${String(n)}-buyer-${String(t)}`) }));
    for (const { id, creator, buyers } of markets) {
      // The creator holds a position too: 100 credits beyond the funding, spent on an order of its own.
      await launchMarket(tenant, id, creator, 2000, bookOf(400_000, 600_000, 1_000_000_000), 100);
      for (const buyer of buyers) await giveCredits(tenant, buyer, 100);
    }
    const deadlocksAtStart = await deadlockCount();

    const orders = markets.flatMap(({ id, creator, buyers }) => [creator, ...buyers].map((user, index) => () => cases.placeOrder.execute(buyOf(tenant, id, user, index % 2 === 0 ? "YES" : "NO", 30))));
    // Two deliveries of MarketResolved (different event ids) race each other and the orders.
    const resolutions = markets.flatMap(({ id, creator }) => [() => cases.recordMarketEvent.execute(resolutionOf(tenant, id, creator, "YES")), () => cases.recordMarketEvent.execute(resolutionOf(tenant, id, creator, "YES"))]);
    const [startedOrders, startedResolutions] = launchTogether<unknown>(orders, resolutions);
    const [placed, settledEvents] = await Promise.all([Promise.allSettled(startedOrders ?? []), Promise.allSettled(startedResolutions ?? [])]);

    expect(failureCodes(placed).filter((code) => code !== "market_not_open")).toEqual([]);
    expect(failureCodes(settledEvents)).toEqual([]);
    expect(successesOf(settledEvents).filter((result) => result === "settled")).toHaveLength(markets.length);

    const tenantStore = await storeOf(tenant);
    for (const { id } of markets) {
      const market = await tenantStore.repositories.marketStates.find(id);
      expect(market?.status, id).toBe("resolved");
      expect(market?.settledAt, id).not.toBeNull();
      expect(await tenantStore.repositories.ledger.readStream(botStreamId(id), { types: ["BotSettled"] }), id).toHaveLength(1);
      expect(await outboxRows("MarketSettled", id), id).toBe(1);
      expect((await tenantStore.repositories.botOrders.get(id)).offers, id).toEqual([]);
    }
    const accounts = await accountsIn(tenant);
    expectNoNegatives(accounts);
    // Every position was paid out, so the credits are all in balances.
    expect(accounts.flatMap((account) => Object.keys(account.positions))).toEqual([]);
    expect(worthOf(accounts)).toBe(creditsToMicro(4 * (2100 + 6 * 100)));
    await expectReplayAgrees(tenant);
    expect(await deadlockCount()).toBe(deadlocksAtStart);
  });
});

describe("an INVALID resolution racing orders and withdrawals", () => {
  it("refunds each market once, keeps every debit and leaves each buyer with the grant less what was withdrawn", async () => {
    const tenant = await registerTenant(9);
    const markets = numbers(1, 4).map((n) => ({ id: marketNo(250 + n), creator: `creator-${String(n)}`, buyers: numbers(1, 6).map((t) => `v${String(n)}-buyer-${String(t)}`) }));
    for (const { id, creator, buyers } of markets) {
      await launchMarket(tenant, id, creator, 2000, bookOf(400_000, 600_000, 1_000_000_000), 100);
      for (const buyer of buyers) await giveCredits(tenant, buyer, 100);
    }
    const deadlocksAtStart = await deadlockCount();

    const buyers = markets.flatMap((market) => market.buyers);
    const orders = markets.flatMap(({ id, creator, buyers: users }) => [creator, ...users].map((user, index) => () => cases.placeOrder.execute(buyOf(tenant, id, user, index % 2 === 0 ? "YES" : "NO", 30))));
    // 40 of the 100 granted credits: there whether the user's order or the withdrawal is first.
    const debits = buyers.map((userId) => {
      const withdrawalId = randomIds.newId();
      return () => cases.debitWithdrawal.execute({ caller: serviceCaller("payments"), idempotencyKey: withdrawalId, withdrawalId, tenantId: tenant, userId, amount: 40 });
    });
    const resolutions = markets.flatMap(({ id, creator }) => numbers(1, 2).map(() => () => cases.recordMarketEvent.execute(resolutionOf(tenant, id, creator, "INVALID"))));
    const [startedOrders, startedDebits, startedResolutions] = launchTogether<unknown>(orders, debits, resolutions);
    const [placed, debited, refunded] = await Promise.all([Promise.allSettled(startedOrders ?? []), Promise.allSettled(startedDebits ?? []), Promise.allSettled(startedResolutions ?? [])]);

    expect(failureCodes(placed).filter((code) => code !== "market_not_open")).toEqual([]);
    expect(failureCodes([...debited, ...refunded])).toEqual([]);
    expect(successesOf(refunded).filter((result) => result === "settled")).toHaveLength(markets.length);

    const accounts = await accountsIn(tenant);
    expectNoNegatives(accounts);
    expect(accounts.flatMap((account) => Object.keys(account.positions))).toEqual([]);
    for (const buyer of buyers) expect(balanceIn(accounts, buyer), buyer).toBe(creditsToMicro(60));
    for (const { id, creator } of markets) {
      expect(balanceIn(accounts, creator), creator).toBe(creditsToMicro(2100));
      expect(await outboxRows("MarketSettled", id), id).toBe(1);
    }
    expect(worthOf(accounts)).toBe(creditsToMicro(4 * 2100 + 24 * 60));
    await expectReplayAgrees(tenant);
    expect(await deadlockCount()).toBe(deadlocksAtStart);
  });
});

// --- 4. A replay racing appends ---

describe("a replay racing appends", () => {
  it("compare and rebuild runs among orders and deposits: appends wait, no replay sees a difference, no write is lost", async () => {
    const tenant = await registerTenant(4);
    const market = marketNo(300);
    await launchMarket(tenant, market, "creator-1", 2000, bookOf(400_000, 600_000, 800_000_000));
    const buyers = numbers(1, 8).map((n) => `buyer-${String(n)}`);
    for (const buyer of buyers) await giveCredits(tenant, buyer, 500);

    const orders = buyers.map((buyer, index) => () => cases.placeOrder.execute(buyOf(tenant, market, buyer, index % 2 === 0 ? "YES" : "NO", 25)));
    // A deposit for a user without an account creates its rows while the replay holds its table lock.
    const newcomers = numbers(1, 8).map((n) => `newcomer-${String(n)}`);
    const deposits = [...newcomers, ...buyers.slice(0, 4)].map((user) => () => cases.recordPaymentEvent.execute(depositOf(tenant, user, 40)));
    const replays = [false, true, false, true, false].map((rebuild) => () => cases.replayLedger.execute({ tenantId: tenant, rebuild }));
    const [startedOrders, startedDeposits, startedReplays] = launchTogether<unknown>(orders, deposits, replays);
    const outcomes = await Promise.allSettled([...(startedOrders ?? []), ...(startedDeposits ?? [])]);
    const replayed = await Promise.allSettled(startedReplays ?? []);
    expect(failureCodes([...outcomes, ...replayed])).toEqual([]);

    // Each replay read one consistent state, whatever was waiting.
    const reports = successesOf(replayed) as Array<{ differences: unknown[] }>;
    expect(reports).toHaveLength(5);
    for (const report of reports) expect(report.differences).toEqual([]);

    const accounts = await accountsIn(tenant);
    expectNoNegatives(accounts);
    expect((await (await storeOf(tenant)).repositories.marketStates.find(market))?.tradeSequence).toBe(8);
    expect(worthOf(accounts)).toBe(creditsToMicro(2000 + 8 * 500 + 12 * 40));
    await expectReplayAgrees(tenant);
  });
});

// --- 5. The same money event several times ---

describe("duplicate money events", () => {
  it("one deposit delivered 6 times, one debit called 6 times, one failure delivered 4 times: each counts once", async () => {
    const tenant = await registerTenant(5);
    const user = "user-1";
    const paymentId = randomIds.newId();
    const payoutId = randomIds.newId();
    const deadlocksAtStart = await deadlockCount();

    // The user has no account yet, so only the ledger's unique keys can stop a double credit.
    const deposits = await Promise.allSettled(numbers(1, 6).map(() => cases.recordPaymentEvent.execute(depositOf(tenant, user, 500, paymentId))));
    expect(failureCodes(deposits)).toEqual([]);
    expect(successesOf(deposits).filter((result) => result === "credited")).toHaveLength(1);
    expect(successesOf(deposits).filter((result) => result === "duplicate")).toHaveLength(5);
    expect(balanceIn(await accountsIn(tenant), user)).toBe(creditsToMicro(500));

    // Payments repeats a debit after a lost answer: every answer says debited and the account is debited once.
    const debit = { caller: serviceCaller("payments"), idempotencyKey: payoutId, withdrawalId: payoutId, tenantId: tenant, userId: user, amount: 200 };
    const debits = await Promise.allSettled(numbers(1, 6).map(() => cases.debitWithdrawal.execute(debit)));
    expect(failureCodes(debits)).toEqual([]);
    expect(successesOf(debits).map((result) => result.kind)).toEqual(Array.from({ length: 6 }, () => "debited"));
    expect(balanceIn(await accountsIn(tenant), user)).toBe(creditsToMicro(300));

    // The payout failed and the event comes again and again: one refund.
    const failures = await Promise.allSettled(numbers(1, 4).map(() => cases.recordPaymentEvent.execute(failedWithdrawalOf(tenant, payoutId, user, 200))));
    expect(failureCodes(failures)).toEqual([]);
    expect(successesOf(failures).filter((result) => result === "refunded")).toHaveLength(1);
    expect(successesOf(failures).filter((result) => result === "duplicate")).toHaveLength(3);
    expect(await outboxRows("WithdrawalRefunded", payoutId)).toBe(1);

    const accounts = await accountsIn(tenant);
    expectNoNegatives(accounts);
    expect(balanceIn(accounts, user)).toBe(creditsToMicro(500));
    expect(worthOf(accounts)).toBe(creditsToMicro(500));
    await expectReplayAgrees(tenant);
    expect(await deadlockCount()).toBe(deadlocksAtStart);
  });

  it("one withdrawal id debited for two tenants at once: the first tenant keeps it and the other is refused", async () => {
    const [first, second] = [await registerTenant(7), await registerTenant(8)];
    for (const tenant of [first, second]) await cases.recordPaymentEvent.execute(depositOf(tenant, "user-1", 300));
    const payoutId = randomIds.newId();
    const debit = (tenant: string) => cases.debitWithdrawal.execute({ caller: serviceCaller("payments"), idempotencyKey: payoutId, withdrawalId: payoutId, tenantId: tenant, userId: "user-1", amount: 100 });

    const outcomes = await Promise.allSettled([debit(first), debit(second)]);

    expect(successesOf(outcomes)).toHaveLength(1);
    expect(failureCodes(outcomes)).toHaveLength(1);
    const balances = [balanceIn(await accountsIn(first), "user-1"), balanceIn(await accountsIn(second), "user-1")].map((micro) => micro ?? 0).sort(numerically);
    expect(balances).toEqual([creditsToMicro(200), creditsToMicro(300)]);
  });
});

// --- 6. The market maker's replacement racing orders ---

describe("ReplaceBotOrders racing orders", () => {
  it("three rounds of a replacement and 8 orders on one market: a replacement applies or answers stale_sequence, and each order fills from the book in force at its trade", async () => {
    const tenant = await registerTenant(6);
    const market = marketNo(400);
    const bookA = bookOf(400_000, 600_000, 800_000_000);
    const bookB = bookOf(420_000, 580_000, 600_000_000);
    await launchMarket(tenant, market, "creator-1", 2000, bookA);
    const buyers = numbers(1, 8).map((n) => `buyer-${String(n)}`);
    for (const buyer of buyers) await giveCredits(tenant, buyer, 500);
    const deadlocksAtStart = await deadlockCount();
    const cheapest = (offers: readonly Offer[], side: Side): number => Math.min(...offers.filter((offer) => offer.side === side).map((offer) => offer.priceMicro));

    let inForce = bookA;
    const sequences: number[] = [];
    for (const round of [1, 2, 3]) {
      const next = round % 2 === 1 ? bookB : bookA;
      const before = await cases.getBotBook.execute({ caller: MARKET_MAKER, marketId: market });
      expect(before.tradeSequence).toBe(sequences.length);

      const replace = () => cases.replaceBotOrders.execute({ caller: MARKET_MAKER, marketId: market, basedOnSequence: before.tradeSequence, offers: next });
      const orders = buyers.map((buyer, index) => () => cases.placeOrder.execute(buyOf(tenant, market, buyer, index % 2 === 0 ? "YES" : "NO", 10, `order-${buyer}-round-${String(round)}`)));
      const [startedReplace, startedOrders] = launchTogether<unknown>([replace], orders);
      const replaced = await Promise.allSettled(startedReplace ?? []);
      const placed = await Promise.allSettled(startedOrders ?? []);

      // The replacement is based on the sequence the bot read: it takes the market row first, or a trade came in between.
      expect(failureCodes(replaced).filter((code) => code !== "stale_sequence")).toEqual([]);
      expect(failureCodes(placed)).toEqual([]);
      const applied = successesOf(replaced)[0] as { offersPricedOnSequence: number | null } | undefined;

      // An order fills from the book in force at its trade: the old book up to the sequence the replacement was priced
      // on, the new one after it.
      const results = (successesOf(placed) as Array<{ result: { tradeSequence: number; side: Side; fills: Array<{ priceMicro: number }> } }>).map((entry) => entry.result);
      for (const result of results) {
        const priced = applied?.offersPricedOnSequence;
        const book = priced !== undefined && priced !== null && result.tradeSequence > priced ? next : inForce;
        expect(result.fills.map((fill) => fill.priceMicro), `trade ${String(result.tradeSequence)}`).toEqual([cheapest(book, result.side)]);
      }
      sequences.push(...results.map((result) => result.tradeSequence));
      if (applied !== undefined) inForce = next;
    }

    expect([...sequences].sort(numerically)).toEqual(numbers(1, 24));
    expect((await (await storeOf(tenant)).repositories.marketStates.find(market))?.tradeSequence).toBe(24);
    const accounts = await accountsIn(tenant);
    expectNoNegatives(accounts);
    expect(worthOf(accounts)).toBe(creditsToMicro(2000 + 8 * 500));
    await expectReplayAgrees(tenant);
    expect(await deadlockCount()).toBe(deadlocksAtStart);
    // With no order in flight, a replacement based on the current sequence applies.
    await quote(market, bookA);
  });
});

// --- 7. Sales racing each other, orders, a replacement and the resolution ---

const sellOf = (tenant: string, market: string, userId: string, side: Side, sharesMicro: number, key: string) => ({
  actor: actor(userId, "trader", tenant),
  idempotencyKey: key,
  marketId: market,
  side,
  sharesMicro,
});

const heldIn = (accounts: readonly AccountState[], userId: string, market: string) => accounts.find((account) => account.streamId === `account:${userId}`)?.positions[market];

const salesBy = async (tenant: string, userId: string): Promise<number> =>
  (await (await storeOf(tenant)).repositories.ledger.readStream(`account:${userId}`, { types: ["SharesSold"] })).length;

type Sale = { result: { tradeId: string; proceedsMicro: number }; replayed: boolean };

describe("sales racing sales, orders and a replacement", () => {
  it("never sell more than is held and sell once for one key", async () => {
    const tenant = await registerTenant(10);
    const market = marketNo(500);
    await launchMarket(tenant, market, "creator-1", 2000, bookOf(400_000, 600_000, 1_000_000_000));
    const holders = numbers(1, 6).map((n) => `holder-${String(n)}`);
    const buyers = numbers(1, 6).map((n) => `late-${String(n)}`);
    for (const user of [...holders, ...buyers]) await giveCredits(tenant, user, 100);
    for (const holder of holders) await cases.placeOrder.execute(buyOf(tenant, market, holder, "YES", 40));
    const deadlocksAtStart = await deadlockCount();

    // Each holder sells all of its 100 shares under two keys, the first of them sent twice.
    const sales = holders.flatMap((holder) => ["first", "first", "second"].map((name) => () => cases.sellShares.execute(sellOf(tenant, market, holder, "YES", 100_000_000, `sale-${holder}-${name}`))));
    const orders = buyers.map((buyer) => () => cases.placeOrder.execute(buyOf(tenant, market, buyer, "NO", 30)));
    const book = await cases.getBotBook.execute({ caller: MARKET_MAKER, marketId: market });
    const replace = () => cases.replaceBotOrders.execute({ caller: MARKET_MAKER, marketId: market, basedOnSequence: book.tradeSequence, offers: bookOf(400_000, 600_000, 900_000_000) });
    const [startedSales, startedOrders, startedReplace] = launchTogether<unknown>(sales, orders, [replace]);
    const [sold, placed, replaced] = await Promise.all([Promise.allSettled(startedSales ?? []), Promise.allSettled(startedOrders ?? []), Promise.allSettled(startedReplace ?? [])]);

    expect(failureCodes(placed)).toEqual([]);
    expect(failureCodes(replaced).filter((code) => code !== "stale_sequence")).toEqual([]);
    expect(failureCodes(sold).filter((code) => code !== "insufficient_shares")).toEqual([]);
    const answers = successesOf(sold) as Sale[];
    expect(answers.filter((answer) => !answer.replayed)).toHaveLength(holders.length);
    expect(new Set(answers.map((answer) => answer.result.tradeId)).size).toBe(holders.length);

    const accounts = await accountsIn(tenant);
    expectNoNegatives(accounts);
    for (const holder of holders) {
      expect(await salesBy(tenant, holder), holder).toBe(1);
      expect(heldIn(accounts, holder, market), holder).toBeUndefined();
      // Bought at 0.40 and sold against offers at 0.60: everything comes back.
      expect(balanceIn(accounts, holder), holder).toBe(creditsToMicro(100));
    }
    expect((await (await storeOf(tenant)).repositories.marketStates.find(market))?.tradeSequence).toBe(18);
    expect(worthOf(accounts)).toBe(creditsToMicro(2000 + 12 * 100));
    await expectReplayAgrees(tenant);
    expect(await deadlockCount()).toBe(deadlocksAtStart);
  });
});

describe("the limits of trades per day, over two Pods", () => {
  /** What a second Pod has: a pool and a store of its own on the same database. */
  async function withTwoPods(run: (place: Array<PlaceOrder["execute"]>, limits: TestRules) => Promise<void>): Promise<void> {
    const otherPool = createPool(container.getConnectionUri(), 40, logger);
    Object.assign(otherPool.options, { statement_timeout: 60_000, query_timeout: 61_000 });
    const limits = new TestRules();
    try {
      const pods = [store, new PostgresStore(otherPool, logger)].map((own) => new PlaceOrder({ store: own, clock: systemClock, ids: randomIds, logger, rules: limits }));
      await run(pods.map((pod) => pod.execute.bind(pod)), limits);
    } finally {
      await otherPool.end();
    }
  }

  const tradesIn = async (tenant: string): Promise<number> => {
    const rows = await (await storeOf(tenant)).repositories.ledger.readAll(0, 10_000);
    return rows.filter((row) => row.type === "SharesBought").length;
  };

  it("never lets a trader or an organization pass its limit, with every order in a market of its own", async () => {
    const tenant = await registerTenant(13);
    const markets = numbers(530, 541).map(marketNo);
    for (const market of markets) await launchMarket(tenant, market, "creator-1", 100, bookOf(400_000, 600_000, 100_000_000));
    const users = markets.map((_, index) => `busy-${String(index)}`);
    for (const user of ["eager", ...users]) await giveCredits(tenant, user, 100);
    const deadlocksAtStart = await deadlockCount();

    await withTwoPods(async (place, limits) => {
      limits.rules = { ...limits.rules, userTradesPerDayMax: 4 };
      const byOne = await Promise.allSettled(markets.map((market, index) => place[index % 2]!(buyOf(tenant, market, "eager", "YES", 1, `eager-key-${String(index)}`))));
      expect(successesOf(byOne)).toHaveLength(4);
      expect(new Set(failureCodes(byOne))).toEqual(new Set(["too_many_trades"]));

      limits.rules = { ...limits.rules, tenantTradesPerDayMax: 9 };
      const byAll = await Promise.allSettled(markets.map((market, index) => place[index % 2]!(buyOf(tenant, market, users[index]!, "YES", 1))));
      expect(successesOf(byAll)).toHaveLength(5);
      expect(new Set(failureCodes(byAll))).toEqual(new Set(["too_many_trades"]));
      expect(await tradesIn(tenant)).toBe(9);

      // What was traded before answers a repeat of its key, whatever the limit says by now.
      const [done] = successesOf(byAll);
      const which = byAll.findIndex((outcome) => outcome.status === "fulfilled");
      expect(await place[1 - (which % 2)]!(buyOf(tenant, markets[which]!, users[which]!, "YES", 1))).toEqual({ result: done?.result, replayed: true });
    });
    await expectReplayAgrees(tenant);
    expect(await deadlockCount()).toBe(deadlocksAtStart);
  });

  it("holds an organization to its limit when the trades begin far below it, where they do not take turns", async () => {
    const tenant = await registerTenant(14);
    const markets = numbers(550, 555).map(marketNo);
    for (const market of markets) await launchMarket(tenant, market, "creator-1", 200, bookOf(400_000, 600_000, 200_000_000));
    const users = numbers(1, 24).map((n) => `crowd-${String(n)}`);
    for (const user of users) await giveCredits(tenant, user, 100);

    await withTwoPods(async (place, limits) => {
      limits.rules = { ...limits.rules, tenantTradesPerDayMax: 108 };
      const outcomes = [];
      for (const round of numbers(1, 5)) {
        outcomes.push(...(await Promise.allSettled(users.map((user, index) => place[index % 2]!(buyOf(tenant, markets[index % markets.length]!, user, "YES", 1, `round-${String(round)}-${user}`))))));
      }
      expect(successesOf(outcomes)).toHaveLength(108);
      expect(failureCodes(outcomes)).toEqual(Array.from({ length: 12 }, () => "too_many_trades"));
    });
    expect(await tradesIn(tenant)).toBe(108);
  });
});

describe("a resolution racing sales", () => {
  it.each(["YES", "INVALID"] as const)("%s: a sale is paid for before the settlement or refused after it, and settles only what is left", async (outcome) => {
    const tenant = await registerTenant(outcome === "YES" ? 11 : 12);
    const market = marketNo(outcome === "YES" ? 510 : 520);
    // Twelve holders buy 1200 shares between them; the 2000 credits of funding back 1500 a side.
    await launchMarket(tenant, market, "creator-1", 2000, bookOf(400_000, 600_000, 1_500_000_000));
    const holders = numbers(1, 12).map((n) => `${outcome.toLowerCase()}-holder-${String(n)}`);
    for (const holder of holders) {
      await giveCredits(tenant, holder, 100);
      await cases.placeOrder.execute(buyOf(tenant, market, holder, "YES", 40));
    }
    const deadlocksAtStart = await deadlockCount();

    const sales = holders.map((holder, index) => () => cases.sellShares.execute(sellOf(tenant, market, holder, "YES", index % 2 === 0 ? 100_000_000 : 33_333_333, `sale-${holder}`)));
    const resolutions = numbers(1, 2).map(() => () => cases.recordMarketEvent.execute(resolutionOf(tenant, market, "creator-1", outcome)));
    const [startedSales, startedResolutions] = launchTogether<unknown>(sales, resolutions);
    const [sold, settled] = await Promise.all([Promise.allSettled(startedSales ?? []), Promise.allSettled(startedResolutions ?? [])]);

    expect(failureCodes(settled)).toEqual([]);
    expect(successesOf(settled).filter((result) => result === "settled")).toHaveLength(1);
    expect(failureCodes(sold).filter((code) => code !== "market_not_open")).toEqual([]);

    const accounts = await accountsIn(tenant);
    expectNoNegatives(accounts);
    expect(accounts.flatMap((account) => Object.keys(account.positions))).toEqual([]);
    for (const [index, holder] of holders.entries()) {
      const answer = sold[index];
      const proceeds = answer?.status === "fulfilled" ? (answer.value as Sale).result.proceedsMicro : 0;
      const shares = proceeds === 0 ? 0 : index % 2 === 0 ? 100_000_000 : 33_333_333;
      // YES pays a credit for each share kept; INVALID gives back the 40 paid less what the sale brought.
      const expected = outcome === "YES" ? creditsToMicro(60) + proceeds + (100_000_000 - shares) : creditsToMicro(100);
      expect(balanceIn(accounts, holder), holder).toBe(expected);
    }
    expect(worthOf(accounts)).toBe(creditsToMicro(2000 + 12 * 100));
    await expectReplayAgrees(tenant);
    expect(await deadlockCount()).toBe(deadlocksAtStart);
  });
});
