import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConcurrentUpdate } from "../../src/usecases/errors.js";
import { TENANT_REACTIVATED_TYPE, TENANT_SUSPENDED_TYPE } from "../../src/domain/tenant.js";
import { CREDIT, fundInput, grant, marketClosed, openMarket, order } from "../usecases/core.js";
import { CREATOR, MARKET_1, MARKET_2, TENANT_A, TENANT_B, TRADER } from "../support/fakes.js";
import { asTenantAdmin, asTrader, call, callInternal, createHarness, expectPublicContract, newKey, signService, withKey } from "../support/harness.js";
import type { Answer, Harness } from "../support/harness.js";
import type { TokenOptions } from "../support/tokens.js";

const MARKET_3 = "018f3c1e-7a00-7000-8000-000000000103";
const UNKNOWN_MARKET = "018f3c1e-7a00-7000-8000-0000000000f1";
/** A tenant that has no TenantCreated behind it. */
const UNREGISTERED = "018f3c1e-7a00-7000-8000-0000000000cc";
const NOT_REGISTERED = asTrader("stranger", UNREGISTERED);

const QUOTE = "/v1/trading/quote";
const ORDERS = "/v1/trading/orders";
const PORTFOLIO = "/v1/trading/portfolio";
const SALE_QUOTE = "/v1/trading/sale-quote";
const SALES = "/v1/trading/sales";

/** A market that is funded but whose MarketOpened has not been handled yet. */
async function fundedOnly(h: Harness, marketId: string): Promise<void> {
  await grant(h.core, CREATOR, 100);
  await h.core.useCases.fundMarket.execute(fundInput(marketId, 100));
}

const quoteUrl = (marketId: string, side = "YES", amount: number | string = 10) => `${QUOTE}?marketId=${marketId}&side=${side}&amount=${amount}`;
const orderBody = (marketId: string, patch: Record<string, unknown> = {}) => ({ marketId, side: "YES", amount: 10, ...patch });
const fieldsOf = (answer: Answer): string[] => (answer.body?.["errors"] as Array<{ field: string }>).map((error) => error.field);

describe("GET /v1/trading/quote", () => {
  let h: Harness;
  const quote = (url: string, user: TokenOptions = asTrader()) => call(h, "GET", url, { user });
  beforeAll(async () => {
    h = await createHarness();
    await openMarket(h.core);
    await fundedOnly(h, MARKET_2);
    const closing = await openMarket(h.core, { marketId: MARKET_3, creatorId: "admin-3" });
    await h.core.useCases.recordMarketEvent.execute(marketClosed(h.core, { marketId: closing }));
  });
  afterAll(() => h.close());

  it("prices the buy from the cheapest offer up and spends exactly the amount, without changing anything", async () => {
    const before = JSON.stringify(h.core.store.snapshot().tenantData);

    const answer = await quote(quoteUrl(MARKET_1));

    expect(answer.status).toBe(200);
    // 10 credits at 0.40 buy 25 shares in one fill.
    expect(answer.body).toMatchObject({
      ...{ marketId: MARKET_1, side: "YES", amount: 10 },
      ...{ costMicro: 10 * CREDIT, sharesMicro: 25 * CREDIT, averagePriceMicro: 400_000, worstPriceMicro: 400_000 },
      fills: [{ priceMicro: 400_000, sharesMicro: 25 * CREDIT, costMicro: 10 * CREDIT }],
      tradeSequence: 0,
      quotedAt: h.core.clock.now().toISOString(),
    });
    expectPublicContract(QUOTE, "GET", answer);
    await quote(quoteUrl(MARKET_1, "NO", 50));
    expect(JSON.stringify(h.core.store.snapshot().tenantData)).toBe(before);
  });

  it("goes up the book when the cheapest offer is not enough, on either side", async () => {
    const yes = await quote(quoteUrl(MARKET_1, "YES", 60));
    expect(yes.body?.["fills"]).toHaveLength(2);
    expect(yes.body?.["worstPriceMicro"]).toBe(450_000);

    // 10 credits buy 16 666 666 microshares at 0.60; the cost rounds up, so the average is 600 001, in the bot's favour.
    const no = await quote(quoteUrl(MARKET_1, "NO"));
    expect(no.body).toMatchObject({ side: "NO", worstPriceMicro: 600_000, sharesMicro: 16_666_666, costMicro: 10 * CREDIT, averagePriceMicro: 600_001 });
  });

  it("is open to a tenant admin, and takes the market id in capitals", async () => {
    expect((await quote(quoteUrl(MARKET_1), asTenantAdmin())).status).toBe(200);
    const upper = await quote(quoteUrl(MARKET_1.toUpperCase()));
    expect(upper.status).toBe(200);
    expect(upper.body?.["marketId"]).toBe(MARKET_1);
  });

  it("answers 400 and names the fields of a query that is not valid", async () => {
    const valid = quoteUrl(MARKET_1);
    const cases = new Map<string, string>([
      ["nonsense", `${valid}&nonsense=1`],
      ["tenantId", `${valid}&tenantId=${TENANT_B}`],
      ["marketId", `${QUOTE}?side=YES&amount=10`],
      ["amount", `${QUOTE}?marketId=${MARKET_1}&side=NO`],
    ]);
    const badValues: Array<[string, string]> = [["marketId", quoteUrl("not-a-uuid")]];
    for (const side of ["yes", "MAYBE"]) badValues.push(["side", quoteUrl(MARKET_1, side)]);
    for (const amount of [0, 1_000_001, "2.5", "ten"]) badValues.push(["amount", quoteUrl(MARKET_1, "YES", amount)]);
    for (const [field, url] of [...[...cases].map(([field, url]) => [field, url] as [string, string]), ...badValues]) {
      const answer = await quote(url);
      expect(answer.status, url).toBe(400);
      expect(answer.body, url).toMatchObject({ code: "validation_failed", type: "urn:chance:problem:validation-failed" });
      expect(fieldsOf(answer), url).toContain(field);
      expectPublicContract(QUOTE, "GET", answer);
    }
  });

  it("answers 404 for an unknown market, and the same for the market of another tenant", async () => {
    const unknown = await quote(quoteUrl(UNKNOWN_MARKET));
    const foreign = await quote(quoteUrl(MARKET_1), asTrader("trader-b", TENANT_B));
    expect([unknown.status, foreign.status]).toEqual([404, 404]);
    expect({ ...foreign.body, instance: undefined }).toEqual({ ...unknown.body, instance: undefined });
    expectPublicContract(QUOTE, "GET", foreign);
  });

  it("answers 409 market_not_open for a market that is only funded and for one that is closed", async () => {
    for (const marketId of [MARKET_2, MARKET_3]) {
      const answer = await quote(quoteUrl(marketId));
      expect(answer.status, marketId).toBe(409);
      expect(answer.body).toMatchObject({ code: "market_not_open", type: "urn:chance:problem:market-not-open" });
      expectPublicContract(QUOTE, "GET", answer);
    }
  });

  it("answers 409 insufficient_liquidity with the most the offers take, and quotes that amount", async () => {
    const answer = await quote(quoteUrl(MARKET_1, "YES", 131));
    expect(answer.status).toBe(409);
    expect(answer.body).toMatchObject({ code: "insufficient_liquidity", maxAmount: 130 });
    expectPublicContract(QUOTE, "GET", answer);
    expect((await quote(quoteUrl(MARKET_1, "YES", 130))).status).toBe(200);
  });

  it("answers 503 with Retry-After while the tenant is being set up", async () => {
    const answer = await quote(quoteUrl(MARKET_1), NOT_REGISTERED);
    expect(answer.status).toBe(503);
    expect(answer.headers["retry-after"]).toBe("5");
    expect(answer.body).toMatchObject({ code: "tenant_not_ready" });
    expectPublicContract(QUOTE, "GET", answer);
  });
});

describe("POST /v1/trading/orders", () => {
  let h: Harness;
  /** An order of the trader by default, with a key of its own unless one is given or left out (null). */
  const place = (body: unknown, key: string | null = newKey(h.core), user: TokenOptions = asTrader()) =>
    call(h, "POST", ORDERS, { user, body, ...(key === null ? {} : { headers: withKey(key) }) });
  /** Changes the trading rules for the length of `run`. */
  async function withRules<T>(change: Partial<typeof h.core.rules.rules>, run: () => Promise<T>): Promise<T> {
    const saved = h.core.rules.rules;
    h.core.rules.rules = { ...saved, ...change };
    try {
      return await run();
    } finally {
      h.core.rules.rules = saved;
    }
  }
  beforeAll(async () => {
    h = await createHarness();
    await openMarket(h.core);
    await fundedOnly(h, MARKET_2);
    await grant(h.core, TRADER, 500);
  });
  afterAll(async () => {
    await h.close();
  });

  it("answers 201 with what was bought: the fills, the balance, the position and the trade sequence", async () => {
    const answer = await place(orderBody(MARKET_1));

    expect(answer.status).toBe(201);
    expect(answer.body).toMatchObject({ marketId: MARKET_1, side: "YES", amount: 10, tradeSequence: 1 });
    expect(answer.body).toMatchObject({ costMicro: 10 * CREDIT, sharesMicro: 25 * CREDIT, averagePriceMicro: 400_000 });
    expect(answer.body).toMatchObject({ balanceMicro: 490 * CREDIT, position: { marketId: MARKET_1, yesMicro: 25 * CREDIT, noMicro: 0 } });
    expect(answer.body?.["tradeId"]).toMatch(/^[0-9a-f-]{36}$/);
    expectPublicContract(ORDERS, "POST", answer);
  });

  it("answers a key that completed before with 200 and the same order, and buys nothing again", async () => {
    const key = newKey(h.core);
    const first = await place(orderBody(MARKET_1, { amount: 20 }), key);
    const again = await place(orderBody(MARKET_1, { amount: 20 }), key);

    expect([first.status, again.status]).toEqual([201, 200]);
    expect(again.body).toEqual(first.body);
    expectPublicContract(ORDERS, "POST", again);
    const { body } = await call(h, "GET", PORTFOLIO, { user: asTrader() });
    expect(body?.["recentTrades"].filter((trade: { tradeId: string }) => trade.tradeId === first.body?.["tradeId"])).toHaveLength(1);
  });

  it("still answers 200 to a retry after orders were paused or the maximum was lowered", async () => {
    const key = newKey(h.core);
    const body = orderBody(MARKET_1, { amount: 5 });
    const first = await place(body, key);
    expect(first.status).toBe(201);

    const whilePaused = await withRules({ ordersEnabled: false }, () => place(body, key));
    const afterLowering = await withRules({ orderAmountMax: 1 }, () => place(body, key));

    for (const retry of [whilePaused, afterLowering]) {
      expect(retry.status).toBe(200);
      expect(retry.body).toEqual(first.body);
    }
  });

  it("answers 422 when a key comes back with another body", async () => {
    const key = newKey(h.core);
    expect((await place(orderBody(MARKET_1), key)).status).toBe(201);
    for (const patch of [{ amount: 11 }, { side: "NO" }, { maxAveragePriceMicro: 500_000 }]) {
      const answer = await place(orderBody(MARKET_1, patch), key);
      expect(answer.status, JSON.stringify(patch)).toBe(422);
      expect(answer.body).toMatchObject({ code: "idempotency_key_reused", type: "urn:chance:problem:idempotency-key-reused" });
      expectPublicContract(ORDERS, "POST", answer);
    }
  });

  it("answers 400 and names the field of a body or an Idempotency-Key that is not valid", async () => {
    const valid = orderBody(MARKET_1);
    const cases: Array<[string, unknown, string | null, string]> = [
      ["a missing key", valid, null, "Idempotency-Key"],
      ["a short key", valid, "abc", "Idempotency-Key"],
      ["a key with spaces", valid, "a key with spaces", "Idempotency-Key"],
      ["a field of the tenant", orderBody(MARKET_1, { tenantId: TENANT_B }), newKey(h.core), "tenantId"],
      ["an amount as text", orderBody(MARKET_1, { amount: "10" }), newKey(h.core), "amount"],
      ["an amount with decimals", orderBody(MARKET_1, { amount: 10.5 }), newKey(h.core), "amount"],
      ["an amount of zero", orderBody(MARKET_1, { amount: 0 }), newKey(h.core), "amount"],
      ["an amount above the contract", orderBody(MARKET_1, { amount: 1_000_001 }), newKey(h.core), "amount"],
      ["a market id that is no UUID", orderBody("not-a-uuid"), newKey(h.core), "marketId"],
      ["a side in lower case", orderBody(MARKET_1, { side: "yes" }), newKey(h.core), "side"],
      ["a price limit of zero", orderBody(MARKET_1, { maxAveragePriceMicro: 0 }), newKey(h.core), "maxAveragePriceMicro"],
      ["a price limit of a whole credit", orderBody(MARKET_1, { maxAveragePriceMicro: CREDIT }), newKey(h.core), "maxAveragePriceMicro"],
      ["a price limit as text", orderBody(MARKET_1, { maxAveragePriceMicro: "300000" }), newKey(h.core), "maxAveragePriceMicro"],
      ["no amount", { marketId: MARKET_1, side: "YES" }, newKey(h.core), "amount"],
      ["no body", undefined, newKey(h.core), "body"],
    ];
    for (const [name, body, key, field] of cases) {
      const refused = await place(body, key);
      expect(refused.status, name).toBe(400);
      expect(refused.body, name).toMatchObject({ code: "validation_failed" });
      expect(fieldsOf(refused), name).toContain(field);
      expectPublicContract(ORDERS, "POST", refused);
    }
  });

  it("answers 400 above ORDER_AMOUNT_MAX, and lets an order at the maximum through", async () => {
    await withRules({ orderAmountMax: 5 }, async () => {
      const refused = await place(orderBody(MARKET_1, { amount: 6 }));
      expect(refused.status).toBe(400);
      expect(fieldsOf(refused)).toEqual(["amount"]);
      expect((await place(orderBody(MARKET_1, { amount: 5 }))).status).toBe(201);
    });
  });

  it("answers 404 for an unknown market, and the same for the market of another tenant", async () => {
    await grant(h.core, "trader-b", 100, TENANT_B);
    const unknown = await place(orderBody(UNKNOWN_MARKET));
    const foreign = await place(orderBody(MARKET_1), newKey(h.core), asTrader("trader-b", TENANT_B));
    expect([unknown.status, foreign.status]).toEqual([404, 404]);
    expectPublicContract(ORDERS, "POST", foreign);
  });

  it("answers 409 market_not_open for a market that is only funded and for one that has closed", async () => {
    expect((await place(orderBody(MARKET_2))).body).toMatchObject({ code: "market_not_open" });

    await openMarket(h.core, { marketId: MARKET_3, creatorId: "admin-3" });
    await h.core.useCases.recordMarketEvent.execute(marketClosed(h.core, { marketId: MARKET_3 }));
    const closed = await place(orderBody(MARKET_3));
    expect(closed.status).toBe(409);
    expect(closed.body).toMatchObject({ code: "market_not_open" });
    expectPublicContract(ORDERS, "POST", closed);
  });

  it("answers 409 insufficient_credits without keeping the key, so the same key works once there are credits", async () => {
    const key = newKey(h.core);
    const refused = await place(orderBody(MARKET_1), key, asTrader("poor-1"));
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: "insufficient_credits", type: "urn:chance:problem:insufficient-credits" });
    expectPublicContract(ORDERS, "POST", refused);

    await grant(h.core, "poor-1", 50);
    expect((await place(orderBody(MARKET_1), key, asTrader("poor-1"))).status).toBe(201);
  });

  it("answers 409 insufficient_liquidity with maxAmount", async () => {
    const answer = await place(orderBody(MARKET_1, { amount: 131 }));
    expect(answer.status).toBe(409);
    expect(answer.body).toMatchObject({ code: "insufficient_liquidity" });
    expect(answer.body?.["maxAmount"]).toBeLessThan(131);
    expectPublicContract(ORDERS, "POST", answer);
  });

  it("answers 409 price_limit_exceeded with a fresh quote, and buys nothing", async () => {
    const balance = async () => (await call(h, "GET", PORTFOLIO, { user: asTrader() })).body?.["balanceMicro"];
    const before = await balance();

    const answer = await place(orderBody(MARKET_1, { maxAveragePriceMicro: 300_000 }));

    expect(answer.status).toBe(409);
    expect(answer.body).toMatchObject({ code: "price_limit_exceeded", maxAveragePriceMicro: 300_000 });
    const fresh = answer.body?.["quote"];
    expect(fresh).toMatchObject({ marketId: MARKET_1, side: "YES", amount: 10 });
    // The quote is the one the order would have paid: above the limit, and the same average as the problem names.
    expect(fresh.averagePriceMicro).toBe(answer.body?.["averagePriceMicro"]);
    expect(fresh.averagePriceMicro).toBeGreaterThan(300_000);
    expect(typeof fresh.quotedAt).toBe("string");
    expectPublicContract(ORDERS, "POST", answer);
    expect(await balance()).toBe(before);
    // The limit is a ceiling on the average price, so an order at that price goes through.
    expect((await place(orderBody(MARKET_1, { maxAveragePriceMicro: fresh.averagePriceMicro }))).status).toBe(201);
  });

  it("answers 503 with Retry-After while orders are paused, and takes the same order when they are back", async () => {
    const key = newKey(h.core);
    const paused = await withRules({ ordersEnabled: false }, () => place(orderBody(MARKET_1), key));
    expect(paused.status).toBe(503);
    expect(paused.headers["retry-after"]).toBe("30");
    expect(paused.body).toMatchObject({ code: "orders_paused" });
    expectPublicContract(ORDERS, "POST", paused);

    expect((await place(orderBody(MARKET_1), key)).status).toBe(201);
  });

  it("answers 429 with Retry-After once the trader or the organization has made the trades of a day, and a repeated key as before", async () => {
    const key = newKey(h.core);
    const first = await place(orderBody(MARKET_1), key);
    expect(first.status).toBe(201);

    for (const [limit, detail] of [["userTradesPerDayMax", "You have"], ["tenantTradesPerDayMax", "Your organization has"]] as const) {
      const [refused, repeated] = await withRules({ [limit]: 1 }, async () => [await place(orderBody(MARKET_1)), await place(orderBody(MARKET_1), key)] as const);
      expect(refused.status).toBe(429);
      expect(refused.headers["retry-after"]).toBe("86400");
      expect(refused.body).toMatchObject({ code: "too_many_trades", type: "urn:chance:problem:too-many-trades", detail: `${detail} reached the limit of 1 trades in 24 hours; nothing was traded` });
      expectPublicContract(ORDERS, "POST", refused);
      expect(repeated.status).toBe(200);
      expect(repeated.body).toEqual(first.body);
    }
  });

  it("answers 503 for a tenant that is not set up, and for accounts that keep changing under the order", async () => {
    const notReady = await place(orderBody(MARKET_1), newKey(h.core), NOT_REGISTERED);
    expect(notReady.status).toBe(503);
    expect(notReady.headers["retry-after"]).toBe("5");
    expect(notReady.body).toMatchObject({ code: "tenant_not_ready" });

    const { placeOrder } = h.core.useCases;
    const execute = placeOrder.execute.bind(placeOrder);
    placeOrder.execute = () => Promise.reject(new ConcurrentUpdate());
    try {
      const busy = await place(orderBody(MARKET_1));
      expect(busy.status).toBe(503);
      expect(busy.headers["retry-after"]).toBe("1");
      expect(busy.body).toMatchObject({ code: "concurrent_update" });
      expectPublicContract(ORDERS, "POST", busy);
    } finally {
      placeOrder.execute = execute;
    }
  });

  it("carries the caller's correlation id into the TradeExecuted that is written with the order", async () => {
    const answer = await call(h, "POST", ORDERS, { user: asTrader(), headers: { ...withKey(newKey(h.core)), "x-correlation-id": "trace-order-1" }, body: orderBody(MARKET_1) });
    expect(answer.status).toBe(201);

    const written = h.core.store
      .snapshot()
      .outbox.find((row) => row.type === "si.chance.trading.TradeExecuted.v1" && (row.payload.data as { tradeId: string }).tradeId === answer.body?.["tradeId"]);
    expect(written?.payload).toMatchObject({ correlationid: "trace-order-1", subject: `market/${MARKET_1}` });
  });
});

describe("selling over HTTP", () => {
  let h: Harness;
  const saleBody = (patch: Record<string, unknown> = {}) => ({ marketId: MARKET_1, side: "YES", sharesMicro: 10 * CREDIT, ...patch });
  const sale = (body: unknown, key: string | null = newKey(h.core), user: TokenOptions = asTrader()) =>
    call(h, "POST", SALES, { user, body, ...(key === null ? {} : { headers: withKey(key) }) });
  const quoteSale = (query: string, user: TokenOptions = asTrader()) => call(h, "GET", `${SALE_QUOTE}?${query}`, { user });
  /** A trader who holds 25 YES shares and has 90 credits, on a fresh market. */
  beforeEach(async () => {
    h = await createHarness();
    await openMarket(h.core);
    await grant(h.core, TRADER, 100);
    await order(h.core, TRADER, { amount: 10 });
  });
  afterEach(() => h.close());

  it("quotes a sale, sells with 201 and answers the same key with 200 and the same sale", async () => {
    const quoted = await quoteSale(`marketId=${MARKET_1.toUpperCase()}&side=YES&sharesMicro=${10 * CREDIT}`);
    expect(quoted.status).toBe(200);
    expect(quoted.body).toMatchObject({ marketId: MARKET_1, proceedsMicro: 4 * CREDIT, costMicro: 6 * CREDIT, averagePriceMicro: 400_000, tradeSequence: 1 });
    expectPublicContract(SALE_QUOTE, "GET", quoted);

    const key = newKey(h.core);
    const sold = await sale(saleBody({ minProceedsMicro: 4 * CREDIT }), key);
    const again = await sale(saleBody({ minProceedsMicro: 4 * CREDIT }), key);

    expect([sold.status, again.status]).toEqual([201, 200]);
    expect(sold.body).toMatchObject({ proceedsMicro: 4 * CREDIT, balanceMicro: 94 * CREDIT, position: { yesMicro: 15 * CREDIT, noMicro: 0 }, tradeSequence: 2 });
    expect(again.body).toEqual(sold.body);
    expectPublicContract(SALES, "POST", sold);

    const portfolio = await call(h, "GET", PORTFOLIO, { user: asTrader() });
    expect(portfolio.body?.["recentTrades"]).toMatchObject([{ kind: "sale", proceedsMicro: 4 * CREDIT }, { kind: "buy", proceedsMicro: null }]);
    expectPublicContract(PORTFOLIO, "GET", portfolio);
  });

  it("answers 409 with what is held, or with the proceeds and a fresh quote, and sells nothing", async () => {
    const tooMany = await sale(saleBody({ sharesMicro: 25 * CREDIT + 1 }));
    expect([tooMany.status, tooMany.body?.["code"], tooMany.body?.["heldMicro"]]).toEqual([409, "insufficient_shares", 25 * CREDIT]);
    expectPublicContract(SALES, "POST", tooMany);

    const below = await sale(saleBody({ minProceedsMicro: 5 * CREDIT }));
    expect(below.status).toBe(409);
    expect(below.body).toMatchObject({ code: "proceeds_below_minimum", proceedsMicro: 4 * CREDIT, minProceedsMicro: 5 * CREDIT, quote: { proceedsMicro: 4 * CREDIT, tradeSequence: 1 } });
    expectPublicContract(SALES, "POST", below);

    const tooLarge = await quoteSale(`marketId=${MARKET_1}&side=YES&sharesMicro=${1000 * CREDIT}`);
    expect([tooLarge.status, tooLarge.body?.["maxSharesMicro"]]).toEqual([409, 300 * CREDIT]);
    expectPublicContract(SALE_QUOTE, "GET", tooLarge);
    expect(h.core.store.snapshot().tenantData[TENANT_A]?.ledger.filter((event) => event.type === "SharesSold")).toEqual([]);
  });

  it("answers 400 and names the field of a query, body or key that is not valid", async () => {
    for (const [field, query] of [
      ["sharesMicro", `marketId=${MARKET_1}&side=YES`],
      ["sharesMicro", `marketId=${MARKET_1}&side=YES&sharesMicro=1.5`],
      ["sharesMicro", `marketId=${MARKET_1}&side=YES&sharesMicro=9007199254740993`],
      ["side", `marketId=${MARKET_1}&side=yes&sharesMicro=1`],
      ["amount", `marketId=${MARKET_1}&side=YES&sharesMicro=1&amount=1`],
    ] as const) {
      const answer = await quoteSale(query);
      expect(answer.status, query).toBe(400);
      expect(fieldsOf(answer), query).toContain(field);
    }
    for (const [field, body] of [
      ["sharesMicro", saleBody({ sharesMicro: 0 })],
      ["sharesMicro", saleBody({ sharesMicro: "10" })],
      ["sharesMicro", saleBody({ sharesMicro: Number.MAX_SAFE_INTEGER + 1 })],
      ["minProceedsMicro", saleBody({ minProceedsMicro: 0 })],
      ["side", saleBody({ side: "MAYBE" })],
      ["userId", saleBody({ userId: "somebody-else" })],
    ] as const) {
      const answer = await sale(body);
      expect(answer.status, JSON.stringify(body)).toBe(400);
      expect(fieldsOf(answer), JSON.stringify(body)).toContain(field);
      expectPublicContract(SALES, "POST", answer);
    }
    const keyless = await sale(saleBody(), null);
    expect(keyless.status).toBe(400);
    expectPublicContract(SALES, "POST", keyless);
  });

  it("is for traders only, and refused in a suspended organization, which still gets a quote", async () => {
    const admin = await sale(saleBody(), newKey(h.core), asTenantAdmin());
    expect(admin.status).toBe(403);
    expectPublicContract(SALES, "POST", admin);
    expect((await quoteSale(`marketId=${MARKET_1}&side=YES&sharesMicro=${CREDIT}`, asTenantAdmin())).status).toBe(200);

    await h.core.useCases.changeTenantStatus.execute({ eventId: "status-1", eventType: TENANT_SUSPENDED_TYPE, tenantId: TENANT_A, correlationId: null, status: "suspended", statusVersion: 1 });
    const refused = await sale(saleBody());
    expect([refused.status, refused.body?.["code"]]).toEqual([403, "tenant_suspended"]);
    expectPublicContract(SALES, "POST", refused);
    expect((await quoteSale(`marketId=${MARKET_1}&side=YES&sharesMicro=${CREDIT}`)).status).toBe(200);
  });
});

describe("GET /v1/trading/portfolio", () => {
  let h: Harness;
  const portfolio = (user: TokenOptions = asTrader(), query = "") => call(h, "GET", `${PORTFOLIO}${query}`, { user });
  beforeAll(async () => {
    h = await createHarness();
    await grant(h.core, TRADER, 500);
    await openMarket(h.core);
  });
  afterAll(() => h.close());

  it("is all zeros for a user without an account, with no funded markets for a trader", async () => {
    const answer = await portfolio(asTrader("newcomer"));
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ balanceMicro: 0, withdrawableCredits: 0, positions: [], recentTrades: [], payouts: [], fundedMarkets: null });
    expectPublicContract(PORTFOLIO, "GET", answer);
  });

  it("shows the balance, the positions with their market, the trades newest first and the limit", async () => {
    for (const amount of [10, 11, 12]) {
      h.core.clock.tick();
      const placed = await call(h, "POST", ORDERS, { user: asTrader(), headers: withKey(newKey(h.core)), body: orderBody(MARKET_1, { amount }) });
      expect(placed.status).toBe(201);
    }

    const answer = await portfolio();

    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ balanceMicro: 467 * CREDIT, withdrawableCredits: 467, fundedMarkets: null });
    expect(answer.body?.["positions"]).toEqual([
      { marketId: MARKET_1, yesMicro: expect.any(Number), noMicro: 0, question: "Will the bridge open before 2027?", status: "open", closeTime: expect.any(String) },
    ]);
    const trades = answer.body?.["recentTrades"] as Array<{ tradeSequence: number; costMicro: number }>;
    expect(trades.map(({ tradeSequence, costMicro }) => [tradeSequence, costMicro])).toEqual([[3, 12 * CREDIT], [2, 11 * CREDIT], [1, 10 * CREDIT]]);
    expectPublicContract(PORTFOLIO, "GET", answer);

    const limited = await portfolio(asTrader(), "?limit=1");
    expect(limited.body?.["recentTrades"].map((trade: { tradeSequence: number }) => trade.tradeSequence)).toEqual([3]);
  });

  it("lists the markets a tenant admin funded, and nothing of another tenant", async () => {
    const admin = await portfolio(asTenantAdmin());
    expect(admin.status).toBe(200);
    expect(admin.body?.["fundedMarkets"]).toEqual([
      { marketId: MARKET_1, question: "Will the bridge open before 2027?", status: "open", fundingMicro: 1000 * CREDIT, returnedMicro: null, settledAt: null },
    ]);
    expectPublicContract(PORTFOLIO, "GET", admin);

    const foreign = await portfolio(asTrader(TRADER, TENANT_B));
    expect(foreign.body).toMatchObject({ balanceMicro: 0, positions: [], recentTrades: [] });
  });

  it("answers 400 for a limit that is not valid and for any other parameter", async () => {
    for (const query of ["limit=0", "limit=101", "limit=abc", "limit=1.5", "nonsense=1"]) {
      const answer = await portfolio(asTrader(), `?${query}`);
      expect(answer.status, query).toBe(400);
      expectPublicContract(PORTFOLIO, "GET", answer);
    }
  });

  it("answers 503 with Retry-After while the tenant is being set up", async () => {
    const answer = await portfolio(NOT_REGISTERED);
    expect(answer.status).toBe(503);
    expect(answer.headers["retry-after"]).toBe("5");
    expectPublicContract(PORTFOLIO, "GET", answer);
  });
});

describe("a suspended organization", () => {
  let h: Harness;
  const setStatus = (status: "suspended" | "active", statusVersion: number) =>
    h.core.useCases.changeTenantStatus.execute({
      eventId: `status-${String(statusVersion)}`,
      eventType: status === "suspended" ? TENANT_SUSPENDED_TYPE : TENANT_REACTIVATED_TYPE,
      tenantId: TENANT_A,
      correlationId: null,
      status,
      statusVersion,
    });
  beforeAll(async () => {
    h = await createHarness();
    await openMarket(h.core);
    await grant(h.core, TRADER, 500);
  });
  afterAll(() => h.close());

  it("is refused an order with 403 tenant_suspended, and buys nothing, until it is reactivated", async () => {
    await setStatus("suspended", 1);
    const key = newKey(h.core);
    const place = () => call(h, "POST", ORDERS, { user: asTrader(), body: orderBody(MARKET_1), headers: withKey(key) });

    const refused = await place();

    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ type: "urn:chance:problem:tenant-suspended", status: 403, code: "tenant_suspended", instance: ORDERS });
    expect(refused.headers["cache-control"]).toBe("private, no-store");
    expectPublicContract(ORDERS, "POST", refused);
    expect(h.core.store.snapshot().outbox.filter((row) => row.type.endsWith(".TradeExecuted.v1"))).toEqual([]);

    await setStatus("active", 2);
    expect((await place()).status).toBe(201);
  });

  it("still quotes and shows the portfolio, and the market maker still reads and quotes the book", async () => {
    await setStatus("suspended", 3);

    const quote = await call(h, "GET", quoteUrl(MARKET_1), { user: asTrader() });
    const portfolio = await call(h, "GET", PORTFOLIO, { user: asTrader() });
    const book = await callInternal(h, "GET", `/v1/internal/markets/${MARKET_1}/bot-book`, { token: await signService("market-maker") });

    expect([quote.status, portfolio.status, book.status]).toEqual([200, 200, 200]);
    expectPublicContract(QUOTE, "GET", quote);
    expectPublicContract(PORTFOLIO, "GET", portfolio);
    await setStatus("active", 4);
  });
});
