import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { NatsEventPublisher, STREAM_NAME } from "../../src/adapters/nats/nats-event-publisher.js";
import { OutboxRelay } from "../../src/adapters/outbox/relay.js";
import { DAY_MS } from "../../src/adapters/retention.js";
import { startTracing } from "../../src/adapters/tracing/tracing.js";
import type { Tracing } from "../../src/adapters/tracing/tracing.js";
import { tenantOfRequest } from "../../src/web/auth.js";
import { FakeNats } from "../support/fake-nats.js";
import { MARKET_1, RecordingLogger, TENANT_A, TRADER } from "../support/fakes.js";
import { asTrader, call, createHarness, newKey, withKey } from "../support/harness.js";
import type { Harness } from "../support/harness.js";
import { ownPorts } from "../support/ports.js";
import { startTraceStore } from "../support/traces.js";
import { grant, openMarket } from "../usecases/core.js";

// One order from the caller's header to the header of the message that market-data and audit read: the real application,
// relay and NATS client over the memory store and a stand-in for the broker.

const TRACE = "0af7651916cd43dd8448eb211c80319c";
const CALLER = "b7ad6b7169203331";
const TRACEPARENT = `00-${TRACE}-${CALLER}-01`;
const TRADE_EXECUTED = `chance.trading.TradeExecuted.${TENANT_A}`;

let own: Awaited<ReturnType<typeof ownPorts>>;
let traces: Awaited<ReturnType<typeof startTraceStore>>;
let tracing: Tracing;
let broker: FakeNats;
let publisher: NatsEventPublisher;
let relay: OutboxRelay;
let h: Harness;

beforeAll(async () => {
  own = await ownPorts();
});
afterAll(() => own.release());
beforeEach(async () => {
  const logger = new RecordingLogger();
  traces = await startTraceStore();
  tracing = await startTracing({ service: "trading", version: "test", endpoint: traces.url, tenantOf: tenantOfRequest, logger });
  broker = new FakeNats(own.ports[0] as number);
  await broker.up();
  h = await createHarness({ tracing });
  publisher = new NatsEventPublisher(broker.url, logger, DAY_MS);
  relay = new OutboxRelay({ store: h.core.store, publisher, clock: h.core.clock, logger, pollMs: 10, streamMaxAgeMs: DAY_MS });
  await openMarket(h.core);
  await grant(h.core, TRADER, 100);
  // What the preparation wrote, outside any trace.
  await relay.runOnce();
});
afterEach(async () => {
  await publisher.close();
  await h.close();
  await broker.down();
  await tracing.stop();
  await traces.close();
});

async function placeOrder(headers: Record<string, string>): Promise<void> {
  const answer = await call(h, "POST", "/v1/trading/orders", { user: asTrader(), headers: { ...withKey(newKey(h.core)), ...headers }, body: { marketId: MARKET_1, side: "YES", amount: 10 } });
  expect(answer.status).toBe(201);
}

const trades = () => broker.messages(STREAM_NAME).filter(({ subject }) => subject === TRADE_EXECUTED);
const traceparents = (headers: (readonly (readonly [string, string])[]) | undefined) => (headers ?? []).filter(([name]) => name === "traceparent").map(([, value]) => value);

it("an order's event goes out in the trace of its caller, which is in the message's header and not in the event", async () => {
  await placeOrder({ traceparent: TRACEPARENT });
  expect(await relay.runOnce()).toMatchObject({ failed: false });
  await tracing.stop();

  const spans = traces.spans();
  const request = spans.find(({ name }) => name === "POST /v1/trading/orders");
  const publishing = spans.find(({ name }) => name === "publish si.chance.trading.TradeExecuted.v1");
  expect(request).toMatchObject({ traceId: TRACE, parentSpanId: CALLER });
  expect(publishing).toMatchObject({ kind: "producer", traceId: TRACE, parentSpanId: request?.spanId, failed: false });

  expect(trades()).toHaveLength(1);
  const [message] = trades();
  expect(traceparents(message?.headers)).toEqual([`00-${TRACE}-${publishing?.spanId}-01`]);
  const event = JSON.parse(message?.body ?? "") as { id: string };
  expect(message?.headers).toContainEqual(["Nats-Msg-Id", event.id]);
  expect(publishing?.attributes).toMatchObject({ "messaging.destination.name": TRADE_EXECUTED, "messaging.message.id": event.id });
  expect(message?.body).not.toMatch(new RegExp(`traceparent|${TRACE}`));
});

it("events written outside a trace go out without the header and without a span", async () => {
  // Funding came from an event without a trace, in the preparation.
  const messages = broker.messages(STREAM_NAME);
  await tracing.stop();

  expect(messages.length).toBeGreaterThan(0);
  expect(messages.flatMap(({ headers }) => traceparents(headers))).toEqual([]);
  expect(traces.spans()).toEqual([]);
});
