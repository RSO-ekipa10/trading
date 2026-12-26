import { Writable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLogger } from "../../src/logger.js";
import { Conflict } from "../../src/usecases/errors.js";
import { createBaseApp } from "../../src/web/context.js";
import { HttpError } from "../../src/web/problems.js";
import { answerOf } from "../support/harness.js";

// The base application has no routes of its own: these tests give it a few.
const logLines: string[] = [];
let app: FastifyInstance;
const databaseAway = new Error("connect ECONNREFUSED 10.0.0.7:5432");

beforeAll(async () => {
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      logLines.push(chunk.toString("utf8"));
      callback();
    },
  });
  app = createBaseApp({ logger: createLogger("info", sink), bodyLimit: 1024, isUnavailable: (error) => error === databaseAway });
  app.get("/v1/id/:id", (request) => ({ id: request.params as { id: string } }));
  app.get("/v1/request-id", (request) => ({ id: request.id }));
  app.get("/v1/limit", { schema: { querystring: { type: "object", properties: { limit: { type: "integer" } } } } }, (request) => request.query);
  app.get("/v1/refused", () => {
    throw new HttpError(429, "slow_down", "Try later", { "retry-after": "7" });
  });
  app.get("/v1/conflict", () => {
    throw new Conflict("market_busy", "The market is busy", {
      retryAt: new Date("2026-12-01T10:00:00.000Z"),
      window: { from: new Date("2026-12-01T09:00:00.000Z"), steps: [1, 2], note: null },
      status: 418,
      code: "overwritten",
    });
  });
  app.get("/v1/broken", () => {
    throw new Error("password is hunter2");
  });
  app.get("/v1/away", () => {
    throw databaseAway;
  });
  app.post(
    "/v1/amount",
    { schema: { body: { type: "object", additionalProperties: false, required: ["amount"], properties: { amount: { type: "integer" } } } } },
    (request) => request.body,
  );
  app.post("/v1/anything", () => ({ ok: true }));
  await app.ready();
});
afterAll(async () => {
  await app.close();
});

const get = async (url: string) => answerOf(await app.inject({ method: "GET", url }));
const post = async (url: string, payload: string, contentType = "application/json") =>
  answerOf(await app.inject({ method: "POST", url, headers: { "content-type": contentType }, payload }));

describe("createBaseApp", () => {
  it("lists the routes that were registered", () => {
    expect(app.registeredRoutes).toContainEqual({ method: "GET", url: "/v1/request-id" });
    expect(app.registeredRoutes).toContainEqual({ method: "POST", url: "/v1/amount" });
  });

  it("gives every request a time-ordered UUID", async () => {
    const answer = await get("/v1/request-id");
    expect(answer.body?.["id"]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it("answers an HttpError with its status, code and headers", async () => {
    const answer = await get("/v1/refused");
    expect(answer.status).toBe(429);
    expect(answer.headers["retry-after"]).toBe("7");
    expect(answer.body).toMatchObject({ status: 429, code: "slow_down", detail: "Try later", type: "urn:chance:problem:slow-down" });
  });

  it("adds the details of a use-case error as extension members, dates as text, and keeps the fixed members", async () => {
    const answer = await get("/v1/conflict");
    expect(answer.status).toBe(409);
    expect(answer.body).toMatchObject({
      status: 409,
      code: "market_busy",
      detail: "The market is busy",
      retryAt: "2026-12-01T10:00:00.000Z",
      window: { from: "2026-12-01T09:00:00.000Z", steps: [1, 2], note: null },
    });
  });

  it("never leaks an unexpected error: 500 with a fixed text, and the cause in the log", async () => {
    const answer = await get("/v1/broken");
    expect(answer.status).toBe(500);
    expect(answer.body).toMatchObject({ status: 500, code: "internal_error", detail: "The service failed to handle the request" });
    expect(JSON.stringify(answer.body)).not.toContain("hunter2");
    expect(logLines.join("")).toContain("Unhandled error");
  });

  it("answers 503 with Retry-After while the database is away, and keeps the cause to the log", async () => {
    const answer = await get("/v1/away");
    expect(answer.status).toBe(503);
    expect(answer.headers["retry-after"]).toBe("5");
    expect(answer.body).toEqual({
      type: "urn:chance:problem:database-unavailable",
      title: "Service Unavailable",
      status: 503,
      detail: "The service's database is out of reach or too busy; try again shortly",
      instance: "/v1/away",
      code: "database_unavailable",
    });
    expect(logLines.join("")).toContain("10.0.0.7");
  });

  it("answers a path parameter over the limit with a 414 problem", async () => {
    const fine = await get(`/v1/id/${"a".repeat(500)}`);
    expect(fine.status).toBe(200);
    const answer = await get(`/v1/id/${"a".repeat(600)}`);
    expect(answer.status).toBe(414);
    expect(answer.body).toMatchObject({ code: "uri_too_long", detail: "A path parameter is too long" });
    expect(answer.headers["cache-control"]).toBe("private, no-store");
  });

  it("keeps the coercion for the query and refuses it in a body", async () => {
    expect((await get("/v1/limit?limit=25")).body).toEqual({ limit: 25 });
    expect((await post("/v1/amount", '{"amount": 25}')).body).toEqual({ amount: 25 });
    const refused = await post("/v1/amount", '{"amount": "25"}');
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ code: "validation_failed" });
    expect(refused.body?.["errors"]).toEqual([{ field: "amount", message: "must be integer" }]);
  });

  it("takes an empty body with a JSON content type as no body, and still refuses it where a body is required", async () => {
    expect((await post("/v1/anything", "")).status).toBe(200);
    expect((await post("/v1/amount", "")).status).toBe(400);
  });

  it("refuses malformed JSON, prototype poisoning, a large body and another media type with a 4xx problem", async () => {
    const malformed = await post("/v1/anything", "{not json");
    expect(malformed.status).toBe(400);
    expect(malformed.headers["content-type"]).toContain("application/problem+json");
    expect((await post("/v1/anything", '{"__proto__": {"admin": true}}')).status).toBe(400);
    const large = await post("/v1/anything", JSON.stringify({ filler: "x".repeat(2000) }));
    expect(large.status).toBe(413);
    expect(large.body).toMatchObject({ code: "bad_request" });
    expect((await post("/v1/anything", "<a/>", "application/xml")).status).toBe(415);
  });
});
