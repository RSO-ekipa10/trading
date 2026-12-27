import type { InjectOptions } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startTracing } from "../../src/adapters/tracing/tracing.js";
import type { Tracing } from "../../src/adapters/tracing/tracing.js";
import { ConcurrentUpdate } from "../../src/usecases/errors.js";
import { tenantOfRequest } from "../../src/web/auth.js";
import { refusedByPause } from "../../src/web/problems.js";
import { MARKET_1, RecordingLogger, TENANT_A, TRADER } from "../support/fakes.js";
import { asTrader, call, callInternal, createHarness, newKey, signService, withKey } from "../support/harness.js";
import type { Harness } from "../support/harness.js";
import { startTraceStore } from "../support/traces.js";
import { grant, openMarket } from "../usecases/core.js";

// The traces of both applications, wired the way src/main.ts wires them.

const TRACE = "0af7651916cd43dd8448eb211c80319c";
const CALLER = "b7ad6b7169203331";
const TRACEPARENT = `00-${TRACE}-${CALLER}-01`;
const ORDERS = "/v1/trading/orders";

let store: Awaited<ReturnType<typeof startTraceStore>>;
let tracing: Tracing;
let h: Harness;

beforeEach(async () => {
  store = await startTraceStore();
  tracing = await startTracing({ service: "trading", version: "test", endpoint: store.url, tenantOf: tenantOfRequest, refusedOnPurpose: refusedByPause, logger: new RecordingLogger() });
  h = await createHarness({ tracing });
  await openMarket(h.core);
  await grant(h.core, TRADER, 100);
});
afterEach(async () => {
  await h.close();
  await tracing.stop();
  await store.close();
});

const placeOrder = (headers: Record<string, string> = {}) =>
  call(h, "POST", ORDERS, { user: asTrader(), headers: { ...withKey(newKey(h.core)), ...headers }, body: { marketId: MARKET_1, side: "YES", amount: 10 } });

/** Name, status, tenant and whether it failed, of every request's span so far. */
const requests = () =>
  store
    .spans()
    .filter(({ kind }) => kind === "server")
    .map(({ name, attributes, failed }) => [name, attributes["http.response.status_code"], attributes["tenant.id"], failed]);

describe("the traces of the two applications", () => {
  it("name the tenant of a user's checked token, and none for a service or without a token", async () => {
    await placeOrder();
    await call(h, "GET", "/v1/trading/portfolio", { headers: { authorization: "Bearer forged" } });
    await callInternal(h, "GET", `/v1/internal/markets/${MARKET_1}/bot-book`, { token: await signService("market-maker") });
    await call(h, "GET", "/health/live");
    await tracing.stop();

    expect(requests()).toEqual([
      ["POST /v1/trading/orders", 201, TENANT_A, false],
      ["GET /v1/trading/portfolio", 401, undefined, false],
      ["GET /v1/internal/markets/:marketId/bot-book", 200, undefined, false],
    ]);
    expect(store.raw()).not.toMatch(new RegExp(`${MARKET_1}|${TRADER}|key-|forged`));
  });

  it("show an order that a pause refuses with its 503, but not as a failure of the service", async () => {
    const { rules } = h.core.rules;
    h.core.rules.rules = { ...rules, ordersEnabled: false };
    await placeOrder();
    h.core.rules.rules = rules;
    h.core.store.forTenant = () => Promise.reject(new ConcurrentUpdate());
    await placeOrder();
    await tracing.stop();

    expect(requests()).toEqual([
      ["POST /v1/trading/orders", 503, TENANT_A, false],
      ["POST /v1/trading/orders", 503, TENANT_A, true],
    ]);
  });

  it("are named once in every log line of their request, the first and the last one included", async () => {
    const lines = async (request: InjectOptions) => {
      const from = h.logLines.length;
      await h.publicApp.inject(request);
      return h.logLines.slice(from);
    };
    const refused = await lines({ method: "GET", url: "/v1/trading/portfolio", headers: { authorization: "Bearer forged" } });
    const unmatched = await lines({ method: "GET", url: "/nowhere" });
    await tracing.stop();

    const spans = store.spans();
    expect(spans).toHaveLength(2);
    [refused, unmatched].forEach((of, index) => {
      const messages = of.map((line) => (JSON.parse(line) as { msg: string }).msg);
      expect([messages[0], messages.at(-1)]).toEqual(["incoming request", "request completed"]);
      for (const line of of) {
        expect(JSON.parse(line)).toMatchObject({ trace_id: spans[index]?.traceId, span_id: spans[index]?.spanId });
        expect(line.match(/"trace_id"/g)).toHaveLength(1);
      }
    });
    expect(refused.length).toBeGreaterThan(2);
  });

  // Node hands on a header that came twice as one, with a comma.
  it("go on with the trace that the caller names, and are new for a caller that names two", async () => {
    await placeOrder({ traceparent: TRACEPARENT });
    await placeOrder({ traceparent: `${TRACEPARENT}, ${TRACEPARENT}` });
    await tracing.stop();

    const [first, second] = store.spans();
    expect(first).toMatchObject({ name: "POST /v1/trading/orders", traceId: TRACE, parentSpanId: CALLER });
    expect(second).toMatchObject({ name: "POST /v1/trading/orders", parentSpanId: null });
    expect(second?.traceId).not.toBe(TRACE);
  });

  // Fastify runs no hook for these.
  it.each([
    ["a URL that does not decode", "/v1/internal/markets/%zz/bot-book", 400],
    ["a path parameter that is too long", `/v1/internal/markets/${"x".repeat(5000)}/bot-book`, 414],
  ])("have a finished span for %s", async (_case, url, status) => {
    const answer = await callInternal(h, "GET", url, { headers: { traceparent: TRACEPARENT } });
    await tracing.stop();

    expect(answer.status).toBe(status);
    expect(store.spans()).toEqual([
      expect.objectContaining({ name: "GET", traceId: TRACE, parentSpanId: CALLER, attributes: { "http.request.method": "GET", "http.response.status_code": status }, failed: false }),
    ]);
  });
});
