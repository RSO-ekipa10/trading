import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MigrationLockTimeout } from "../../src/adapters/postgres/migrate.js";
import type { Offer } from "../../src/domain/order-book.js";
import { CREDIT, DEFAULT_OFFERS, fundInput, grant, marketClosed, openMarket, order } from "../usecases/core.js";
import { CREATOR, MARKET_1, MARKET_2, TENANT_A, TENANT_B, TRADER } from "../support/fakes.js";
import { asTrader, call, callInternal, createHarness, expectInternalContract, sign, signService } from "../support/harness.js";
import type { Harness } from "../support/harness.js";

// What the other internal tests (service-auth, bot-book) leave out: a tenant seen for the first time, and a book through
// the stages of a market.

const UNSEEN_TENANT = "018f3c1e-7a00-7000-8000-0000000000cc";
const MARKET_3 = "018f3c1e-7a00-7000-8000-000000000103";
const FUNDED_ONLY = "018f3c1e-7a00-7000-8000-000000000104";
const bookUrl = (marketId: string) => `/v1/internal/markets/${marketId}/bot-book`;
const ordersUrl = (marketId: string) => `/v1/internal/markets/${marketId}/bot-orders`;
const BOT_ORDERS = "/v1/internal/markets/{marketId}/bot-orders";

describe("a tenant that has not been announced", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(() => h.close());

  it("is registered by the funding of a market, which then fails for the creator's credits and not for the tenant", async () => {
    expect(h.core.store.snapshot().tenants).not.toContain(UNSEEN_TENANT);

    const answer = await callInternal(h, "POST", "/v1/internal/market-funding", {
      token: await signService("markets"),
      headers: { "idempotency-key": MARKET_3 },
      body: { marketId: MARKET_3, tenantId: UNSEEN_TENANT, creatorId: "nobody", amount: 100 },
    });

    expect(answer.status).toBe(409);
    expect(answer.body).toMatchObject({ code: "insufficient_credits" });
    expect(h.core.store.snapshot().tenants).toContain(UNSEEN_TENANT);
  });

  it("is registered by a debit too, for a user who has no account and so has nothing to take", async () => {
    const unseen = "018f3c1e-7a00-7000-8000-0000000000cd";
    const answer = await callInternal(h, "POST", "/v1/internal/debits", {
      token: await signService("payments"),
      body: { withdrawalId: "018f3c1e-7a00-7000-8000-0000000000d3", tenantId: unseen, userId: "nobody", amount: 5 },
    });

    expect(answer.status).toBe(409);
    expect(answer.body).toMatchObject({ code: "insufficient_credits" });
    expect(h.core.store.snapshot().tenants).toContain(unseen);
  });

  it.each([
    ["a schema that did not get a lock in time", new MigrationLockTimeout("nothing of it was kept")],
    ["a deadlock", Object.assign(new Error("deadlock detected"), { code: "40P01" })],
  ])("is no failure of the service after %s: a funding and a debit may be repeated", async (_case, failure) => {
    const ensureTenant = vi.spyOn(h.core.store, "ensureTenant").mockRejectedValue(failure);
    const answers = [
      await callInternal(h, "POST", "/v1/internal/market-funding", { token: await signService("markets"), headers: { "idempotency-key": MARKET_3 }, body: { marketId: MARKET_3, tenantId: UNSEEN_TENANT, creatorId: CREATOR, amount: 100 } }),
      await callInternal(h, "POST", "/v1/internal/debits", { token: await signService("payments"), body: { withdrawalId: "018f3c1e-7a00-7000-8000-0000000000d4", tenantId: UNSEEN_TENANT, userId: "nobody", amount: 5 } }),
    ];
    ensureTenant.mockRestore();

    for (const answer of answers) expect([answer.status, answer.body?.["code"]]).toEqual([503, "database_unavailable"]);
  });

  it("is the one in the body of a funding and not the one in a token that names another organization", async () => {
    await grant(h.core, CREATOR, 100);
    const token = await sign({ sub: "service-account-markets", azp: "markets", memberships: { [TENANT_B]: ["/tenant-admin"] } });

    const answer = await callInternal(h, "POST", "/v1/internal/market-funding", { token, headers: { "idempotency-key": MARKET_1 }, body: { marketId: MARKET_1, tenantId: TENANT_A, creatorId: CREATOR, amount: 100 } });

    expect(answer.status).toBe(201);
    expect(h.core.store.snapshot().directory[MARKET_1]).toBe(TENANT_A);
  });
});

describe("the bot's book through the life of a market", () => {
  let h: Harness;
  let marketMaker: string;
  const put = (marketId: string, basedOnSequence: number, offers: readonly Offer[]) =>
    callInternal(h, "PUT", ordersUrl(marketId), { token: marketMaker, body: { basedOnSequence, offers } });
  const getBook = (marketId: string) => callInternal(h, "GET", bookUrl(marketId), { token: marketMaker });
  const offer = (side: "YES" | "NO", priceMicro: number, sharesMicro = 10 * CREDIT): Offer => ({ side, priceMicro, sharesMicro });

  beforeAll(async () => {
    h = await createHarness();
    marketMaker = await signService("market-maker");
    await openMarket(h.core);
    await openMarket(h.core, { marketId: MARKET_2, creatorId: "admin-2" });
    await openMarket(h.core, { marketId: MARKET_3, creatorId: "admin-3", tenantId: TENANT_B });
  });
  afterAll(() => h.close());

  it("is replaced after a trade only on the market's trade sequence, not on the sequence the offers were priced on", async () => {
    await grant(h.core, TRADER, 100);
    await order(h.core, TRADER, { marketId: MARKET_2, amount: 10 });

    const book = (await getBook(MARKET_2)).body as { tradeSequence: number; offersPricedOnSequence: number };
    // A fill leaves the sequence the offers were priced on as it was, so after a trade the two differ.
    expect([book.tradeSequence, book.offersPricedOnSequence]).toEqual([1, 0]);

    const lowered = [offer("YES", 420_000), offer("NO", 580_000)];
    const pricedOn = await put(MARKET_2, book.offersPricedOnSequence, lowered);
    expect(pricedOn.status).toBe(409);
    expect(pricedOn.body).toMatchObject({ code: "stale_sequence", tradeSequence: 1 });
    expectInternalContract(BOT_ORDERS, "PUT", pricedOn);

    const current = await put(MARKET_2, book.tradeSequence, lowered);
    expect(current.status).toBe(200);
    expect(current.body).toMatchObject({ tradeSequence: 1, offersPricedOnSequence: 1, offers: lowered });
    expectInternalContract(BOT_ORDERS, "PUT", current);
  });

  it("is cancelled by an empty list, and then a quote finds no liquidity", async () => {
    const empty = await put(MARKET_1, 0, []);
    expect(empty.status).toBe(200);
    expect(empty.body).toMatchObject({ offers: [], offersPricedOnSequence: null });

    const quote = await call(h, "GET", `/v1/trading/quote?marketId=${MARKET_1}&side=YES&amount=1`, { user: asTrader() });
    expect(quote.status).toBe(409);
    expect(quote.body).toMatchObject({ code: "insufficient_liquidity", maxAmount: 0 });
    expect((await put(MARKET_1, 0, DEFAULT_OFFERS)).status).toBe(200);
  });

  it("takes offers while the market is only funded, though an order there is refused", async () => {
    await grant(h.core, "admin-4", 100);
    await h.core.useCases.fundMarket.execute(fundInput(FUNDED_ONLY, 100, { creatorId: "admin-4" }));

    const rested = await put(FUNDED_ONLY, 0, [offer("YES", 400_000), offer("NO", 600_000)]);
    expect(rested.status).toBe(200);
    expect(rested.body).toMatchObject({ market: { status: "funded" } });

    await grant(h.core, "trader-4", 10);
    await expect(order(h.core, "trader-4", { marketId: FUNDED_ONLY, amount: 1 })).rejects.toMatchObject({ code: "market_not_open" });
  });

  it("is refused once the market has closed, which also cancelled the offers", async () => {
    await h.core.useCases.recordMarketEvent.execute(marketClosed(h.core, { marketId: MARKET_2, version: 5 }));

    const refused = await put(MARKET_2, 1, [offer("YES", 420_000)]);

    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: "market_not_open" });
    expectInternalContract(BOT_ORDERS, "PUT", refused);
    expect((await getBook(MARKET_2)).body?.["offers"]).toEqual([]);
  });

  it("is served for the market of any tenant, because the tenant comes from the directory and not from the token", async () => {
    const answer = await getBook(MARKET_3);

    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ market: { marketId: MARKET_3, tenantId: TENANT_B } });
  });
});
