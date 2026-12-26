import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Conflict } from "../../src/usecases/errors.js";
import { grant, openMarket } from "../usecases/core.js";
import { MARKET_1, TENANT_A, TRADER } from "../support/fakes.js";
import { asPlatformAdmin, asTrader, call, callInternal, createHarness, expectPublicContract, newKey, signService, withKey } from "../support/harness.js";
import type { Harness } from "../support/harness.js";

const NO_STORE = "private, no-store";
const UNKNOWN_MARKET = "018f3c1e-7a00-7000-8000-0000000000f1";
const UNREGISTERED_TENANT = "018f3c1e-7a00-7000-8000-0000000000cc";
const PORTFOLIO = "/v1/trading/portfolio";
const orderBody = (patch: Record<string, unknown> = {}) => ({ marketId: MARKET_1, side: "YES", amount: 10, ...patch });

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
  await openMarket(h.core);
  await grant(h.core, TRADER, 500);
});
afterAll(async () => {
  await h.close();
});

describe("Cache-Control", () => {
  it("is private, no-store on every kind of API answer: 200, 201, 400, 401, 403, 404, 409, 422 and 503", async () => {
    const key = newKey(h.core);
    const user = asTrader();
    const answers = [
      await call(h, "GET", PORTFOLIO, { user }),
      await call(h, "POST", "/v1/trading/orders", { user, headers: withKey(key), body: orderBody() }),
      await call(h, "GET", `${PORTFOLIO}?limit=0`, { user }),
      await call(h, "GET", PORTFOLIO),
      await call(h, "GET", PORTFOLIO, { user: asPlatformAdmin() }),
      await call(h, "GET", `/v1/trading/quote?marketId=${UNKNOWN_MARKET}&side=YES&amount=10`, { user }),
      await call(h, "GET", `/v1/trading/quote?marketId=${MARKET_1}&side=YES&amount=131`, { user }),
      await call(h, "POST", "/v1/trading/orders", { user, headers: withKey(key), body: orderBody({ amount: 11 }) }),
      await call(h, "GET", PORTFOLIO, { user: asTrader("someone", UNREGISTERED_TENANT) }),
      await call(h, "GET", "/v1/nothing-here"),
    ];
    expect(answers.map((answer) => answer.status)).toEqual([200, 201, 400, 401, 403, 404, 409, 422, 503, 404]);
    for (const answer of answers) expect(answer.headers["cache-control"], `status ${answer.status}`).toBe(NO_STORE);
  });

  it("covers the answer Fastify gives before a route matches, a path parameter that is far too long", async () => {
    const answer = await callInternal(h, "GET", `/v1/internal/markets/${"a".repeat(600)}/bot-book`, { token: await signService("market-maker") });
    expect(answer.status).toBe(414);
    expect(answer.headers["content-type"]).toContain("application/problem+json");
    expect(answer.headers["cache-control"]).toBe(NO_STORE);
    // Fastify's own message would repeat the whole URL.
    expect(answer.body).toMatchObject({ code: "uri_too_long", detail: "A path parameter is too long" });
  });

  it("is left off the health probes, which carry no tenant data", async () => {
    for (const probe of ["startup", "ready", "live"]) {
      const answer = await call(h, "GET", `/health/${probe}`);
      expect(answer.headers["cache-control"], probe).toBeUndefined();
    }
  });

  it("is private, no-store on an unknown /v1/ path, and on the answer Fastify gives to a malformed URL", async () => {
    const unknown = await call(h, "GET", "/v1/unknown");
    expect(unknown.headers["cache-control"]).toBe("private, no-store");
    const malformed = await call(h, "GET", "/v1/%");
    expect(malformed.status).toBe(400);
    expect(malformed.headers["cache-control"]).toBe("private, no-store");
  });
});

describe("problem details (RFC 9457)", () => {
  it("answers an unknown path with a 404 problem, whatever the method", async () => {
    const unknown = await call(h, "GET", "/v1/unknown?x=1");
    expect(unknown.status).toBe(404);
    expect(unknown.headers["content-type"]).toContain("application/problem+json");
    expect(unknown.body).toMatchObject({
      type: "urn:chance:problem:not-found",
      title: "Not Found",
      status: 404,
      code: "not_found",
      instance: "/v1/unknown",
    });
    expect((await call(h, "PUT", "/health/live")).status).toBe(404);
  });

  it("answers a malformed URL with a 400 problem and a fixed detail", async () => {
    const answer = await call(h, "GET", "/v1/%");
    expect(answer.headers["content-type"]).toContain("application/problem+json");
    expect(answer.body).toMatchObject({ status: 400, code: "bad_request", detail: "The request URL is invalid" });
  });
});

describe("answers of a use case", () => {
  it("copies the extension members of a conflict, turns their dates into text and keeps the fixed members", async () => {
    const own = await createHarness();
    const when = new Date("2026-11-02T08:30:00.000Z");
    own.core.useCases.getPortfolio.execute = () => Promise.reject(new Conflict("custom_conflict", "A conflict", { when, nested: { at: [when] }, maxAmount: 7, status: 999, code: "replaced" }));

    const answer = await call(own, "GET", PORTFOLIO, { user: asTrader() });

    expect(answer.status).toBe(409);
    expect(answer.body).toMatchObject({ status: 409, code: "custom_conflict", type: "urn:chance:problem:custom-conflict", when: when.toISOString(), nested: { at: [when.toISOString()] }, maxAmount: 7 });
    await own.close();
  });

  it("writes the fresh quote of a refused price limit as a nested object with its own date", async () => {
    const answer = await call(h, "POST", "/v1/trading/orders", { user: asTrader(), headers: withKey(newKey(h.core)), body: orderBody({ maxAveragePriceMicro: 300_000 }) });

    expect(answer.status).toBe(409);
    expect(answer.body?.["quote"].quotedAt).toBe(h.core.clock.now().toISOString());
    expect(answer.body).toMatchObject({ status: 409, code: "price_limit_exceeded", type: "urn:chance:problem:price-limit-exceeded" });
  });

  it("keeps the query out of the instance and gives the stable type of the code", async () => {
    const answer = await call(h, "GET", `${PORTFOLIO}?limit=0`, { user: asTrader() });
    expect(answer.body).toMatchObject({ instance: PORTFOLIO, type: "urn:chance:problem:validation-failed", title: "Bad Request" });
    expectPublicContract(PORTFOLIO, "GET", answer);
  });

  it("does not leak the message of a failing use case on either port, and logs it", async () => {
    const failing = await createHarness();
    const fail = () => Promise.reject(new Error("database password is hunter2"));
    failing.core.useCases.getPortfolio.execute = fail;
    failing.core.useCases.listOpenMarkets.execute = fail;

    const publicAnswer = await call(failing, "GET", PORTFOLIO, { user: asTrader() });
    const internalAnswer = await callInternal(failing, "GET", "/v1/internal/markets?status=open", { token: await signService("market-maker") });

    expect([publicAnswer.status, internalAnswer.status]).toEqual([500, 500]);
    expect(publicAnswer.body).toMatchObject({ status: 500, code: "internal_error", detail: "The service failed to handle the request" });
    expect(JSON.stringify([publicAnswer.body, internalAnswer.body])).not.toContain("hunter2");
    expect(failing.logLines.join("")).toContain("Unhandled error");
    await failing.close();
  });
});

describe("correlation", () => {
  it("returns the correlation id the caller sent, on both ports", async () => {
    const onPublic = await call(h, "GET", PORTFOLIO, { user: asTrader(), headers: { "x-correlation-id": "trace-abc.123" } });
    expect(onPublic.headers["x-correlation-id"]).toBe("trace-abc.123");
    const onInternal = await callInternal(h, "GET", "/v1/internal/markets?status=open", { token: await signService("market-maker"), headers: { "x-correlation-id": "trace-int.1" } });
    expect(onInternal.headers["x-correlation-id"]).toBe("trace-int.1");
  });

  it("makes a UUID when there is none or the value is not acceptable, and keeps a good one on an error too", async () => {
    const user = asTrader();
    const none = await call(h, "GET", PORTFOLIO, { user });
    expect(none.headers["x-correlation-id"]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const odd = await call(h, "GET", PORTFOLIO, { user, headers: { "x-correlation-id": "bad value with spaces" } });
    expect(odd.headers["x-correlation-id"]).toMatch(/^[0-9a-f-]{36}$/);
    const refused = await call(h, "GET", PORTFOLIO, { headers: { "x-correlation-id": "on-a-401" } });
    expect(refused.status).toBe(401);
    expect(refused.headers["x-correlation-id"]).toBe("on-a-401");
  });

  it("binds the correlation id, the user and the tenant to the log lines of the request", async () => {
    await call(h, "GET", PORTFOLIO, { user: asTrader("log-user"), headers: { "x-correlation-id": "log-corr-1" } });

    const lines = h.logLines.join("").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.some((line) => line["correlationId"] === "log-corr-1" && line["userId"] === "log-user" && line["tenantId"] === TENANT_A)).toBe(true);
  });

  it("ties the ledger event of a debit to the caller's correlation id and to the request", async () => {
    await callInternal(h, "POST", "/v1/internal/debits", {
      token: await signService("payments"),
      headers: { "x-correlation-id": "trace-debit-1" },
      body: { withdrawalId: "018f3c1e-7a00-7000-8000-0000000000d9", tenantId: TENANT_A, userId: TRADER, amount: 5 },
    });

    const debited = (h.core.store.snapshot().tenantData[TENANT_A]?.ledger ?? []).find((event) => event.type === "WithdrawalDebited");
    expect(debited?.meta).toMatchObject({ correlationId: "trace-debit-1" });
    expect(debited?.meta.causationId).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("health", () => {
  it("answers the three probes without a token", async () => {
    for (const probe of ["startup", "ready", "live"]) {
      const answer = await call(h, "GET", `/health/${probe}`);
      expect(answer.status, probe).toBe(200);
      expect(answer.body).toEqual({ status: "up" });
      expectPublicContract(`/health/${probe}`, "GET", answer);
    }
  });

  it("is not ready when the storage does not answer, and still alive", async () => {
    const own = await createHarness();
    own.core.store.ping = () => Promise.reject(new Error("the storage is down"));
    const ready = await call(own, "GET", "/health/ready");
    expect(ready.status).toBe(503);
    expect(ready.body).toMatchObject({ code: "not_ready" });
    expectPublicContract("/health/ready", "GET", ready);
    expect(own.logLines.join("")).toContain("the storage is down");
    expect((await call(own, "GET", "/health/live")).status).toBe(200);
    await own.close();
  });

  it("is not ready, not a 500, when the storage check throws before it returns a promise", async () => {
    const own = await createHarness();
    own.core.store.ping = () => {
      throw new Error("the storage client is closed");
    };
    const ready = await call(own, "GET", "/health/ready");
    expect(ready.status).toBe(503);
    expect(ready.body).toMatchObject({ status: 503, code: "not_ready", detail: "The storage does not answer" });
    expectPublicContract("/health/ready", "GET", ready);
    await own.close();
  });

  it("is not ready while the broker refuses a consumer, by its stream, and still alive: a restart would not help", async () => {
    const own = await createHarness();
    own.setConsumers([{ stream: "MARKETS", outcome: "read" }, { stream: "PAYMENTS", outcome: "refused" }]);
    const ready = await call(own, "GET", "/health/ready");
    expect(ready.status).toBe(503);
    expect(ready.body).toMatchObject({ code: "not_ready", detail: "The broker refuses the consumers of PAYMENTS" });
    expectPublicContract("/health/ready", "GET", ready);
    expect((await call(own, "GET", "/health/live")).status).toBe(200);
    await own.close();
  });

  it("is not ready until the first attempt of every consumer has ended, and ready then, also when the broker was away", async () => {
    const own = await createHarness();
    own.setConsumers([{ stream: "MARKETS", outcome: "read" }, { stream: "PAYMENTS", outcome: "pending" }]);
    const ready = await call(own, "GET", "/health/ready");
    expect(ready.status).toBe(503);
    expect(ready.body).toMatchObject({ code: "not_ready", detail: "The broker has not been asked yet for the consumers of PAYMENTS" });
    expectPublicContract("/health/ready", "GET", ready);
    own.setConsumers([{ stream: "MARKETS", outcome: "read" }, { stream: "PAYMENTS", outcome: "failed" }]);
    expect((await call(own, "GET", "/health/ready")).status).toBe(200);
    await own.close();
  });

  it("turns not ready as soon as the process drains, while the other probes keep answering", async () => {
    const own = await createHarness();
    own.setDraining(true);
    const ready = await call(own, "GET", "/health/ready");
    expect(ready.status).toBe(503);
    expect(ready.body).toMatchObject({ code: "shutting_down" });
    expectPublicContract("/health/ready", "GET", ready);
    expect((await call(own, "GET", "/health/live")).status).toBe(200);
    expect((await call(own, "GET", "/health/startup")).status).toBe(200);
    expect((await call(own, "GET", PORTFOLIO, { user: asTrader() })).status).toBe(200);
    await own.close();
  });

  it("answers 503 on the startup and readiness probes while the migrations run, and stays alive", async () => {
    let asked = 0;
    const own = await createHarness();
    own.core.store.ping = () => {
      asked += 1;
      return Promise.resolve();
    };
    own.setStarted(false);
    for (const probe of ["startup", "ready"]) {
      const answer = await call(own, "GET", `/health/${probe}`);
      expect(answer.status, probe).toBe(503);
      expect(answer.body, probe).toMatchObject({ status: 503, code: "starting" });
      expectPublicContract(`/health/${probe}`, "GET", answer);
    }
    expect((await call(own, "GET", "/health/live")).status).toBe(200);
    expect(asked).toBe(0);
    own.setStarted(true);
    expect((await call(own, "GET", "/health/startup")).status).toBe(200);
    expect((await call(own, "GET", "/health/ready")).status).toBe(200);
    expect(asked).toBe(1);
    await own.close();
  });

  it("does not ask the storage while draining", async () => {
    let asked = 0;
    const own = await createHarness();
    own.core.store.ping = () => {
      asked += 1;
      return Promise.resolve();
    };
    own.setDraining(true);
    await call(own, "GET", "/health/ready");
    expect(asked).toBe(0);
    await own.close();
  });
});
