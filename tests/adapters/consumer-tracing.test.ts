import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import { JetStreamConsumer, MARKETS_CONSUMER } from "../../src/adapters/nats/jetstream-consumer.js";
import { handleMarketMessage } from "../../src/adapters/nats/message-handlers.js";
import { startTracing } from "../../src/adapters/tracing/tracing.js";
import type { Tracing } from "../../src/adapters/tracing/tracing.js";
import { MARKET_OPENED_TYPE } from "../../src/domain/consumed.js";
import { createLogger } from "../../src/logger.js";
import { RecordMarketEvent } from "../../src/usecases/record-market-event.js";
import type { RecordMarketEventUseCase } from "../../src/usecases/use-cases.js";
import { FakeNats } from "../support/fake-nats.js";
import { CREATOR, MARKET_1, RecordingLogger, SequentialIds, TENANT_A, TestClock } from "../support/fakes.js";
import { ownPorts } from "../support/ports.js";
import { startTraceStore } from "../support/traces.js";

// The trace of an event of another service, from the header of its message; a real client against a stand-in for the broker.

const TRACE = "0af7651916cd43dd8448eb211c80319c";
const PUBLISHER = "b7ad6b7169203331";
const TRACEPARENT = `00-${TRACE}-${PUBLISHER}-01`;
const SUBJECT = `chance.markets.MarketOpened.${TENANT_A}`;
const EVENT_ID = "018f3c1e-7a00-7000-8000-00000000e001";
const NOW = "2026-11-01T10:00:00.000Z";

const opened = {
  specversion: "1.0",
  id: EVENT_ID,
  source: "/chance/markets",
  type: MARKET_OPENED_TYPE,
  subject: MARKET_1,
  time: NOW,
  tenantid: TENANT_A,
  correlationid: "corr-1",
  data: { marketId: MARKET_1, question: "Will it snow?", closeTime: "2026-12-01T12:00:00Z", startingPrice: 0.5, fundingAmount: 30, creatorId: CREATOR, version: 1, openedAt: NOW },
};

vi.setConfig({ testTimeout: 40_000 });

let own: Awaited<ReturnType<typeof ownPorts>>;
let store: Awaited<ReturnType<typeof startTraceStore>>;
let tracing: Tracing;
let broker: FakeNats;
let consumer: JetStreamConsumer;
let lines: string[];
let handled: number;
let failure: Error | null;

beforeAll(async () => {
  own = await ownPorts();
});
afterAll(() => own.release());
beforeEach(async () => {
  store = await startTraceStore();
  tracing = await startTracing({ service: "trading", version: "test", endpoint: store.url, tenantOf: () => null, logger: new RecordingLogger() });
  broker = new FakeNats(own.ports[0] as number);
  broker.addStream("MARKETS");
  await broker.up();
  lines = [];
  handled = 0;
  failure = null;
  const logger = createLogger("info", { write: (line: string) => void lines.push(line) });
  const market = new RecordMarketEvent({ store: new MemoryStore(), clock: new TestClock(), ids: new SequentialIds(), logger });
  const record: RecordMarketEventUseCase = {
    execute: async (notice) => {
      if (failure !== null) throw failure;
      return market.execute(notice);
    },
  };
  consumer = new JetStreamConsumer({
    url: broker.url,
    spec: MARKETS_CONSUMER,
    handle: async (data, delivery) => {
      const result = await handleMarketMessage(data, record, logger, delivery);
      handled += 1;
      return result;
    },
    park: () => Promise.resolve(),
    logger,
  });
});
afterEach(async () => {
  await consumer.stop();
  await broker.down();
  await tracing.stop();
  await store.close();
});

/** Lets the consumer handle everything that was published, and gives the spans it made. */
async function spansOf(messages: number) {
  consumer.start();
  await vi.waitFor(() => expect(handled).toBe(messages), { timeout: 15_000, interval: 5 });
  await consumer.stop();
  await tracing.stop();
  return store.spans();
}

describe("the span of a consumed event", () => {
  it("hangs on the publisher's, and names the event", async () => {
    broker.publish("MARKETS", SUBJECT, JSON.stringify(opened), [["traceparent", TRACEPARENT]]);

    const spans = await spansOf(1);
    expect(spans).toEqual([
      {
        name: `process ${MARKET_OPENED_TYPE}`,
        kind: "consumer",
        traceId: TRACE,
        spanId: expect.any(String),
        parentSpanId: PUBLISHER,
        attributes: {
          "messaging.system": "nats",
          "messaging.operation.name": "process",
          "messaging.operation.type": "process",
          "messaging.destination.name": SUBJECT,
          "messaging.message.id": EVENT_ID,
        },
        failed: false,
      },
    ]);
    const line = lines.map((text) => JSON.parse(text) as Record<string, unknown>).find((fields) => fields["eventId"] === EVENT_ID);
    expect(line).toMatchObject({ trace_id: TRACE, span_id: spans[0]?.spanId });
  });

  it("says by its code, and not in its words, why an event is given back", async () => {
    failure = Object.assign(new Error("no row for ana@example.com"), { code: "40P01" });
    broker.publish("MARKETS", SUBJECT, JSON.stringify(opened), [["traceparent", TRACEPARENT]]);

    const [span] = await spansOf(1);
    expect(span).toMatchObject({ name: `process ${MARKET_OPENED_TYPE}`, failed: true, attributes: { "error.type": "40P01" } });
    expect(store.raw()).not.toContain("example.com");
  });

  it("is a failure for a message that is no usable event, and none for a type that trading does not act on", async () => {
    const { tenantid: _tenant, ...withoutTenant } = opened;
    for (const body of ["no JSON", JSON.stringify(withoutTenant), JSON.stringify({ ...opened, type: "si.chance.markets.MarketRenamed.v1" })]) {
      broker.publish("MARKETS", SUBJECT, body, [["traceparent", TRACEPARENT]]);
    }

    const spans = await spansOf(3);
    expect(spans.map(({ name, failed, attributes }) => [name, failed, attributes["error.type"]])).toEqual([
      ["process", true, "unusable_event"],
      ["process", true, "unusable_event"],
      ["process", false, undefined],
    ]);
    // The consumer tells the handlers which message it is, for the lines that ask for a person.
    const forPerson = lines.map((text) => JSON.parse(text) as Record<string, unknown>).filter((fields) => fields["needsPerson"] === true);
    expect(forPerson.map((fields) => [fields["streamSequence"], fields["subject"]])).toEqual([[1, SUBJECT], [2, SUBJECT]]);
  });

  it.each([
    ["no header", []],
    ["one that is no traceparent", [["traceparent", "00-ana@example.com-1-01"]]],
    ["two of them", [["traceparent", TRACEPARENT], ["traceparent", TRACEPARENT]]],
    // The client throws over such a name when the headers are read.
    ["a header whose name is not allowed", [["traceparent", TRACEPARENT], ["bad key", "x"]]],
  ] satisfies [string, [string, string][]][])("is not made for a message with %s, which is handled all the same", async (_case, headers) => {
    broker.publish("MARKETS", SUBJECT, JSON.stringify(opened), headers);

    expect(await spansOf(1)).toEqual([]);
    await vi.waitFor(() => expect(broker.acknowledgements).toEqual(["+ACK"]));
    // Made once: the consumer did not have to start again.
    expect(broker.creations).toBe(1);
  });
});
