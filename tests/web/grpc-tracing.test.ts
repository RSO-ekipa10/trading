import { status } from "@grpc/grpc-js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { databaseUnavailable } from "../../src/adapters/postgres/unavailable.js";
import { serveInTrace } from "../../src/adapters/tracing/grpc-server.js";
import { startTracing } from "../../src/adapters/tracing/tracing.js";
import type { Tracing } from "../../src/adapters/tracing/tracing.js";
import { ConcurrentUpdate } from "../../src/usecases/errors.js";
import type { DebitWithdrawalUseCase } from "../../src/usecases/use-cases.js";
import { DebitsGrpcServer } from "../../src/web/grpc/debits-server.js";
import { RecordingLogger, TENANT_A, TRADER } from "../support/fakes.js";
import { debitClient, healthClient } from "../support/grpc-client.js";
import type { DebitOptions } from "../support/grpc-client.js";
import { createHarness, signService } from "../support/harness.js";
import type { Harness } from "../support/harness.js";
import { startTraceStore } from "../support/traces.js";
import { grant } from "../usecases/core.js";

// The trace of a debit as payments calls it: a real client and server, wired the way src/main.ts wires them.

const TRACE = "0af7651916cd43dd8448eb211c80319c";
const CALLER = "b7ad6b7169203331";
const TRACEPARENT = `00-${TRACE}-${CALLER}-01`;
const WITHDRAWAL = "018f3c1e-7a00-7000-8000-000000000001";
const SPAN = "chance.trading.v1.Debits/DebitCredits";

let store: Awaited<ReturnType<typeof startTraceStore>>;
let tracing: Tracing;
let h: Harness;
let debitWithdrawal: DebitWithdrawalUseCase;
let server: DebitsGrpcServer;
let client: ReturnType<typeof debitClient>;
let port: number;

beforeEach(async () => {
  store = await startTraceStore();
  tracing = await startTracing({ service: "trading", version: "test", endpoint: store.url, tenantOf: () => null, logger: new RecordingLogger() });
  h = await createHarness();
  debitWithdrawal = h.core.useCases.debitWithdrawal;
  server = new DebitsGrpcServer({
    logger: h.logger,
    debitWithdrawal: { execute: (input) => debitWithdrawal.execute(input) },
    auth: h.serviceAuth,
    isUnavailable: databaseUnavailable,
    isDraining: () => false,
    tracing: serveInTrace,
  });
  port = await server.start("127.0.0.1", 0);
  client = debitClient(port);
  await grant(h.core, TRADER, 100);
});
afterEach(async () => {
  client.close();
  await server.close(100);
  await h.close();
  await tracing.stop();
  await store.close();
});

const debit = async (amount: number, options: DebitOptions = {}) =>
  client.debit({ withdrawal_id: WITHDRAWAL, tenant_id: TENANT_A, user_id: TRADER, amount }, { token: await signService("payments"), ...options });

describe("the span of a debit over gRPC", () => {
  it("goes on with the caller's trace, has the service, the method and the status, and is in every log line of the call", async () => {
    const from = h.logLines.length;
    expect((await debit(1000, { metadata: { traceparent: TRACEPARENT } })).code).toBe(status.FAILED_PRECONDITION);
    const lines = h.logLines.slice(from);
    expect((await debit(10, { metadata: { traceparent: TRACEPARENT }, token: "forged" })).code).toBe(status.UNAUTHENTICATED);
    await tracing.stop();

    const [refused] = store.spans();
    expect(refused).toEqual({
      name: SPAN,
      kind: "server",
      traceId: TRACE,
      spanId: expect.any(String),
      parentSpanId: CALLER,
      attributes: { "rpc.system": "grpc", "rpc.service": "chance.trading.v1.Debits", "rpc.method": "DebitCredits", "rpc.grpc.status_code": status.FAILED_PRECONDITION },
      failed: false,
    });
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(JSON.parse(line)).toMatchObject({ trace_id: TRACE, span_id: refused?.spanId });
    expect(store.raw()).not.toMatch(new RegExp(`${WITHDRAWAL}|${TRADER}|${TENANT_A}|forged|credits are too few`));
  });

  it("says 0 for a debit that was made", async () => {
    expect((await debit(10, { metadata: { traceparent: TRACEPARENT } })).code).toBe(status.OK);
    await tracing.stop();

    expect(store.spans()).toEqual([expect.objectContaining({ name: SPAN, failed: false, attributes: expect.objectContaining({ "rpc.grpc.status_code": 0 }) })]);
  });

  it.each([
    ["a use case that asks to be repeated", new ConcurrentUpdate(), status.UNAVAILABLE, "UNAVAILABLE"],
    ["an error nobody expected", new Error("no row for ana@example.com"), status.INTERNAL, "INTERNAL"],
  ])("fails with the name of the status, and without the error's text, for %s", async (_case, error, code, type) => {
    debitWithdrawal = { execute: () => Promise.reject(error) };
    expect((await debit(10)).code).toBe(code);
    await tracing.stop();

    expect(store.spans()).toEqual([
      expect.objectContaining({ name: SPAN, failed: true, attributes: expect.objectContaining({ "rpc.grpc.status_code": code, "error.type": type }) }),
    ]);
    expect(store.raw()).not.toContain(error.message);
  });

  it.each([
    ["no traceparent", {}],
    ["one that is none", { traceparent: "00-ana@example.com-1-01" }],
    ["two of them", { traceparent: [TRACEPARENT, TRACEPARENT] }],
  ] satisfies [string, NonNullable<DebitOptions["metadata"]>][])("starts a new trace with %s, and the debit is made", async (_case, metadata) => {
    expect((await debit(10, { metadata })).code).toBe(status.OK);
    await tracing.stop();

    const [span] = store.spans();
    expect(span).toMatchObject({ name: SPAN, parentSpanId: null });
    expect(span?.traceId).not.toBe(TRACE);
    expect(store.raw()).not.toContain("example.com");
  });

  it("is not made for a health check", async () => {
    const health = healthClient(port);
    expect(await health.check("")).toEqual({ code: status.OK, status: "SERVING" });
    health.close();
    await tracing.stop();

    expect(store.spans()).toEqual([]);
  });
});
