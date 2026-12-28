import { STATUS_CODES } from "node:http";
import { errors } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { natsSubject } from "../../src/domain/events.js";
import type { EventName } from "../../src/domain/events.js";
import { TENANT_CREATED_TYPE, TENANT_REACTIVATED_TYPE, TENANT_SUSPENDED_TYPE, readTenantEvent } from "../../src/domain/tenant.js";
import { CREDIT, DEFAULT_OFFERS, grant, marketClosed, marketResolved, openMarket, order, sell, withdrawalFailed } from "../usecases/core.js";
import { asyncapi, internalOpenapi, marketsFundingContract, openapi, paymentsAsyncapi, paymentsDebitContract, tenantsAsyncapi } from "../support/contracts.js";
import { describedBodies, describedBodyErrors, documentedStatuses, eventErrors, eventErrorsIn, requestErrorsIn, responseErrorsIn, schemaErrorsIn } from "../support/contracts.js";
import { CREATOR, MARKET_1, MARKET_2, TENANT_A, TRADER } from "../support/fakes.js";
import { answerOf, asPlatformAdmin, asTenantAdmin, asTrader, call, callInternal, createHarness, expectPublicContract, newKey, sign, signService, withKey } from "../support/harness.js";
import type { Answer, Harness } from "../support/harness.js";
import type { TokenOptions } from "../support/tokens.js";

type Doc = Record<string, any>;
type Operation = { security?: unknown[]; operationId?: string; responses: Record<string, any> };

const HTTP_METHODS = ["get", "post", "put", "patch", "delete"];

/** Every operation of an OpenAPI document as [method in upper case, path, operation]. */
function operationsOf(doc: Doc): Array<[string, string, Operation]> {
  return Object.entries(doc["paths"] as Record<string, Record<string, Operation>>).flatMap(([path, item]) =>
    Object.entries(item)
      .filter(([method]) => HTTP_METHODS.includes(method))
      .map(([method, operation]): [string, string, Operation] => [method.toUpperCase(), path, operation]),
  );
}

const isOpen = (operation: Operation): boolean => Array.isArray(operation.security) && operation.security.length === 0;
const routeNames = (entries: Array<[string, string]>): string[] => entries.map(([method, path]) => `${method} ${path}`).sort();
const documentedRoutes = (doc: Doc): string[] => routeNames(operationsOf(doc).map(([method, path]) => [method, path]));
const documentedAnswers = (doc: Doc): string[] =>
  operationsOf(doc)
    .flatMap(([method, path, operation]) => Object.keys(operation.responses).map((status) => `${method} ${path} ${status}`))
    .sort();
const registeredRoutes = (app: { registeredRoutes: Array<{ method: string; url: string }> }): string[] =>
  routeNames(app.registeredRoutes.filter(({ method }) => method !== "HEAD" && method !== "OPTIONS").map(({ method, url }) => [method, url.replace(/:(\w+)/g, "{$1}")]));
const resolveResponse = (doc: Doc, response: Doc): Doc => (response["$ref"] ? doc["components"].responses[String(response["$ref"]).split("/").pop() ?? ""] : response);

// The two OpenAPI files of the service follow the same rules, so the checks are written once.
describe.each([
  { name: "contracts/openapi.yaml (public)", doc: openapi, unsecured: ["/health/live", "/health/ready", "/health/startup"], operations: 8, secured: 5 },
  { name: "contracts/internal.openapi.yaml (internal)", doc: internalOpenapi, unsecured: [] as string[], operations: 5, secured: 5 },
])("$name", ({ doc, unsecured, operations, secured }) => {
  it("is OpenAPI 3.1 with a bearer scheme, unique operation ids and references that resolve", () => {
    expect(doc["openapi"]).toMatch(/^3\.1\./);
    expect(Object.values(doc["components"].securitySchemes)[0]).toMatchObject({ type: "http", scheme: "bearer", bearerFormat: "JWT" });
    expect(doc["security"]).toHaveLength(1);

    const ids = operationsOf(doc).map(([, , operation]) => operation.operationId);
    expect(ids).toHaveLength(operations);
    expect(ids.every(Boolean) && new Set(ids).size === ids.length).toBe(true);

    for (const [, ref] of JSON.stringify(doc).matchAll(/"\$ref":"#\/([^"]+)"/g)) {
      const target = (ref ?? "").split("/").reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], doc);
      expect(target, `reference #/${ref}`).toBeDefined();
    }
  });

  it("opens only the health probes to callers without a token", () => {
    const open = operationsOf(doc).filter(([, , operation]) => isOpen(operation)).map(([, path]) => path);
    expect(open.sort()).toEqual(unsecured);
  });

  it("answers 503 with a Retry-After header on every secured operation, through the one shared response", () => {
    const shared = doc["components"].responses.ServiceUnavailable;
    expect(shared.headers["Retry-After"]).toMatchObject({ schema: { type: "integer" } });
    expect(Object.keys(shared.content)).toEqual(["application/problem+json"]);

    const needToken = operationsOf(doc).filter(([, , operation]) => !isOpen(operation));
    expect(needToken).toHaveLength(secured);
    for (const [method, path, operation] of needToken) {
      expect(operation.responses["503"], `${method} ${path}`).toEqual({ $ref: "#/components/responses/ServiceUnavailable" });
    }
  });

  it("shows an example of every body, each one valid", () => {
    for (const { where, schema, examples } of describedBodies(doc)) {
      expect(examples, where).not.toHaveLength(0);
      for (const example of examples) expect(describedBodyErrors(doc, schema, example), where).toEqual([]);
    }
  });

  it("shows problems the way the service writes them: type and title follow from code and status", () => {
    for (const { where, status, examples } of describedBodies(doc)) {
      if (status === null || status < 400) continue;
      for (const example of examples as { code: string; detail: string }[]) {
        const type = `urn:chance:problem:${example.code.replaceAll("_", "-")}`;
        expect(example, where).toMatchObject({ type, title: STATUS_CODES[status], status, instance: expect.stringMatching(/^\//) });
        expect(example.detail, where).toMatch(/\S/);
      }
    }
  });

  it("describes every error answer as problem+json", () => {
    for (const [method, path, operation] of operationsOf(doc)) {
      for (const [status, response] of Object.entries(operation.responses)) {
        if (Number(status) < 400) continue;
        expect(Object.keys(resolveResponse(doc, response).content), `${method} ${path} ${status}`).toEqual(["application/problem+json"]);
      }
    }
  });
});

describe("the routes of the applications", () => {
  it("are the paths of the public and the internal contract, and nothing else", async () => {
    const harness = await createHarness();
    const [publicRoutes, internalRoutes] = [registeredRoutes(harness.publicApp), registeredRoutes(harness.internalApp)];
    await harness.close();

    expect(publicRoutes).toEqual(documentedRoutes(openapi));
    expect(internalRoutes).toEqual(documentedRoutes(internalOpenapi));
  });

  it("keep the gateway's prefix on the public port and /v1/internal on the internal one", () => {
    const pathsOf = (doc: Doc) => Object.keys(doc["paths"]);
    expect(pathsOf(openapi).filter((path) => !path.startsWith("/health/")).every((path) => path.startsWith("/v1/trading/"))).toBe(true);
    expect(pathsOf(internalOpenapi).every((path) => path.startsWith("/v1/internal/"))).toBe(true);
  });

  it("have Cache-Control documented on every success answer of the public API", () => {
    for (const [method, path, operation] of operationsOf(openapi)) {
      if (isOpen(operation)) continue;
      for (const [status, response] of Object.entries(operation.responses)) {
        if (!status.startsWith("2")) continue;
        expect(response.headers?.["Cache-Control"], `${method} ${path} ${status}`).toEqual({ $ref: "#/components/headers/CacheControl" });
      }
    }
  });
});

/** A body too large or of another media type: no well-formed call gets these, so the callers' contracts leave them out. */
const BODY_REFUSALS = [413, 415];

// --- every documented answer, provoked on the real applications and checked against its schema ---

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
  await grant(h.core, TRADER, 500);
  await openMarket(h.core);
});
afterAll(() => h.close());

const UNKNOWN_MARKET = "018f3c1e-7a00-7000-8000-0000000000f1";
const FUNDED_MARKET = "018f3c1e-7a00-7000-8000-000000000106";
const POOR_MARKET = "018f3c1e-7a00-7000-8000-000000000107";
const CLOSING_MARKET = "018f3c1e-7a00-7000-8000-000000000108";
const WITHDRAWAL_1 = "018f3c1e-7a00-7000-8000-0000000000d1";
const WITHDRAWAL_2 = "018f3c1e-7a00-7000-8000-0000000000d2";
const REPEATED_KEY = "key-for-the-repeat-200";

/** Runs `work` while the identity provider's keys cannot be fetched. */
async function withoutKeys<T>(harness: Harness, work: () => Promise<T>): Promise<T> {
  harness.failKeys(new errors.JWKSTimeout());
  try {
    return await work();
  } finally {
    harness.failKeys(false);
  }
}

/** Runs `work` with a limit that the trades made before have reached. */
async function withOneTradeADay<T>(harness: Harness, work: () => Promise<T>): Promise<T> {
  const { rules } = harness.core;
  const saved = rules.rules;
  rules.rules = { ...saved, userTradesPerDayMax: 1 };
  try {
    return await work();
  } finally {
    rules.rules = saved;
  }
}

/** Runs `work` with the orders paused. */
async function withOrdersPaused<T>(harness: Harness, work: () => Promise<T>): Promise<T> {
  harness.core.rules.rules = { ...harness.core.rules.rules, ordersEnabled: false };
  try {
    return await work();
  } finally {
    harness.core.rules.rules = { ...harness.core.rules.rules, ordersEnabled: true };
  }
}

const quoteOf = (amount: number, marketId = MARKET_1) => `/v1/trading/quote?marketId=${marketId}&side=YES&amount=${amount}`;
const buy = (patch: Record<string, unknown> = {}) => ({ marketId: MARKET_1, side: "YES", amount: 10, ...patch });
const post = (x: Harness, key: string | null, body: unknown, user: TokenOptions = asTrader()) =>
  call(x, "POST", "/v1/trading/orders", { user, body, ...(key === null ? {} : { headers: withKey(key) }) });
/** A GET of the public port as a trader, or as nobody with `null`. */
const get = (x: Harness, url: string, user: TokenOptions | null = asTrader()) => call(x, "GET", url, user === null ? {} : { user });

const saleQuoteOf = (sharesMicro: number, marketId = MARKET_1) => `/v1/trading/sale-quote?marketId=${marketId}&side=YES&sharesMicro=${sharesMicro}`;
const sale = (patch: Record<string, unknown> = {}) => ({ marketId: MARKET_1, side: "YES", sharesMicro: CREDIT, ...patch });
const sellPost = (x: Harness, key: string | null, body: unknown, user: TokenOptions = asTrader()) =>
  call(x, "POST", "/v1/trading/sales", { user, body, ...(key === null ? {} : { headers: withKey(key) }) });
const REPEATED_SALE_KEY = "key-for-the-repeated-sale";

type Scenario = [route: string, status: number, provoke: (x: Harness) => Promise<Answer>];

/** A request whose body Fastify turns down itself: bytes of a media type, sent as they are. */
async function sendRaw(app: Harness["publicApp"], method: "POST" | "PUT", url: string, token: string, type: string, payload: string): Promise<Answer> {
  return answerOf(await app.inject({ method, url, headers: { authorization: `Bearer ${token}`, "content-type": type }, payload }));
}

/** JSON text of more than `kib` KiB. */
const oversized = (kib: number) => JSON.stringify("x".repeat(kib * 1024));

const publicRaw = async (x: Harness, url: string, type: string, payload: string) => sendRaw(x.publicApp, "POST", url, await sign(asTrader()), type, payload);

const publicScenarios: Scenario[] = [
  ["GET /v1/trading/quote", 200, (x) => get(x, quoteOf(10))],
  ["GET /v1/trading/quote", 400, (x) => get(x, quoteOf(0))],
  ["GET /v1/trading/quote", 401, (x) => get(x, quoteOf(10), null)],
  ["GET /v1/trading/quote", 403, (x) => get(x, quoteOf(10), asPlatformAdmin())],
  ["GET /v1/trading/quote", 404, (x) => get(x, quoteOf(10, UNKNOWN_MARKET))],
  ["GET /v1/trading/quote", 409, (x) => get(x, quoteOf(131))],
  ["GET /v1/trading/quote", 503, (x) => withoutKeys(x, () => get(x, quoteOf(10)))],
  ["POST /v1/trading/orders", 201, (x) => post(x, newKey(x.core), buy())],
  [
    "POST /v1/trading/orders",
    200,
    async (x) => {
      await post(x, REPEATED_KEY, buy({ amount: 7 }));
      return post(x, REPEATED_KEY, buy({ amount: 7 }));
    },
  ],
  ["POST /v1/trading/orders", 400, (x) => post(x, null, buy())],
  ["POST /v1/trading/orders", 401, (x) => call(x, "POST", "/v1/trading/orders", { headers: withKey(newKey(x.core)), body: buy() })],
  ["POST /v1/trading/orders", 403, (x) => post(x, newKey(x.core), buy(), asTenantAdmin())],
  ["POST /v1/trading/orders", 404, (x) => post(x, newKey(x.core), buy({ marketId: UNKNOWN_MARKET }))],
  ["POST /v1/trading/orders", 409, (x) => post(x, newKey(x.core), buy({ amount: 131 }))],
  ["POST /v1/trading/orders", 413, (x) => publicRaw(x, "/v1/trading/orders", "application/json", oversized(16))],
  ["POST /v1/trading/orders", 415, (x) => publicRaw(x, "/v1/trading/orders", "application/xml", "<order/>")],
  ["POST /v1/trading/orders", 422, (x) => post(x, REPEATED_KEY, buy({ amount: 8 }))],
  ["POST /v1/trading/orders", 429, (x) => withOneTradeADay(x, () => post(x, newKey(x.core), buy()))],
  ["POST /v1/trading/orders", 503, (x) => withOrdersPaused(x, () => post(x, newKey(x.core), buy()))],
  ["GET /v1/trading/sale-quote", 200, (x) => get(x, saleQuoteOf(CREDIT))],
  ["GET /v1/trading/sale-quote", 400, (x) => get(x, saleQuoteOf(0))],
  ["GET /v1/trading/sale-quote", 401, (x) => get(x, saleQuoteOf(CREDIT), null)],
  ["GET /v1/trading/sale-quote", 403, (x) => get(x, saleQuoteOf(CREDIT), asPlatformAdmin())],
  ["GET /v1/trading/sale-quote", 404, (x) => get(x, saleQuoteOf(CREDIT, UNKNOWN_MARKET))],
  ["GET /v1/trading/sale-quote", 409, (x) => get(x, saleQuoteOf(100_000 * CREDIT))],
  ["GET /v1/trading/sale-quote", 503, (x) => withoutKeys(x, () => get(x, saleQuoteOf(CREDIT)))],
  // The orders above left the trader the shares that are sold here.
  ["POST /v1/trading/sales", 201, (x) => sellPost(x, newKey(x.core), sale())],
  [
    "POST /v1/trading/sales",
    200,
    async (x) => {
      await sellPost(x, REPEATED_SALE_KEY, sale());
      return sellPost(x, REPEATED_SALE_KEY, sale());
    },
  ],
  ["POST /v1/trading/sales", 400, (x) => sellPost(x, null, sale())],
  ["POST /v1/trading/sales", 401, (x) => call(x, "POST", "/v1/trading/sales", { headers: withKey(newKey(x.core)), body: sale() })],
  ["POST /v1/trading/sales", 403, (x) => sellPost(x, newKey(x.core), sale(), asTenantAdmin())],
  ["POST /v1/trading/sales", 404, (x) => sellPost(x, newKey(x.core), sale({ marketId: UNKNOWN_MARKET }))],
  ["POST /v1/trading/sales", 409, (x) => sellPost(x, newKey(x.core), sale({ side: "NO", sharesMicro: 10_000 * CREDIT }))],
  ["POST /v1/trading/sales", 413, (x) => publicRaw(x, "/v1/trading/sales", "application/json", oversized(16))],
  ["POST /v1/trading/sales", 415, (x) => publicRaw(x, "/v1/trading/sales", "application/xml", "<sale/>")],
  ["POST /v1/trading/sales", 422, (x) => sellPost(x, REPEATED_SALE_KEY, sale({ sharesMicro: 2 * CREDIT }))],
  ["POST /v1/trading/sales", 429, (x) => withOneTradeADay(x, () => sellPost(x, newKey(x.core), sale()))],
  ["POST /v1/trading/sales", 503, (x) => withOrdersPaused(x, () => sellPost(x, newKey(x.core), sale()))],
  ["GET /v1/trading/portfolio", 200, (x) => get(x, "/v1/trading/portfolio")],
  ["GET /v1/trading/portfolio", 400, (x) => get(x, "/v1/trading/portfolio?limit=0")],
  ["GET /v1/trading/portfolio", 401, (x) => get(x, "/v1/trading/portfolio", null)],
  ["GET /v1/trading/portfolio", 403, (x) => get(x, "/v1/trading/portfolio", asPlatformAdmin())],
  ["GET /v1/trading/portfolio", 503, (x) => withoutKeys(x, () => get(x, "/v1/trading/portfolio"))],
  ["GET /health/startup", 200, (x) => get(x, "/health/startup", null)],
  [
    "GET /health/startup",
    503,
    async (x) => {
      x.setStarted(false);
      try {
        return await get(x, "/health/startup", null);
      } finally {
        x.setStarted(true);
      }
    },
  ],
  ["GET /health/ready", 200, (x) => get(x, "/health/ready", null)],
  [
    "GET /health/ready",
    503,
    async (x) => {
      x.setDraining(true);
      try {
        return await get(x, "/health/ready", null);
      } finally {
        x.setDraining(false);
      }
    },
  ],
  ["GET /health/live", 200, (x) => get(x, "/health/live", null)],
];

const FUNDING = "/v1/internal/market-funding";
const DEBITS = "/v1/internal/debits";
const MARKETS = "/v1/internal/markets";
const BOT_ORDERS = "/v1/internal/markets/{marketId}/bot-orders";
const BOT_BOOK = "/v1/internal/markets/{marketId}/bot-book";
const bookUrl = (marketId: string) => BOT_BOOK.replace("{marketId}", marketId);
const ordersUrl = (marketId: string) => BOT_ORDERS.replace("{marketId}", marketId);
const fundingBody = (marketId: string, amount: number, patch: Record<string, unknown> = {}) => ({ marketId, tenantId: TENANT_A, creatorId: CREATOR, amount, ...patch });

type Service = "markets" | "payments" | "market-maker";
/** A call of the internal port as `service`; without one the request carries no token. */
async function internal(x: Harness, method: "GET" | "POST" | "PUT", url: string, service: Service | null, options: { body?: unknown; headers?: Record<string, string> } = {}) {
  return callInternal(x, method, url, { ...options, ...(service === null ? {} : { token: await signService(service) }) });
}
const fund = (x: Harness, marketId: string, amount: number, options: { creatorId?: string; service?: Service | null; key?: string | null } = {}) =>
  internal(x, "POST", FUNDING, options.service === undefined ? "markets" : options.service, {
    body: fundingBody(marketId, amount, options.creatorId ? { creatorId: options.creatorId } : {}),
    ...(options.key === null ? {} : { headers: withKey(options.key ?? marketId) }),
  });
const debit = (x: Harness, withdrawalId: string, amount: number, options: { service?: Service | null; headers?: Record<string, string> } = {}) =>
  internal(x, "POST", DEBITS, options.service === undefined ? "payments" : options.service, { headers: options.headers ?? {}, body: { withdrawalId, tenantId: TENANT_A, userId: TRADER, amount } });
const putBook = (x: Harness, marketId: string, basedOnSequence: number, offers: unknown, service: Service | null = "market-maker") =>
  internal(x, "PUT", ordersUrl(marketId), service, { body: { basedOnSequence, offers } });

const internalRaw = async (x: Harness, method: "POST" | "PUT", url: string, service: Service, type: string, payload: string) =>
  sendRaw(x.internalApp, method, url, await signService(service), type, payload);
/** A market id longer than the router takes. */
const LONG_ID = "a".repeat(513);

const internalScenarios: Scenario[] = [
  [
    "POST /v1/internal/market-funding",
    201,
    async (x) => {
      await grant(x.core, "admin-funding", 100);
      return fund(x, FUNDED_MARKET, 100, { creatorId: "admin-funding" });
    },
  ],
  ["POST /v1/internal/market-funding", 200, (x) => fund(x, FUNDED_MARKET, 100, { creatorId: "admin-funding" })],
  ["POST /v1/internal/market-funding", 400, (x) => fund(x, MARKET_2, 100, { key: null })],
  ["POST /v1/internal/market-funding", 401, (x) => fund(x, MARKET_2, 100, { service: null })],
  ["POST /v1/internal/market-funding", 403, (x) => fund(x, MARKET_2, 100, { service: "payments" })],
  ["POST /v1/internal/market-funding", 409, (x) => fund(x, POOR_MARKET, 100, { creatorId: "poor-creator" })],
  ["POST /v1/internal/market-funding", 413, (x) => internalRaw(x, "POST", FUNDING, "markets", "application/json", oversized(64))],
  ["POST /v1/internal/market-funding", 415, (x) => internalRaw(x, "POST", FUNDING, "markets", "application/xml", "<body/>")],
  ["POST /v1/internal/market-funding", 422, (x) => fund(x, FUNDED_MARKET, 101, { creatorId: "admin-funding" })],
  ["POST /v1/internal/market-funding", 503, (x) => withoutKeys(x, () => fund(x, MARKET_2, 100))],
  ["POST /v1/internal/debits", 200, (x) => debit(x, WITHDRAWAL_1, 10)],
  ["POST /v1/internal/debits", 400, (x) => debit(x, WITHDRAWAL_2, 10, { headers: withKey(WITHDRAWAL_1) })],
  ["POST /v1/internal/debits", 401, (x) => debit(x, WITHDRAWAL_2, 10, { service: null })],
  ["POST /v1/internal/debits", 403, (x) => debit(x, WITHDRAWAL_2, 10, { service: "markets" })],
  ["POST /v1/internal/debits", 409, (x) => debit(x, WITHDRAWAL_2, 100_000)],
  ["POST /v1/internal/debits", 413, (x) => internalRaw(x, "POST", DEBITS, "payments", "application/json", oversized(64))],
  ["POST /v1/internal/debits", 415, (x) => internalRaw(x, "POST", DEBITS, "payments", "application/xml", "<body/>")],
  ["POST /v1/internal/debits", 422, (x) => debit(x, WITHDRAWAL_1, 11)],
  ["POST /v1/internal/debits", 503, (x) => withoutKeys(x, () => debit(x, WITHDRAWAL_2, 10))],
  ["GET /v1/internal/markets", 200, (x) => internal(x, "GET", `${MARKETS}?status=open`, "market-maker")],
  ["GET /v1/internal/markets", 400, (x) => internal(x, "GET", MARKETS, "market-maker")],
  ["GET /v1/internal/markets", 401, (x) => internal(x, "GET", `${MARKETS}?status=open`, null)],
  ["GET /v1/internal/markets", 403, (x) => internal(x, "GET", `${MARKETS}?status=open`, "markets")],
  ["GET /v1/internal/markets", 503, (x) => withoutKeys(x, () => internal(x, "GET", `${MARKETS}?status=open`, "market-maker"))],
  ["GET /v1/internal/markets/{marketId}/bot-book", 200, (x) => internal(x, "GET", bookUrl(MARKET_1), "market-maker")],
  ["GET /v1/internal/markets/{marketId}/bot-book", 400, (x) => internal(x, "GET", bookUrl("not-a-uuid"), "market-maker")],
  ["GET /v1/internal/markets/{marketId}/bot-book", 401, (x) => internal(x, "GET", bookUrl(MARKET_1), null)],
  ["GET /v1/internal/markets/{marketId}/bot-book", 403, (x) => internal(x, "GET", bookUrl(MARKET_1), "payments")],
  ["GET /v1/internal/markets/{marketId}/bot-book", 404, (x) => internal(x, "GET", bookUrl(UNKNOWN_MARKET), "market-maker")],
  ["GET /v1/internal/markets/{marketId}/bot-book", 414, (x) => internal(x, "GET", bookUrl(LONG_ID), "market-maker")],
  ["GET /v1/internal/markets/{marketId}/bot-book", 503, (x) => withoutKeys(x, () => internal(x, "GET", bookUrl(MARKET_1), "market-maker"))],
  [
    "PUT /v1/internal/markets/{marketId}/bot-orders",
    200,
    async (x) => {
      const book = (await internal(x, "GET", bookUrl(MARKET_1), "market-maker")).body as { tradeSequence: number };
      return putBook(x, MARKET_1, book.tradeSequence, DEFAULT_OFFERS);
    },
  ],
  ["PUT /v1/internal/markets/{marketId}/bot-orders", 400, (x) => putBook(x, MARKET_1, 0, [{ side: "YES", priceMicro: 405_000, sharesMicro: 1 }])],
  ["PUT /v1/internal/markets/{marketId}/bot-orders", 401, (x) => putBook(x, MARKET_1, 0, [], null)],
  ["PUT /v1/internal/markets/{marketId}/bot-orders", 403, (x) => putBook(x, MARKET_1, 0, [], "markets")],
  ["PUT /v1/internal/markets/{marketId}/bot-orders", 404, (x) => putBook(x, UNKNOWN_MARKET, 0, [])],
  ["PUT /v1/internal/markets/{marketId}/bot-orders", 409, (x) => putBook(x, MARKET_1, 9999, [])],
  ["PUT /v1/internal/markets/{marketId}/bot-orders", 413, (x) => internalRaw(x, "PUT", ordersUrl(MARKET_1), "market-maker", "application/json", oversized(64))],
  ["PUT /v1/internal/markets/{marketId}/bot-orders", 414, (x) => putBook(x, LONG_ID, 0, [])],
  ["PUT /v1/internal/markets/{marketId}/bot-orders", 415, (x) => internalRaw(x, "PUT", ordersUrl(MARKET_1), "market-maker", "application/xml", "<offers/>")],
  ["PUT /v1/internal/markets/{marketId}/bot-orders", 503, (x) => withoutKeys(x, () => putBook(x, MARKET_1, 0, []))],
];

/** The headers every answer of the two ports carries (and the challenge of a refused token on the public port). */
function expectHeaders(path: string, answer: Answer): void {
  if (!path.startsWith("/v1/")) return;
  expect(answer.headers["cache-control"]).toBe("private, no-store");
  // The router turns a 414 down before any hook runs, so that answer has no correlation id.
  if (answer.status !== 414) expect(answer.headers["x-correlation-id"]).toMatch(/^[0-9a-f-]{36}$/);
  if (answer.status === 503) expect(Number(answer.headers["retry-after"])).toBeGreaterThan(0);
  if (answer.status === 401 && path.startsWith("/v1/trading/")) expect(answer.headers["www-authenticate"]).toContain("Bearer");
}

describe.each([
  { name: "contracts/openapi.yaml", doc: openapi, scenarios: publicScenarios },
  { name: "contracts/internal.openapi.yaml", doc: internalOpenapi, scenarios: internalScenarios },
])("every answer of $name", ({ doc, scenarios }) => {
  it("is provoked by exactly one scenario, and no scenario provokes one the contract leaves out", () => {
    expect(scenarios.map(([route, status]) => `${route} ${status}`).sort()).toEqual(documentedAnswers(doc));
  });

  it.each(scenarios.map(([route, status, provoke]) => ({ route, status, provoke })))("$route $status has a body that fits its schema", async ({ route, status, provoke }) => {
    const [method = "", path = ""] = route.split(" ");
    const answer = await provoke(h);

    expect(answer.status, JSON.stringify(answer.body)).toBe(status);
    expect(responseErrorsIn(doc, path, method, answer.status, answer.body)).toEqual([]);
    expectHeaders(path, answer);
  });
});

describe("the problem of a refused PUT bot-orders", () => {
  it("names the market's status with market_not_open, as the internal contract says", async () => {
    const marketId = await openMarket(h.core, { marketId: CLOSING_MARKET, creatorId: "admin-closing" });
    await h.core.useCases.recordMarketEvent.execute(marketClosed(h.core, { marketId }));

    const answer = await putBook(h, marketId, 0, []);

    expect(answer.status).toBe(409);
    expect(answer.body).toMatchObject({ code: "market_not_open", marketStatus: "closed" });
    expect(responseErrorsIn(internalOpenapi, BOT_ORDERS, "PUT", 409, answer.body)).toEqual([]);
    expect(responseErrorsIn(internalOpenapi, BOT_ORDERS, "PUT", 409, { ...(answer.body as object), marketStatus: "paused" })).not.toEqual([]);
  });
});

describe("the problem of an order in a suspended organization", () => {
  it("is a 403 with the code tenant_suspended that the public contract lists, and the internal contract stays as it was", async () => {
    const own = await createHarness();
    await openMarket(own.core);
    await grant(own.core, TRADER, 100);
    await own.core.useCases.changeTenantStatus.execute({ eventId: "status-1", eventType: TENANT_SUSPENDED_TYPE, tenantId: TENANT_A, correlationId: null, status: "suspended", statusVersion: 1 });

    const answer = await post(own, newKey(own.core), buy());

    expect(answer.status).toBe(403);
    expect(answer.body).toMatchObject({ code: "tenant_suspended", type: "urn:chance:problem:tenant-suspended" });
    expect(responseErrorsIn(openapi, "/v1/trading/orders", "POST", 403, answer.body)).toEqual([]);
    expect(JSON.stringify(internalOpenapi)).not.toContain("tenant_suspended");
    await own.close();
  });
});

describe("the offer limit of the bot book", () => {
  it("is an integer from 1 to 50 that the contract requires, in GET bot-book and in the book PUT bot-orders answers", async () => {
    const read = await internal(h, "GET", bookUrl(MARKET_1), "market-maker");
    const book = read.body as Record<string, unknown>;
    expect(book["maxOffersPerSide"]).toBe(h.core.rules.rules.maxOffersPerSide);
    expect(responseErrorsIn(internalOpenapi, BOT_BOOK, "GET", 200, book)).toEqual([]);

    const { maxOffersPerSide: _left, ...without } = book;
    expect(responseErrorsIn(internalOpenapi, BOT_BOOK, "GET", 200, without)).not.toEqual([]);
    for (const outside of [0, 51, 2.5, "10"]) {
      expect(responseErrorsIn(internalOpenapi, BOT_BOOK, "GET", 200, { ...book, maxOffersPerSide: outside }), String(outside)).not.toEqual([]);
    }

    const replaced = await putBook(h, MARKET_1, book["tradeSequence"] as number, DEFAULT_OFFERS);
    expect(replaced.status).toBe(200);
    expect(replaced.body?.["maxOffersPerSide"]).toBe(h.core.rules.rules.maxOffersPerSide);
    expect(responseErrorsIn(internalOpenapi, BOT_ORDERS, "PUT", 200, replaced.body)).toEqual([]);
  });
});

describe("the request bodies of the contracts", () => {
  it("are accepted when the contract accepts them and refused with 400 when it does not: one schema, two checks", async () => {
    const own = await createHarness();
    await openMarket(own.core);
    await grant(own.core, TRADER, 100);
    const debitBody = { withdrawalId: WITHDRAWAL_1, tenantId: TENANT_A, userId: TRADER, amount: 1 };
    const known = fundingBody(MARKET_1, 10);
    const offers = (list: unknown) => ({ basedOnSequence: 0, offers: list });
    const sendFunding = (body: unknown) => internal(own, "POST", FUNDING, "markets", { body, headers: withKey(MARKET_1) });
    const sendDebit = (body: unknown) => internal(own, "POST", DEBITS, "payments", { body });
    const sendBook = (body: unknown) => internal(own, "PUT", ordersUrl(MARKET_1), "market-maker", { body });
    const sendOrder = (body: unknown) => post(own, newKey(own.core), body);

    const sendSale = (body: unknown) => sellPost(own, newKey(own.core), body);

    const cases: Array<[string, Doc, string, string, unknown, (body: unknown) => Promise<Answer>]> = [
      ["funding", internalOpenapi, FUNDING, "post", known, sendFunding],
      ["funding of nothing", internalOpenapi, FUNDING, "post", { ...known, amount: 0 }, sendFunding],
      ["funding with a field of its own", internalOpenapi, FUNDING, "post", { ...known, extra: 1 }, sendFunding],
      ["debit", internalOpenapi, DEBITS, "post", debitBody, sendDebit],
      ["debit above the maximum", internalOpenapi, DEBITS, "post", { ...debitBody, amount: 1_000_001 }, sendDebit],
      ["book", internalOpenapi, BOT_ORDERS, "put", offers(DEFAULT_OFFERS), sendBook],
      ["book with a price off the grid", internalOpenapi, BOT_ORDERS, "put", offers([{ side: "NO", priceMicro: 5, sharesMicro: 1 }]), sendBook],
      ["order with a price limit", openapi, "/v1/trading/orders", "post", buy({ maxAveragePriceMicro: 500_000 }), sendOrder],
      ["order with a price limit of zero", openapi, "/v1/trading/orders", "post", buy({ maxAveragePriceMicro: 0 }), sendOrder],
      ["order of a side that does not exist", openapi, "/v1/trading/orders", "post", buy({ side: "MAYBE" }), sendOrder],
      ["sale with a minimum", openapi, "/v1/trading/sales", "post", sale({ minProceedsMicro: 1 }), sendSale],
      ["sale with a minimum of zero", openapi, "/v1/trading/sales", "post", sale({ minProceedsMicro: 0 }), sendSale],
      ["sale of no shares", openapi, "/v1/trading/sales", "post", sale({ sharesMicro: 0 }), sendSale],
      ["sale of a part of a microshare", openapi, "/v1/trading/sales", "post", sale({ sharesMicro: 1.5 }), sendSale],
      ["sale with a field of its own", openapi, "/v1/trading/sales", "post", sale({ amount: 1 }), sendSale],
    ];
    for (const [name, doc, path, method, body, send] of cases) {
      const acceptedByContract = requestErrorsIn(doc, path, method, body).length === 0;
      const answer = await send(body);
      // Other refusals exist (the market funded before is a 422), but never one about the shape of a valid body.
      const detail = `${name} -> ${answer.status} ${JSON.stringify(answer.body)}`;
      if (!acceptedByContract) expect(answer.status, name).toBe(400);
      else expect([400, 401, 403], detail).not.toContain(answer.status);
    }
    await own.close();
  });
});

// --- the events ---

describe("contracts/asyncapi.yaml", () => {
  // The type of each published event names its schema: TradeExecuted.v1 is validated as TradeExecutedEvent.
  const SCHEMA_OF = Object.fromEntries(["TradeExecuted", "MarketFunded", "MarketSettled", "WithdrawalRefunded"].map((name) => [`si.chance.trading.${name}.v1`, `${name}Event`]));
  const trades = (own: Harness) => own.core.store.snapshot().outbox.filter((row) => row.type === "si.chance.trading.TradeExecuted.v1");

  /** What makes the use cases write all four events: a funded market, a buy of each side, a refunded debit and a settlement. */
  async function everyEvent() {
    const own = await createHarness();
    await openMarket(own.core);
    await grant(own.core, TRADER, 500);
    await order(own.core, TRADER, { amount: 10 });
    await order(own.core, TRADER, { amount: 10, side: "NO" });
    await sell(own.core, TRADER, { sharesMicro: CREDIT });
    expect((await debit(own, WITHDRAWAL_1, 20)).status).toBe(200);
    await own.core.useCases.recordPaymentEvent.execute(withdrawalFailed(own.core, WITHDRAWAL_1, TRADER, 20));
    await own.core.useCases.recordMarketEvent.execute(marketResolved(own.core, "YES"));
    return own;
  }

  it("is AsyncAPI 3.0 with a channel for each event published and each consumed, and a send or receive for it", () => {
    expect(asyncapi["asyncapi"]).toMatch(/^3\.0\./);
    const published: EventName[] = ["TradeExecuted", "MarketFunded", "MarketSettled", "WithdrawalRefunded"];
    const consumed = [
      "chance.tenants.TenantCreated.{tenantId}",
      "chance.tenants.TenantSuspended.{tenantId}",
      "chance.tenants.TenantReactivated.{tenantId}",
      "chance.markets.{event}.{tenantId}",
      "chance.payments.{event}.{tenantId}",
    ];

    const addresses = Object.values(asyncapi["channels"] as Record<string, { address: string }>).map(({ address }) => address);
    expect(addresses.sort()).toEqual([...published.map((name) => natsSubject(name, "{tenantId}")), ...consumed].sort());
    const actions = Object.values(asyncapi["operations"] as Record<string, { action: string }>).map(({ action }) => action);
    expect(actions.filter((action) => action === "send")).toHaveLength(published.length);
    expect(actions.filter((action) => action === "receive")).toHaveLength(consumed.length);
  });

  it("accepts the four events the use cases write to the outbox, each under its own subject and with its id as the deduplication key", async () => {
    const own = await everyEvent();
    const rows = own.core.store.snapshot().outbox;

    expect([...new Set(rows.map((row) => row.type))].sort()).toEqual(Object.keys(SCHEMA_OF).sort());
    for (const { type, id, subject, payload } of rows) {
      expect(eventErrors(SCHEMA_OF[type] ?? "", payload), type).toEqual([]);
      expect([id, subject, payload.tenantid]).toEqual([payload.id, natsSubject(type.split(".")[3] as EventName, TENANT_A), TENANT_A]);
    }
    await own.close();
  });

  it("accepts a market resolved as INVALID, in the event and in the portfolio that shows the refund", async () => {
    const own = await createHarness();
    await openMarket(own.core);
    await grant(own.core, TRADER, 100);
    await order(own.core, TRADER, { amount: 10 });
    await own.core.useCases.recordMarketEvent.execute(marketResolved(own.core, "INVALID"));

    const settled = own.core.store.snapshot().outbox.find((row) => row.type === "si.chance.trading.MarketSettled.v1")?.payload;
    expect(settled?.data).toMatchObject({ outcome: "INVALID", payoutTotalMicro: 10_000_000, payoutCount: 1 });
    expect(eventErrors("MarketSettledEvent", settled)).toEqual([]);

    const answer = await call(own, "GET", "/v1/trading/portfolio", { user: asTrader() });
    expect(answer.body).toMatchObject({ payouts: [{ kind: "refund", outcome: "INVALID", amountMicro: 10_000_000 }] });
    expectPublicContract("/v1/trading/portfolio", "get", answer);
    await own.close();
  });

  it("states the YES price of a trade as the contract words it: the last price for YES, a credit less it for NO", async () => {
    const own = await everyEvent();
    const data = trades(own).map((row) => row.payload.data as Record<string, number | string>);
    const [yes, no] = [data.find((trade) => trade["side"] === "YES"), data.find((trade) => trade["side"] === "NO")];

    expect(yes?.["yesPriceMicro"]).toBe(yes?.["lastPriceMicro"]);
    expect(no?.["yesPriceMicro"]).toBe(1_000_000 - Number(no?.["lastPriceMicro"]));
    expect(data.map((trade) => [trade["tradeSequence"], trade["kind"], trade["side"]])).toEqual([[1, "buy", "YES"], [2, "buy", "NO"], [3, "sale", "NO"]]);
    await own.close();
  });

  it("refuses an event that breaks the contract", async () => {
    const own = await everyEvent();
    const good = trades(own)[0]?.payload as Record<string, any>;
    expect(eventErrors("TradeExecutedEvent", good)).toEqual([]);

    const { tenantid: _tenant, ...withoutTenant } = good;
    const broken: Array<[string, unknown]> = [
      ["no tenant", withoutTenant],
      ["a version of CloudEvents that does not exist", { ...good, specversion: "0.3" }],
      ["the type of another event", { ...good, type: "si.chance.trading.MarketFunded.v1" }],
      ["the source of another service", { ...good, source: "/chance/markets" }],
      ["an id that is no UUID", { ...good, id: "not-a-uuid" }],
      // Personal data must not slip into an event.
      ["a field the contract does not know", { ...good, data: { ...good["data"], email: "someone@example.test" } }],
      ["a YES price that is no price", { ...good, data: { ...good["data"], yesPriceMicro: 5 } }],
    ];
    for (const [name, event] of broken) expect(eventErrors("TradeExecutedEvent", event), name).not.toEqual([]);
    await own.close();
  });

  it("describes the consumed events loosely: what the other services publish passes, an unknown type or no tenant does not", () => {
    const envelope = { specversion: "1.0", id: "018f3c1e-7a00-7000-8000-000000000001", tenantid: TENANT_A, correlationid: "c", data: {} };
    const types = [
      ...["TenantCreated", "TenantSuspended", "TenantReactivated"].map((name) => `si.chance.tenants.${name}.v1`),
      ...["MarketOpened", "MarketClosed", "MarketResolved"].map((name) => `si.chance.markets.${name}.v1`),
      ...["DepositSucceeded", "WithdrawalFailed"].map((name) => `si.chance.payments.${name}.v1`),
    ];
    for (const type of types) expect(eventErrors("ConsumedEvent", { ...envelope, type }), type).toEqual([]);

    expect(eventErrors("ConsumedEvent", { ...envelope, type: "si.chance.markets.MarketDeleted.v1" })).not.toEqual([]);
    const { tenantid: _tenant, ...withoutTenant } = { ...envelope, type: types[1] };
    expect(eventErrors("ConsumedEvent", withoutTenant)).not.toEqual([]);
  });

  it("agrees with the tenants contract on the subjects and types of the events it reads, and reads what that contract allows", () => {
    for (const name of ["TenantCreated", "TenantSuspended", "TenantReactivated"]) {
      const channel = Object.values(tenantsAsyncapi["channels"] as Record<string, { address: string }>).find(({ address }) => address === `chance.tenants.${name}.{tenantId}`);
      expect(channel, name).toBeDefined();
      expect(Object.values(asyncapi["channels"] as Record<string, { address: string }>).map(({ address }) => address), name).toContain(channel?.address);
    }

    const common = {
      specversion: "1.0",
      source: "/chance/tenants",
      time: "2026-11-01T10:00:00.000Z",
      datacontenttype: "application/json",
      tenantid: TENANT_A,
      correlationid: "corr-1",
      causationid: "req-1",
      subject: `tenant/${TENANT_A}`,
    };
    const samples: Array<[string, string, string, Record<string, unknown>]> = [
      ["TenantCreatedEvent", TENANT_CREATED_TYPE, "018f3c1e-7a00-7000-8000-000000000011", { tenantId: TENANT_A, name: "Acme", slug: "acme", createdAt: common.time }],
      ["TenantSuspendedEvent", TENANT_SUSPENDED_TYPE, "018f3c1e-7a00-7000-8000-000000000012", { tenantId: TENANT_A, reason: "spam", statusVersion: 1, suspendedAt: common.time }],
      ["TenantReactivatedEvent", TENANT_REACTIVATED_TYPE, "018f3c1e-7a00-7000-8000-000000000013", { tenantId: TENANT_A, statusVersion: 2, reactivatedAt: common.time }],
    ];
    for (const [schema, type, id, data] of samples) {
      const event = { ...common, id, type, data };
      expect(eventErrorsIn(tenantsAsyncapi, schema, event), schema).toEqual([]);
      expect(eventErrors("ConsumedEvent", event), schema).toEqual([]);
      expect(readTenantEvent(event).kind, schema).not.toBe("ignored");
    }
  });

  it("emits a WithdrawalRefunded that payments' own contract accepts", async () => {
    const own = await everyEvent();
    const [refunded] = own.core.store.snapshot().outbox.filter(({ type }) => type.endsWith(".WithdrawalRefunded.v1"));

    expect(refunded).toBeDefined();
    expect(eventErrorsIn(paymentsAsyncapi, "WithdrawalRefundedEvent", refunded?.payload)).toEqual([]);
    await own.close();
  });
});

// --- what the calling services expect of the internal API ---

/** A schema without its prose, so that two files that word a description differently still compare equal. */
const withoutDescriptions = (schema: unknown): unknown => JSON.parse(JSON.stringify(schema, (key, value: unknown) => (key === "description" ? undefined : value)));
const schemaOf = (doc: Doc, name: string): unknown => withoutDescriptions(doc["components"].schemas[name]);

describe("markets' contract of the funding call", () => {
  let own: Harness;
  beforeAll(async () => {
    own = await createHarness();
    await grant(own.core, CREATOR, 1000);
  });
  afterAll(() => own.close());

  it("has the server, the path, the parameters and the request that trading's internal contract has", () => {
    const urlOf = (doc: Doc) => (doc["servers"] as Array<{ url: string }>)[0]?.url;
    expect(urlOf(marketsFundingContract)).toBe(urlOf(internalOpenapi));
    expect(Object.keys(marketsFundingContract["paths"])).toEqual([FUNDING]);
    expect(schemaOf(internalOpenapi, "MarketFundingRequest")).toEqual(schemaOf(marketsFundingContract, "MarketFundingRequest"));
    expect(withoutDescriptions(internalOpenapi["paths"][FUNDING].post.parameters)).toEqual(withoutDescriptions(marketsFundingContract["paths"][FUNDING].post.parameters));
  });

  it("knows every status trading documents for the call", () => {
    const known = documentedStatuses(marketsFundingContract, FUNDING, "post");
    const trading = documentedStatuses(internalOpenapi, FUNDING, "post").filter((status) => !BODY_REFUSALS.includes(status));
    for (const status of trading) expect(known, `status ${status}`).toContain(status);
  });

  it("is answered the way markets reads it, and the refusals leave the creator's credits alone", async () => {
    const steps: Array<[number, () => Promise<Answer>]> = [
      [201, () => fund(own, MARKET_1, 400)],
      [200, () => fund(own, MARKET_1, 400)],
      [409, () => fund(own, MARKET_2, 5000)],
      [422, () => fund(own, MARKET_1, 401)],
      [400, () => fund(own, MARKET_2, 5000, { key: null })],
      [401, () => fund(own, MARKET_2, 5000, { service: null })],
      [403, () => fund(own, MARKET_2, 5000, { service: "payments" })],
      [503, () => withoutKeys(own, () => fund(own, MARKET_2, 5000))],
    ];
    const answers: Answer[] = [];
    for (const [expected, run] of steps) {
      const answer = await run();
      expect(answer.status).toBe(expected);
      expect(responseErrorsIn(marketsFundingContract, FUNDING, "post", answer.status, answer.body), `${answer.status}`).toEqual([]);
      answers.push(answer);
    }

    // Markets takes exactly this code and type for "back to draft", and retries what is not final.
    expect(answers[2]?.body).toMatchObject({ code: "insufficient_credits", type: "urn:chance:problem:insufficient-credits" });
    expect(answers.map((answer) => answer.body?.["code"])).not.toContain("idempotency_in_progress");
    expect(answers[7]?.headers["retry-after"]).toBeDefined();
    const creator = await call(own, "GET", "/v1/trading/portfolio", { user: asTenantAdmin() });
    expect(creator.body?.["balanceMicro"]).toBe(600 * 1_000_000);
  });

  it("takes the bodies that markets' schema takes and refuses those it refuses", async () => {
    const fresh = (n: number) => `018f3c1e-7a00-7000-8000-0000000002${String(n).padStart(2, "0")}`;
    const creatorOf = (length: number) => ({ creatorId: "c".repeat(length) });
    const bodies: unknown[] = [
      fundingBody(fresh(1), 1),
      fundingBody(fresh(2), 1_000_000),
      fundingBody(fresh(3), 10, creatorOf(255)),
      ...[0, 1_000_001, 1.5].map((amount, n) => fundingBody(fresh(4 + n), amount)),
      ...[{ amount: "10" }, { marketId: "not-a-uuid" }, { tenantId: "acme" }, { creatorId: "" }, creatorOf(256), { email: "someone@example.test" }].map((patch, n) => fundingBody(fresh(7 + n), 10, patch)),
      { marketId: fresh(13), tenantId: TENANT_A, amount: 10 },
    ];
    for (const body of bodies) {
      const accepted = requestErrorsIn(marketsFundingContract, FUNDING, "post", body).length === 0;
      const answer = await internal(own, "POST", FUNDING, "markets", { body, headers: withKey((body as { marketId: string }).marketId) });
      expect(answer.status === 400, JSON.stringify(body)).toBe(!accepted);
    }
  });
});

describe("payments' contract of the debit call", () => {
  let own: Harness;
  beforeAll(async () => {
    own = await createHarness();
    await grant(own.core, TRADER, 100);
  });
  afterAll(() => own.close());

  it("has the path, the request and the result that trading's internal contract has", () => {
    expect(Object.keys(paymentsDebitContract["paths"])).toEqual([DEBITS]);
    for (const name of ["DebitRequest", "DebitResult"]) expect(schemaOf(internalOpenapi, name), name).toEqual(schemaOf(paymentsDebitContract, name));
  });

  it("documents every status payments handles, and no status beyond them but the 422 of a withdrawal id used again", () => {
    const trading = documentedStatuses(internalOpenapi, DEBITS, "post");
    const payments = documentedStatuses(paymentsDebitContract, DEBITS, "post");
    expect(payments.filter((status) => !trading.includes(status))).toEqual([]);
    expect(trading).toContain(422);
    expect(trading.filter((status) => !payments.includes(status) && status !== 422 && !BODY_REFUSALS.includes(status))).toEqual([]);
  });

  it("is answered the way payments reads it: both final answers are final, and the rest says when to retry", async () => {
    const steps: Array<[number, () => Promise<Answer>]> = [
      [200, () => debit(own, WITHDRAWAL_1, 30)],
      [200, () => debit(own, WITHDRAWAL_1, 30)],
      [409, () => debit(own, WITHDRAWAL_2, 5000)],
      [409, () => debit(own, WITHDRAWAL_2, 5000)],
      [400, () => debit(own, WITHDRAWAL_2, 0)],
      [401, () => debit(own, WITHDRAWAL_2, 1, { service: null })],
      [403, () => debit(own, WITHDRAWAL_2, 1, { service: "markets" })],
      [503, () => withoutKeys(own, () => debit(own, WITHDRAWAL_2, 1))],
    ];
    const answers: Answer[] = [];
    for (const [expected, run] of steps) {
      const answer = await run();
      expect(answer.status).toBe(expected);
      expect(responseErrorsIn(paymentsDebitContract, DEBITS, "post", answer.status, answer.body), `${answer.status}`).toEqual([]);
      answers.push(answer);
    }

    expect(answers[0]?.body).toEqual({ withdrawalId: WITHDRAWAL_1, status: "debited" });
    expect(answers[2]?.body).toMatchObject({ code: "insufficient_credits" });
    expect(answers[7]?.headers["retry-after"]).toBeDefined();
  });

  it("takes the bodies that payments' schema takes and refuses those it refuses", async () => {
    const id = (n: number) => `018f3c1e-7a00-7000-8000-0000000003${String(n).padStart(2, "0")}`;
    const body = (n: number, patch: Record<string, unknown> = {}) => ({ withdrawalId: id(n), tenantId: TENANT_A, userId: TRADER, amount: 1, ...patch });
    const bodies: unknown[] = [
      body(1),
      body(2, { amount: 1_000_000 }),
      body(3, { userId: "u".repeat(255) }),
      body(4, { amount: 0 }),
      body(5, { amount: 1_000_001 }),
      body(6, { amount: 2.5 }),
      body(7, { amount: "1" }),
      body(8, { withdrawalId: "w-8" }),
      body(9, { tenantId: "acme" }),
      body(10, { userId: "" }),
      body(11, { userId: "u".repeat(256) }),
      body(12, { iban: "SI56 0000 0000 0000 000" }),
      { withdrawalId: id(13), tenantId: TENANT_A, amount: 1 },
    ];
    for (const candidate of bodies) {
      const accepted = requestErrorsIn(paymentsDebitContract, DEBITS, "post", candidate).length === 0;
      const answer = await internal(own, "POST", DEBITS, "payments", { body: candidate });
      expect(answer.status === 400, JSON.stringify(candidate)).toBe(!accepted);
    }
    expect(schemaErrorsIn(paymentsDebitContract, "DebitResult", { withdrawalId: id(1), status: "debited" })).toEqual([]);
  });
});
