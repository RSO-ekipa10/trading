import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CREATOR, CREDIT, MARKET_1, MARKET_2, TENANT_A, TENANT_B, TRADER, balanceOf, grant, marketClosed, openMarket } from "../usecases/core.js";
import { callInternal, createHarness, expectInternalContract, sign, signService, signStranger } from "../support/harness.js";
import type { Harness } from "../support/harness.js";

const DEBITS = "/v1/internal/debits";
const FUNDING = "/v1/internal/market-funding";
const WITHDRAWAL = "018f3c1e-7a00-7000-8000-0000000000d1";
const debitBody = (patch: Record<string, unknown> = {}) => ({ withdrawalId: WITHDRAWAL, tenantId: TENANT_A, userId: TRADER, amount: 40, ...patch });

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.close();
});
beforeEach(() => {
  h.failKeys(false);
});

describe("the internal port: who may call", () => {
  it("answers 401 with a challenge when there is no usable bearer token", async () => {
    const token = await signService("payments");
    const attempts: Array<[string, Record<string, string>]> = [
      ["no header", {}],
      ["another scheme", { authorization: `Basic ${token}` }],
      ["two tokens", { authorization: `Bearer ${token} ${token}` }],
      ["not a token", { authorization: "Bearer abc.def.ghi" }],
    ];
    for (const [label, headers] of attempts) {
      const answer = await callInternal(h, "POST", DEBITS, { body: debitBody(), headers });
      expect(answer.status, label).toBe(401);
      expect(answer.headers["www-authenticate"], label).toMatch(/^Bearer/);
      expect(answer.body).toMatchObject({ code: "unauthorized" });
      expectInternalContract(DEBITS, "POST", answer);
    }
  });

  it("refuses tokens that are expired, have no expiry or no subject, are signed by another key, or are meant for another audience or issuer", async () => {
    const bad = [
      await signService("payments", { expiresIn: -10 }),
      await signService("payments", { noExpiry: true }),
      await signService("payments", { sub: "" }),
      await signStranger({ azp: "payments" }),
      await signService("payments", { audience: "somebody-else" }),
      await signService("payments", { issuer: "http://localhost:8081/realms/other" }),
    ];
    for (const token of bad) expect((await callInternal(h, "POST", DEBITS, { token, body: debitBody() })).status).toBe(401);
  });

  it("answers 403 to another client and to a token that names none, before it looks at the body", async () => {
    for (const token of [await signService("markets"), await signService("market-maker"), await sign({ azp: "stranger" }), await sign()]) {
      const answer = await callInternal(h, "POST", DEBITS, { token, body: { nonsense: true } });
      expect(answer.status).toBe(403);
      expect(answer.body).toMatchObject({ code: "forbidden" });
      expectInternalContract(DEBITS, "POST", answer);
    }
  });

  it("answers 503 with Retry-After when the signing keys cannot be fetched, and recovers", async () => {
    const token = await signService("payments");
    h.failKeys(true);
    const down = await callInternal(h, "POST", DEBITS, { token, body: debitBody() });
    expect(down.status).toBe(503);
    expect(down.headers["retry-after"]).toBe("5");
    expect(down.body).toMatchObject({ code: "identity_provider_unavailable" });
    expectInternalContract(DEBITS, "POST", down);

    h.failKeys(false);
    const unaffordable = debitBody({ withdrawalId: "018f3c1e-7a00-7000-8000-0000000000d3", userId: "nobody" });
    expect((await callInternal(h, "POST", DEBITS, { token, body: unaffordable })).status).toBe(409);
  });

  it("carries a correlation id through, as sent or as made", async () => {
    const token = await signService("payments");
    const sent = await callInternal(h, "POST", DEBITS, { token, body: debitBody({ amount: 0 }), headers: { "x-correlation-id": "saga-42" } });
    expect(sent.headers["x-correlation-id"]).toBe("saga-42");
    const made = await callInternal(h, "POST", DEBITS, { token, body: debitBody({ amount: 0 }), headers: { "x-correlation-id": "has spaces!" } });
    expect(made.headers["x-correlation-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("POST /v1/internal/debits", () => {
  it("debits and answers 200, and answers a repeat the same way without debiting again", async () => {
    await grant(h.core, TRADER, 100);
    const token = await signService("payments");

    const first = await callInternal(h, "POST", DEBITS, { token, body: debitBody(), headers: { "idempotency-key": WITHDRAWAL } });
    const again = await callInternal(h, "POST", DEBITS, { token, body: debitBody() });

    for (const answer of [first, again]) {
      expect(answer.status).toBe(200);
      expect(answer.body).toEqual({ withdrawalId: WITHDRAWAL, status: "debited" });
      expectInternalContract(DEBITS, "POST", answer);
    }
    expect(balanceOf(h.core, TRADER)).toBe(60 * CREDIT);
  });

  it("answers 409 insufficient_credits for too few credits, every time", async () => {
    const token = await signService("payments");
    const body = debitBody({ withdrawalId: "018f3c1e-7a00-7000-8000-0000000000d2", amount: 5000 });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const answer = await callInternal(h, "POST", DEBITS, { token, body });
      expect(answer.status).toBe(409);
      expect(answer.body).toMatchObject({ code: "insufficient_credits", type: "urn:chance:problem:insufficient-credits" });
      expectInternalContract(DEBITS, "POST", answer);
    }
  });

  it("answers 422 when the withdrawal id comes back with other values or for another tenant", async () => {
    const token = await signService("payments");
    for (const patch of [{ amount: 41 }, { tenantId: TENANT_B }]) {
      const answer = await callInternal(h, "POST", DEBITS, { token, body: debitBody(patch) });
      expect(answer.status).toBe(422);
      expect(answer.body).toMatchObject({ code: "idempotency_key_reused" });
      expectInternalContract(DEBITS, "POST", answer);
    }
  });

  it("answers 400 with the wrong fields named, and for an Idempotency-Key that is not the withdrawal id", async () => {
    const token = await signService("payments");
    const invalid = await callInternal(h, "POST", DEBITS, { token, body: { withdrawalId: "x", tenantId: TENANT_A, amount: 0, extra: 1 } });
    expect(invalid.status).toBe(400);
    expect(invalid.body).toMatchObject({ code: "validation_failed" });
    expect((invalid.body?.["errors"] as Array<{ field: string }>).map((issue) => issue.field).sort()).toEqual(["amount", "extra", "userId", "withdrawalId"]);
    expectInternalContract(DEBITS, "POST", invalid);

    const header = await callInternal(h, "POST", DEBITS, { token, body: debitBody(), headers: { "idempotency-key": "018f3c1e-7a00-7000-8000-0000000000d9" } });
    expect(header.status).toBe(400);
    expect(header.body?.["errors"]).toEqual([expect.objectContaining({ field: "Idempotency-Key" })]);
  });
});

describe("POST /v1/internal/market-funding", () => {
  const fundingBody = (marketId: string, patch: Record<string, unknown> = {}) => ({ marketId, tenantId: TENANT_A, creatorId: CREATOR, amount: 300, ...patch });
  const fund = async (marketId: string, patch: Record<string, unknown> = {}, headers: Record<string, string> = { "idempotency-key": marketId }) =>
    callInternal(h, "POST", FUNDING, { token: await signService("markets"), body: fundingBody(marketId, patch), headers });
  const outboxTypes = () => h.core.store.snapshot().outbox.map((row) => row.type);

  it("answers 201 for the funding and 200 with the same body for every repeat, and takes the credits once", async () => {
    await grant(h.core, CREATOR, 1000);
    const first = await fund(MARKET_1);
    const again = await fund(MARKET_1);

    expect(first.status).toBe(201);
    expect(again.status).toBe(200);
    for (const answer of [first, again]) {
      expect(answer.body).toEqual({ marketId: MARKET_1, amount: 300, fundedAt: first.body?.["fundedAt"] });
      expectInternalContract(FUNDING, "POST", answer);
    }
    expect(new Date(first.body?.["fundedAt"]).toISOString()).toBe(first.body?.["fundedAt"]);
    expect(balanceOf(h.core, CREATOR)).toBe(700 * CREDIT);
    expect(outboxTypes().filter((type) => type.includes("MarketFunded"))).toHaveLength(1);
  });

  it("answers 409 when the credits are too few, stores nothing under the key, and funds once the credits are there", async () => {
    const refused = await fund(MARKET_2, { amount: 900 });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: "insufficient_credits" });
    expectInternalContract(FUNDING, "POST", refused);
    expect(h.core.store.snapshot().tenantData[TENANT_A]?.marketStates.map((market) => market.marketId)).not.toContain(MARKET_2);

    await grant(h.core, CREATOR, 900);
    expect((await fund(MARKET_2, { amount: 900 })).status).toBe(201);
  });

  it("answers 409 market_closed for a market that was closed before it was funded", async () => {
    const closedId = "018f3c1e-7a00-7000-8000-000000000103";
    await h.core.useCases.recordMarketEvent.execute(marketClosed(h.core, { marketId: closedId }));
    const answer = await fund(closedId);
    expect(answer.status).toBe(409);
    expect(answer.body).toMatchObject({ code: "market_closed" });
    expectInternalContract(FUNDING, "POST", answer);
  });

  it("answers 422 when the market comes back with another body", async () => {
    const answer = await fund(MARKET_1, { amount: 301 });
    expect(answer.status).toBe(422);
    expect(answer.body).toMatchObject({ code: "idempotency_key_reused" });
    expectInternalContract(FUNDING, "POST", answer);
  });

  it("answers 400 for wrong fields and for an Idempotency-Key that is missing or not the market id", async () => {
    const token = await signService("markets");
    const invalid = await callInternal(h, "POST", FUNDING, { token, body: { marketId: "x", tenantId: TENANT_A, amount: 0 } });
    expect(invalid.status).toBe(400);
    expect((invalid.body?.["errors"] as Array<{ field: string }>).map((issue) => issue.field).sort()).toEqual(["amount", "creatorId", "marketId"]);
    expectInternalContract(FUNDING, "POST", invalid);

    for (const headers of [{} as Record<string, string>, { "idempotency-key": MARKET_2 }]) {
      const answer = await fund(MARKET_1, {}, headers);
      expect(answer.status).toBe(400);
      expect(answer.body?.["errors"]).toEqual([expect.objectContaining({ field: "Idempotency-Key" })]);
    }
  });

  it("admits the markets service only, and only with a valid token", async () => {
    for (const token of [await signService("payments"), await signService("market-maker"), await sign()]) {
      const answer = await callInternal(h, "POST", FUNDING, { token, body: fundingBody(MARKET_1), headers: { "idempotency-key": MARKET_1 } });
      expect(answer.status).toBe(403);
      expectInternalContract(FUNDING, "POST", answer);
    }
    const anonymous = await callInternal(h, "POST", FUNDING, { body: fundingBody(MARKET_1) });
    expect(anonymous.status).toBe(401);
    expectInternalContract(FUNDING, "POST", anonymous);

    h.failKeys(true);
    const down = await fund(MARKET_1);
    expect(down.status).toBe(503);
    expectInternalContract(FUNDING, "POST", down);
  });
});

describe("the market maker's endpoints", () => {
  const QUOTED = "018f3c1e-7a00-7000-8000-000000000201";
  // Each row: method, URL as called, the path as the contract writes it, and a body where the endpoint takes one.
  const endpoints = [
    ["GET", "/v1/internal/markets?status=open", "/v1/internal/markets", undefined],
    ["GET", `/v1/internal/markets/${QUOTED}/bot-book`, "/v1/internal/markets/{marketId}/bot-book", undefined],
    ["PUT", `/v1/internal/markets/${QUOTED}/bot-orders`, "/v1/internal/markets/{marketId}/bot-orders", { basedOnSequence: 0, offers: [] }],
  ] as const;

  beforeAll(async () => {
    await openMarket(h.core, { marketId: QUOTED, creatorId: "quoting-admin" });
  });

  it("admit the market-maker client, which the other endpoints refuse", async () => {
    const token = await signService("market-maker");
    for (const [method, url, path, body] of endpoints) {
      const answer = await callInternal(h, method, url, { token, ...(body ? { body } : {}) });
      expect(answer.status, url).toBe(200);
      expectInternalContract(path, method, answer);
    }
    const refused = await callInternal(h, "POST", DEBITS, { token, body: debitBody() });
    expect(refused.status).toBe(403);
  });

  it("answer 403 to the other services and to a user token, and 401 without a token", async () => {
    const strangers = [await signService("markets"), await signService("payments"), await sign()];
    for (const [method, url, path, body] of endpoints) {
      for (const token of strangers) {
        const answer = await callInternal(h, method, url, { token, ...(body ? { body } : {}) });
        expect(answer.status, url).toBe(403);
        expectInternalContract(path, method, answer);
      }
      const anonymous = await callInternal(h, method, url, body ? { body } : {});
      expect(anonymous.status, url).toBe(401);
      expectInternalContract(path, method, anonymous);
    }
  });

  it("answer 403 before the query, the path or the body are looked at", async () => {
    const token = await signService("markets");
    expect((await callInternal(h, "GET", "/v1/internal/markets?status=closed&nonsense=1", { token })).status).toBe(403);
    expect((await callInternal(h, "GET", "/v1/internal/markets/not-a-uuid/bot-book", { token })).status).toBe(403);
    expect((await callInternal(h, "PUT", `/v1/internal/markets/${QUOTED}/bot-orders`, { token, body: { offers: "x" } })).status).toBe(403);
  });

  it("answer 503 with Retry-After while the signing keys cannot be fetched", async () => {
    const token = await signService("market-maker");
    h.failKeys(true);
    for (const [method, url, path, body] of endpoints) {
      const answer = await callInternal(h, method, url, { token, ...(body ? { body } : {}) });
      expect([answer.status, answer.headers["retry-after"]], url).toEqual([503, "5"]);
      expectInternalContract(path, method, answer);
    }
  });
});
