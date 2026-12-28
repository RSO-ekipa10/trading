import { AckPolicy, DeliverPolicy, JetStreamApiCodes, JetStreamApiError, jetstream, jetstreamManager } from "@nats-io/jetstream";
import type { JetStreamClient, JetStreamManager } from "@nats-io/jetstream";
import { connect, nanos } from "@nats-io/transport-node";
import type { NatsConnection } from "@nats-io/transport-node";
import { GenericContainer, Wait } from "testcontainers";
import type { StartedTestContainer } from "testcontainers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import { JetStreamConsumer, MARKETS_CONSUMER, PAYMENTS_CONSUMER, TENANTS_CONSUMER } from "../../src/adapters/nats/jetstream-consumer.js";
import type { ConsumerSpec, JetStreamConsumerOptions } from "../../src/adapters/nats/jetstream-consumer.js";
import { handleMarketMessage, handlePaymentMessage, handleTenantMessage } from "../../src/adapters/nats/message-handlers.js";
import type { HandleResult } from "../../src/adapters/nats/message-handlers.js";
import { NatsEventPublisher, STREAM_NAME } from "../../src/adapters/nats/nats-event-publisher.js";
import { OutboxRelay } from "../../src/adapters/outbox/relay.js";
import { streamMaxAgeMs } from "../../src/adapters/retention.js";
import { DEPOSIT_SUCCEEDED_TYPE, MARKET_CLOSED_TYPE, WITHDRAWAL_FAILED_TYPE } from "../../src/domain/consumed.js";
import type { MarketEventNotice, PaymentEventNotice } from "../../src/domain/consumed.js";
import { EVENT_SOURCE, eventType, marketSubject, natsSubject } from "../../src/domain/events.js";
import type { CloudEvent } from "../../src/domain/events.js";
import { TENANT_CREATED_TYPE, TENANT_REACTIVATED_TYPE, TENANT_SUSPENDED_TYPE } from "../../src/domain/tenant.js";
import type { TenantCreatedNotice, TenantStatusNotice } from "../../src/domain/tenant.js";
import type { EventPublisher, ParkedEvent } from "../../src/usecases/ports.js";
import type { ChangeTenantStatusResult, MarketEventResult, PaymentEventResult, ProvisionTenantResult } from "../../src/usecases/use-cases.js";
import { MARKET_1, RecordingLogger, TENANT_A, TENANT_B, TRADER, TestClock } from "../support/fakes.js";
import { ownPorts } from "../support/ports.js";
import { CREDIT, createCore, trader } from "../usecases/core.js";

// Needs a Docker daemon (npm run test:integration). The adapters in src/adapters/nats are calls to the broker's stream
// and consumer API, so they run against a real NATS server with JetStream.

let broker: StartedTestContainer;
let url: string;
let nc: NatsConnection;
let jsm: JetStreamManager;
let js: JetStreamClient;

const MONITOR_PORT = 8222;

/** A broker with an empty disk, on the given port of this machine or on any. */
async function startBroker(port?: number): Promise<StartedTestContainer> {
  return new GenericContainer("nats:2.15.2-alpine")
    .withCommand(["-js", "-m", String(MONITOR_PORT)])
    .withExposedPorts(port === undefined ? 4222 : { container: 4222, host: port }, MONITOR_PORT)
    .withWaitStrategy(Wait.forLogMessage(/Server is ready/))
    .start();
}

beforeAll(async () => {
  broker = await startBroker();
  url = `nats://${broker.getHost()}:${String(broker.getMappedPort(4222))}`;
  nc = await connect({ servers: url, waitOnFirstConnect: true });
  jsm = await jetstreamManager(nc);
  js = jetstream(nc);
}, 180_000);

afterAll(async () => {
  await nc?.drain().catch(() => undefined);
  await broker?.stop();
});

async function until(condition: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("until: the condition did not hold in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** How many clients of that name the broker has. */
async function openConnections(name: string): Promise<number> {
  const answer = await fetch(`http://${broker.getHost()}:${String(broker.getMappedPort(MONITOR_PORT))}/connz`);
  const { connections } = (await answer.json()) as { connections: { name?: string }[] };
  return connections.filter((connection) => connection.name === name).length;
}

async function dropStream(name: string): Promise<void> {
  try {
    await jsm.streams.delete(name);
  } catch (error) {
    if (!(error instanceof JetStreamApiError && error.apiError().err_code === JetStreamApiCodes.StreamNotFound)) throw error;
  }
}

const eventId = (n: number): string => `018f3c1e-7a00-7000-8000-${String(n).padStart(12, "0")}`;
const send = (subject: string, body: unknown): Promise<unknown> => js.publish(subject, new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body)));

function fundedEvent(id: string, tenantId = TENANT_A): CloudEvent<unknown> {
  return {
    specversion: "1.0",
    id,
    source: EVENT_SOURCE,
    type: eventType("MarketFunded"),
    subject: marketSubject(MARKET_1),
    time: "2026-11-01T10:00:00.000Z",
    datacontenttype: "application/json",
    tenantid: tenantId,
    correlationid: "corr-1",
    causationid: "req-1",
    data: { marketId: MARKET_1, creatorId: "admin-1", amount: 500, fundedAt: "2026-11-01T10:00:00.000Z" },
  };
}

// Not the default of 30 days, so a test can tell that the configured value is the one that reaches the stream.
const MAX_AGE_MS = streamMaxAgeMs(45);

describe("NatsEventPublisher", () => {
  let publisher: NatsEventPublisher;
  const logger = new RecordingLogger();

  beforeEach(async () => {
    await dropStream(STREAM_NAME);
    publisher = new NatsEventPublisher(url, logger, MAX_AGE_MS);
  });
  afterEach(async () => {
    await publisher.close();
  });

  it("makes the stream TRADING on first use: its subjects, file storage, the configured max age and a size limit that refuses new messages", async () => {
    await publisher.publish(natsSubject("MarketFunded", TENANT_A), fundedEvent(eventId(1)), eventId(1));

    const { config } = await jsm.streams.info(STREAM_NAME);
    expect(config).toMatchObject({ name: "TRADING", subjects: ["chance.trading.>"], storage: "file", max_age: nanos(MAX_AGE_MS), max_bytes: 402_653_184, discard: "new" });
  });

  it("stores the event as JSON under its subject with the event id as message id, and drops a repeated id", async () => {
    const first = fundedEvent(eventId(2));
    await publisher.publish(natsSubject("MarketFunded", TENANT_A), first, eventId(2));
    await publisher.publish(natsSubject("MarketFunded", TENANT_A), first, eventId(2));
    await publisher.publish(natsSubject("MarketFunded", TENANT_B), fundedEvent(eventId(3), TENANT_B), eventId(3));

    expect((await jsm.streams.info(STREAM_NAME)).state.messages).toBe(2);
    const stored = await (await js.consumers.get(STREAM_NAME)).next({ expires: 3000 });
    expect(stored?.subject).toBe(`chance.trading.MarketFunded.${TENANT_A}`);
    expect(stored?.headers?.get("Nats-Msg-Id")).toBe(eventId(2));
    expect(stored?.json()).toEqual(first);
  });

  it("updates a stream that exists instead of failing, and connects again after close()", async () => {
    await jsm.streams.add({ name: STREAM_NAME, subjects: ["chance.trading.>"], max_age: nanos(1000) });

    await publisher.publish(natsSubject("MarketFunded", TENANT_A), fundedEvent(eventId(4)), eventId(4));
    expect((await jsm.streams.info(STREAM_NAME)).config).toMatchObject({ max_age: nanos(MAX_AGE_MS), max_bytes: 402_653_184, discard: "new" });

    await publisher.close();
    await publisher.publish(natsSubject("MarketFunded", TENANT_A), fundedEvent(eventId(5)), eventId(5));
    expect((await jsm.streams.info(STREAM_NAME)).state.messages).toBe(2);
  });

  it("brings the stream to the max age of each start, to the longest setting and back down", async () => {
    for (const [index, days] of [365, 7, 30].entries()) {
      const restarted = new NatsEventPublisher(url, logger, streamMaxAgeMs(days));
      await restarted.publish(natsSubject("MarketFunded", TENANT_A), fundedEvent(eventId(10 + index)), eventId(10 + index));

      expect((await jsm.streams.info(STREAM_NAME)).config.max_age, `${String(days)} days`).toBe(nanos(streamMaxAgeMs(days)));
      await restarted.close();
    }
  });

  it("makes the stream again after it vanished, at the publish after the one that found out", async () => {
    await publisher.publish(natsSubject("MarketFunded", TENANT_A), fundedEvent(eventId(20)), eventId(20));
    await jsm.streams.delete(STREAM_NAME);

    await expect(publisher.publish(natsSubject("MarketFunded", TENANT_A), fundedEvent(eventId(21)), eventId(21))).rejects.toThrow();
    await publisher.publish(natsSubject("MarketFunded", TENANT_A), fundedEvent(eventId(21)), eventId(21));

    expect((await jsm.streams.info(STREAM_NAME)).state.messages).toBe(1);
  });

  it("lets no late refusal of the old connection give up the new one", async () => {
    const attempt = (n: number): Promise<void> => publisher.publish(natsSubject("MarketFunded", TENANT_A), fundedEvent(eventId(n)), eventId(n));
    const old = await publisher.ready();
    await jsm.streams.delete(STREAM_NAME);
    // The first publish is refused by the broker, but learns of it only when the test lets it.
    const publish = old.js.publish.bind(old.js);
    let refused!: () => void;
    let release!: () => void;
    const wasRefused = new Promise<void>((resolve) => (refused = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    old.js.publish = async (...args) => {
      old.js.publish = publish;
      try {
        return await publish(...args);
      } catch (error) {
        refused();
        await released;
        throw error;
      }
    };
    const late = expect(attempt(30)).rejects.toMatchObject({ name: "JetStreamNotEnabled" });
    await wasRefused;
    await expect(attempt(31)).rejects.toThrow();
    await attempt(31);

    release();
    await late;
    await attempt(32);

    expect((await jsm.streams.info(STREAM_NAME)).state.messages).toBe(2);
    await until(async () => (await openConnections("trading")) === 1);
  });

  it("refuses a publish while the broker cannot be reached, so the row stays in the outbox", async () => {
    const lost = new NatsEventPublisher("nats://127.0.0.1:1", logger, MAX_AGE_MS);

    await expect(lost.publish(natsSubject("MarketFunded", TENANT_A), fundedEvent(eventId(6)), eventId(6))).rejects.toThrow();
  });
});

describe("OutboxRelay through NatsEventPublisher", () => {
  let publisher: NatsEventPublisher;

  beforeEach(async () => {
    await dropStream(STREAM_NAME);
    publisher = new NatsEventPublisher(url, new RecordingLogger(), MAX_AGE_MS);
  });
  afterEach(async () => {
    await publisher.close();
  });

  it("puts the events on the stream in the order they were written, one relay at a time, each once", async () => {
    const store = new MemoryStore();
    const clock = new TestClock();
    const ids = Array.from({ length: 30 }, (_, n) => eventId(100 + n));
    // The newest stamp is written first, so only the order of writing can produce the expected order on the stream.
    for (const [index, id] of ids.entries()) {
      await store.repositories.outbox.add({
        id,
        aggregateId: MARKET_1,
        subject: natsSubject("MarketFunded", TENANT_A),
        type: eventType("MarketFunded"),
        payload: fundedEvent(id),
        createdAt: new Date(clock.now().getTime() - index * 1000),
      });
    }
    let inFlight = 0;
    let overlap = 0;
    let calls = 0;
    const watched: EventPublisher = {
      publish: async (subject, event, messageId) => {
        calls += 1;
        inFlight += 1;
        overlap = Math.max(overlap, inFlight);
        try {
          await publisher.publish(subject, event, messageId);
        } finally {
          inFlight -= 1;
        }
      },
    };
    const options = { store, publisher: watched, clock, logger: new RecordingLogger(), pollMs: 5, batchSize: 4, streamMaxAgeMs: MAX_AGE_MS };
    const relays = [new OutboxRelay(options), new OutboxRelay(options), new OutboxRelay(options)];

    for (const relay of relays) relay.start();
    await until(() => store.snapshot().outbox.every((row) => row.publishedAt !== null));
    await Promise.all(relays.map((relay) => relay.stop()));

    expect(overlap).toBe(1);
    expect(calls).toBe(ids.length);
    const stream = await (await js.consumers.get(STREAM_NAME)).consume();
    const seen: string[] = [];
    for await (const message of stream) {
      seen.push(message.json<CloudEvent<unknown>>().id);
      if (seen.length === ids.length) stream.stop();
    }
    expect(seen).toEqual(ids);
  });

  it("keeps a row, with its attempt counted, while the broker cannot be reached, and sends it once the broker answers", async () => {
    const store = new MemoryStore();
    const clock = new TestClock();
    await store.repositories.outbox.add({ id: eventId(200), aggregateId: MARKET_1, subject: natsSubject("MarketFunded", TENANT_A), type: eventType("MarketFunded"), payload: fundedEvent(eventId(200)), createdAt: clock.now() });
    const lost = new NatsEventPublisher("nats://127.0.0.1:1", new RecordingLogger(), MAX_AGE_MS);
    const logger = new RecordingLogger();

    expect(await new OutboxRelay({ store, publisher: lost, clock, logger, pollMs: 5, streamMaxAgeMs: MAX_AGE_MS }).runOnce()).toEqual({ published: 0, failed: true });
    expect(store.snapshot().outbox[0]).toMatchObject({ publishedAt: null, attempts: 1 });
    expect(logger.messages("warn")).toEqual(["Publishing an event failed"]);

    expect(await new OutboxRelay({ store, publisher, clock, logger, pollMs: 5, streamMaxAgeMs: MAX_AGE_MS }).runOnce()).toEqual({ published: 1, failed: false });
    expect((await jsm.streams.info(STREAM_NAME)).state.messages).toBe(1);
  });
});

describe("OutboxRelay and a full stream", () => {
  it("keeps the event as unsent, however often it is refused, and sends it once there is room", async () => {
    await dropStream(STREAM_NAME);
    const store = new MemoryStore();
    const clock = new TestClock();
    const publisher = new NatsEventPublisher(url, new RecordingLogger(), MAX_AGE_MS);
    const relay = new OutboxRelay({ store, publisher, clock, logger: new RecordingLogger(), pollMs: 5, streamMaxAgeMs: MAX_AGE_MS });
    try {
      await publisher.ready();
      await jsm.streams.update(STREAM_NAME, { max_bytes: 1000 });
      for (const id of [eventId(210), eventId(211)]) {
        await store.repositories.outbox.add({ id, aggregateId: MARKET_1, subject: natsSubject("MarketFunded", TENANT_A), type: eventType("MarketFunded"), payload: fundedEvent(id), createdAt: clock.now() });
      }

      expect(await relay.runOnce()).toEqual({ published: 1, failed: true });
      // More often than the deliveries after which a consumed event is parked.
      for (let n = 0; n < 24; n += 1) expect(await relay.runOnce()).toEqual({ published: 0, failed: true });
      const waiting = store.snapshot().outbox.find((row) => row.id === eventId(211));
      expect(waiting).toMatchObject({ publishedAt: null, attempts: 25, lastError: "maximum bytes exceeded" });

      await jsm.streams.purge(STREAM_NAME);
      expect(await relay.runOnce()).toEqual({ published: 1, failed: false });
    } finally {
      await publisher.close();
    }
  });
});

/** Answers nak for the first `failures` bodies that start with `failPrefix`, like a use case that cannot commit. */
class ScriptedHandler {
  failures = 0;
  failPrefix = "";
  busy = false;
  readonly bodies: string[] = [];

  readonly handle = (data: Uint8Array): Promise<HandleResult> => {
    const body = new TextDecoder().decode(data);
    this.bodies.push(body);
    const refuse = this.failures > 0 && body.startsWith(this.failPrefix);
    if (refuse) this.failures -= 1;
    return Promise.resolve(refuse ? { kind: "nak", reason: "database is down", busy: this.busy } : { kind: "ack" });
  };
}

const ALL_SPECS = [TENANTS_CONSUMER, MARKETS_CONSUMER, PAYMENTS_CONSUMER];

describe("JetStreamConsumer", () => {
  let handler: ScriptedHandler;
  let logger: RecordingLogger;
  let parked: ParkedEvent[];
  let parkFailures: number;
  let running: JetStreamConsumer[];

  const park = (event: ParkedEvent): Promise<void> => {
    if (parkFailures-- > 0) return Promise.reject(new Error("database is down"));
    parked.push(event);
    return Promise.resolve();
  };
  const run = (spec: ConsumerSpec, extra: Partial<JetStreamConsumerOptions> = {}): JetStreamConsumer => {
    const consumer = new JetStreamConsumer({ logger, url, spec, handle: handler.handle, park, nakDelayMs: 50, reconnectDelayMs: 50, ...extra });
    running.push(consumer);
    consumer.start();
    return consumer;
  };
  const makeStream = (spec: ConsumerSpec, subject: string) => jsm.streams.add({ name: spec.stream, subjects: [subject] });
  const stored = (spec: ConsumerSpec) => jsm.consumers.info(spec.stream, spec.durable);
  const drained = (spec: ConsumerSpec) => async (): Promise<boolean> => {
    const { num_ack_pending: pendingAck, num_pending: pending } = await stored(spec);
    return pendingAck === 0 && pending === 0;
  };

  beforeEach(async () => {
    for (const spec of ALL_SPECS) await dropStream(spec.stream);
    handler = new ScriptedHandler();
    logger = new RecordingLogger();
    parked = [];
    parkFailures = 0;
    running = [];
  });
  afterEach(async () => {
    await Promise.all(running.map((consumer) => consumer.stop()));
  });

  it("names the streams, the durable and the filters as the other services publish them", () => {
    const byStream = Object.fromEntries(ALL_SPECS.map((spec) => [spec.stream, spec]));
    expect(Object.keys(byStream)).toEqual(["TENANTS", "MARKETS", "PAYMENTS"]);
    for (const spec of ALL_SPECS) expect(spec).toMatchObject({ durable: "trading", maxAckPending: 10 });
    expect(byStream["TENANTS"]).toMatchObject({
      consumer: "tenant-created",
      filterSubjects: ["chance.tenants.TenantCreated.*", "chance.tenants.TenantSuspended.*", "chance.tenants.TenantReactivated.*"],
    });
    expect(byStream["MARKETS"]).toMatchObject({ consumer: "market-events", filterSubjects: ["chance.markets.>"] });
    expect(byStream["PAYMENTS"]).toMatchObject({
      consumer: "payment-events",
      filterSubjects: ["chance.payments.DepositSucceeded.*", "chance.payments.WithdrawalFailed.*"],
    });
  });

  it.each([
    [TENANTS_CONSUMER, "chance.tenants.>"],
    [MARKETS_CONSUMER, "chance.markets.>"],
    [PAYMENTS_CONSUMER, "chance.payments.>"],
  ])("makes the durable pull consumer of case %#: explicit acks, from the first message, 30 s to ack, 10 pending, no delivery limit", async (spec, subject) => {
    await makeStream(spec, subject);

    run(spec);
    await until(async () => (await stored(spec).catch(() => null)) !== null);

    const { config } = await stored(spec);
    expect(config).toMatchObject({ durable_name: "trading", ack_policy: AckPolicy.Explicit, deliver_policy: DeliverPolicy.All, ack_wait: nanos(30_000), max_ack_pending: 10, max_deliver: -1 });
    expect([...(config.filter_subjects ?? [config.filter_subject])].sort()).toEqual([...spec.filterSubjects].sort());
  });

  it("brings a consumer with another configuration to the spec, from one filter to two", async () => {
    await makeStream(PAYMENTS_CONSUMER, "chance.payments.>");
    await jsm.consumers.add(PAYMENTS_CONSUMER.stream, {
      durable_name: PAYMENTS_CONSUMER.durable,
      ack_policy: AckPolicy.Explicit,
      deliver_policy: DeliverPolicy.All,
      filter_subject: "chance.payments.DepositSucceeded.*",
      ack_wait: nanos(5000),
      max_ack_pending: 100,
    });

    run(PAYMENTS_CONSUMER, { ackWaitMs: 20_000 });
    await until(async () => (await stored(PAYMENTS_CONSUMER)).config.max_ack_pending === 10);

    const { config } = await stored(PAYMENTS_CONSUMER);
    expect(config).toMatchObject({ ack_wait: nanos(20_000), max_ack_pending: 10 });
    expect([...(config.filter_subjects ?? [])].sort()).toEqual([...PAYMENTS_CONSUMER.filterSubjects].sort());
    expect(config.filter_subject).toBeUndefined();
  });

  it("brings the TENANTS consumer of an earlier version, which reads TenantCreated only, to the three filters, and then receives the status events", async () => {
    await makeStream(TENANTS_CONSUMER, "chance.tenants.>");
    await jsm.consumers.add(TENANTS_CONSUMER.stream, {
      durable_name: TENANTS_CONSUMER.durable,
      ack_policy: AckPolicy.Explicit,
      deliver_policy: DeliverPolicy.All,
      filter_subject: "chance.tenants.TenantCreated.*",
      ack_wait: nanos(30_000),
      max_ack_pending: 10,
    });

    run(TENANTS_CONSUMER);
    await until(async () => (await stored(TENANTS_CONSUMER)).config.filter_subjects?.length === 3);
    await until(drained(TENANTS_CONSUMER));
    expect((await stored(TENANTS_CONSUMER)).config.filter_subject).toBeUndefined();

    await send(`chance.tenants.TenantSuspended.${TENANT_A}`, "suspended");
    await send(`chance.tenants.MemberJoined.${TENANT_A}`, "not ours");
    await send(`chance.tenants.TenantReactivated.${TENANT_A}`, "reactivated");
    await until(() => handler.bodies.length === 2);
    await until(drained(TENANTS_CONSUMER));

    expect(handler.bodies).toEqual(["suspended", "reactivated"]);
  });

  it("hands over only the subjects of its filter, in order, starting with the first message of the stream", async () => {
    await makeStream(PAYMENTS_CONSUMER, "chance.payments.>");
    await send(`chance.payments.DepositSucceeded.${TENANT_A}`, "first");
    await send(`chance.payments.DepositFailed.${TENANT_A}`, "not ours");
    await send(`chance.payments.WithdrawalFailed.${TENANT_A}`, "second");

    run(PAYMENTS_CONSUMER);
    await until(() => handler.bodies.length === 2);
    await until(drained(PAYMENTS_CONSUMER));

    expect(handler.bodies).toEqual(["first", "second"]);
    expect((await stored(PAYMENTS_CONSUMER)).ack_floor.stream_seq).toBe(3);
  });

  it("is given the message again after a nak, and stops when the handler works", async () => {
    await makeStream(MARKETS_CONSUMER, "chance.markets.>");
    handler.failures = 2;
    await send(`chance.markets.MarketClosed.${TENANT_A}`, "event");

    run(MARKETS_CONSUMER);
    await until(() => handler.bodies.length === 3);
    await until(drained(MARKETS_CONSUMER));

    expect(handler.bodies).toEqual(["event", "event", "event"]);
    expect(parked).toEqual([]);
  });

  it("parks a message after parkAfter failed deliveries and acknowledges it, while the next message is not held back", async () => {
    await makeStream(MARKETS_CONSUMER, "chance.markets.>");
    handler.failures = 3;
    handler.failPrefix = '{"stuck';
    await send(`chance.markets.MarketClosed.${TENANT_A}`, '{"stuck":true}');
    await send(`chance.markets.MarketClosed.${TENANT_B}`, "next");

    run(MARKETS_CONSUMER, { parkAfter: 3 });
    await until(() => parked.length === 1);
    await until(() => handler.bodies.includes("next"));
    await until(drained(MARKETS_CONSUMER));

    expect(handler.bodies.filter((body) => body !== "next")).toEqual(Array(3).fill('{"stuck":true}'));
    expect(handler.bodies.indexOf("next")).toBeLessThan(handler.bodies.lastIndexOf('{"stuck":true}'));
    expect(parked).toEqual([
      { consumer: "market-events", streamSequence: 1, subject: `chance.markets.MarketClosed.${TENANT_A}`, payload: '{"stuck":true}', reason: "database is down", deliveries: 3, parkedAt: expect.any(Date) as Date },
    ]);
    expect((await stored(MARKETS_CONSUMER)).ack_floor.stream_seq).toBe(2);
  });

  it("never parks a message that met a busy service: it comes again past parkAfter until it passes", async () => {
    await makeStream(PAYMENTS_CONSUMER, "chance.payments.>");
    handler.failures = 6;
    handler.busy = true;
    await send(`chance.payments.DepositSucceeded.${TENANT_A}`, "deposit");

    run(PAYMENTS_CONSUMER, { parkAfter: 2 });
    await until(() => handler.bodies.length === 7);
    await until(drained(PAYMENTS_CONSUMER));

    expect(handler.bodies).toEqual(Array(7).fill("deposit"));
    expect(parked).toEqual([]);
  });

  it("keeps the message on the broker while parking fails, and parks it when the database is back", async () => {
    await makeStream(MARKETS_CONSUMER, "chance.markets.>");
    handler.failures = 100;
    parkFailures = 2;
    await send(`chance.markets.MarketClosed.${TENANT_A}`, "stuck");

    run(MARKETS_CONSUMER, { parkAfter: 2 });
    await until(() => parked.length === 1);
    await until(drained(MARKETS_CONSUMER));

    expect(parked[0]?.deliveries).toBeGreaterThanOrEqual(4);
    expect(logger.messages("error").filter((message) => message === "An event could not be parked; it will be delivered again")).toHaveLength(2);
  });

  it("keeps its place across a restart: what it acknowledged is not handled again", async () => {
    await makeStream(TENANTS_CONSUMER, "chance.tenants.>");
    await send(`chance.tenants.TenantCreated.${TENANT_A}`, "one");
    const first = run(TENANTS_CONSUMER);
    await until(() => handler.bodies.length === 1);
    await until(drained(TENANTS_CONSUMER));
    await first.stop();

    await send(`chance.tenants.TenantCreated.${TENANT_B}`, "two");
    run(TENANTS_CONSUMER);
    await until(() => handler.bodies.length === 2);
    await until(drained(TENANTS_CONSUMER));

    expect(handler.bodies).toEqual(["one", "two"]);
  });

  it("starts without its stream, says so, and takes the events once the stream exists", async () => {
    run(PAYMENTS_CONSUMER);
    await until(() => logger.messages("warn").includes("The PAYMENTS stream does not exist yet; trying again"));
    expect(handler.bodies).toEqual([]);

    await makeStream(PAYMENTS_CONSUMER, "chance.payments.>");
    await send(`chance.payments.DepositSucceeded.${TENANT_A}`, "late");
    await until(() => handler.bodies.length === 1);

    expect(handler.bodies).toEqual(["late"]);
  });

  it("goes on after its stream was deleted and made again while it ran", async () => {
    await makeStream(MARKETS_CONSUMER, "chance.markets.>");
    await send(`chance.markets.MarketClosed.${TENANT_A}`, "before");
    run(MARKETS_CONSUMER);
    await until(() => handler.bodies.length === 1);
    await until(drained(MARKETS_CONSUMER));

    await jsm.streams.delete(MARKETS_CONSUMER.stream);
    await makeStream(MARKETS_CONSUMER, "chance.markets.>");
    await send(`chance.markets.MarketClosed.${TENANT_B}`, "after");
    await until(() => handler.bodies.length === 2);

    expect(handler.bodies).toEqual(["before", "after"]);
  });
});

describe("a broker that comes back empty", () => {
  it("gets the events of the outbox and delivers those of the other services, with no restart of the service", async () => {
    const { ports, release } = await ownPorts();
    const [port = 0] = ports;
    const address = `nats://127.0.0.1:${String(port)}`;
    const store = new MemoryStore();
    const clock = new TestClock();
    const logger = new RecordingLogger();
    const publisher = new NatsEventPublisher(address, logger, MAX_AGE_MS);
    const relay = new OutboxRelay({ store, publisher, clock, logger, pollMs: 20, maxBackoffMs: 200, streamMaxAgeMs: MAX_AGE_MS });
    const handler = new ScriptedHandler();
    const consumer = new JetStreamConsumer({ logger, url: address, spec: MARKETS_CONSUMER, handle: handler.handle, park: () => Promise.reject(new Error("not expected")), reconnectDelayMs: 50 });
    const written = (id: string) => store.repositories.outbox.add({ id, aggregateId: MARKET_1, subject: natsSubject("MarketFunded", TENANT_A), type: eventType("MarketFunded"), payload: fundedEvent(id), createdAt: clock.now() });
    const allSent = (): boolean => store.snapshot().outbox.every((row) => row.publishedAt !== null);
    /** What the markets service does with its own stream. The port may open a moment after the broker says it is ready. */
    const announce = async (body: string): Promise<void> => {
      const markets = await connect({ servers: address, waitOnFirstConnect: true });
      await (await jetstreamManager(markets)).streams.add({ name: "MARKETS", subjects: ["chance.markets.>"] });
      await jetstream(markets).publish(`chance.markets.MarketClosed.${TENANT_A}`, new TextEncoder().encode(body));
      await markets.close();
    };

    let own = await startBroker(port);
    try {
      relay.start();
      consumer.start();
      await written(eventId(300));
      await announce("before");
      await until(() => allSent() && handler.bodies.length === 1);

      await own.stop();
      own = await startBroker(port);
      await written(eventId(301));
      await announce("after");
      await until(() => allSent() && handler.bodies.length === 2, 60_000);

      expect(handler.bodies).toEqual(["before", "after"]);
    } finally {
      await Promise.all([consumer.stop(), relay.stop()]);
      await publisher.close();
      await own.stop();
      await release();
    }
  }, 120_000);
});

/** The real handlers on the real consumers, wired as main.ts wires them. */
describe("the message handlers on the consumers", () => {
  let logger: RecordingLogger;
  let running: JetStreamConsumer[];

  beforeEach(async () => {
    for (const spec of ALL_SPECS) await dropStream(spec.stream);
    logger = new RecordingLogger();
    running = [];
  });
  afterEach(async () => {
    await Promise.all(running.map((consumer) => consumer.stop()));
  });

  const wire = (spec: ConsumerSpec, handle: (data: Uint8Array) => Promise<HandleResult>): void => {
    const consumer = new JetStreamConsumer({ url, spec, handle, park: () => Promise.resolve(), logger, nakDelayMs: 50, reconnectDelayMs: 50 });
    running.push(consumer);
    consumer.start();
  };
  const cloudEvent = (type: string, id: number, tenantId: string, data: Record<string, unknown>): Record<string, unknown> => ({
    ...{ specversion: "1.0", source: "/chance/test", datacontenttype: "application/json", causationid: "req-1" },
    ...{ id: eventId(id), type, tenantid: tenantId, correlationid: `corr-${String(id)}`, time: "2026-11-01T10:00:00.000Z" },
    data,
  });
  const ackFloor = async (stream: string): Promise<number> => (await jsm.consumers.info(stream, "trading")).ack_floor.stream_seq;

  it("change nothing when a consumer that vanished under a message is made again and reads the whole stream once more", async () => {
    await jsm.streams.add({ name: "PAYMENTS", subjects: ["chance.payments.>"] });
    const core = await createCore();
    const results: PaymentEventResult[] = [];
    const record = {
      execute: async (notice: PaymentEventNotice): Promise<PaymentEventResult> => {
        const result = await core.useCases.recordPaymentEvent.execute(notice);
        // Gone before the next message is asked for, so nobody answers that request.
        if (results.push(result) === 1) await jsm.consumers.delete("PAYMENTS", "trading");
        return result;
      },
    };
    wire(PAYMENTS_CONSUMER, (data) => handlePaymentMessage(data, record, logger));
    await send(`chance.payments.DepositSucceeded.${TENANT_A}`, cloudEvent(DEPOSIT_SUCCEEDED_TYPE, 60, TENANT_A, { depositId: eventId(61), userId: TRADER, amount: 25, currency: "EUR", succeededAt: "2026-11-01T10:00:00.000Z" }));
    await until(() => results.length === 2);

    expect(results).toEqual(["credited", "duplicate"]);
    expect((await core.useCases.getPortfolio.execute({ actor: trader() })).balanceMicro).toBe(25 * CREDIT);
  });

  it("hand TenantCreated to the provisioning use case", async () => {
    await jsm.streams.add({ name: "TENANTS", subjects: ["chance.tenants.>"] });
    const notices: TenantCreatedNotice[] = [];
    const provision = {
      execute: (notice: TenantCreatedNotice): Promise<ProvisionTenantResult> => {
        notices.push(notice);
        return Promise.resolve("provisioned");
      },
    };
    wire(TENANTS_CONSUMER, (data) => handleTenantMessage(data, { provision, changeStatus: { execute: () => Promise.reject(new Error("not expected")) } }, logger));
    await send(`chance.tenants.TenantCreated.${TENANT_A}`, cloudEvent(TENANT_CREATED_TYPE, 1, TENANT_A, { tenantId: TENANT_A, slug: "acme" }));

    await until(() => notices.length === 1);
    expect(notices[0]).toEqual({ eventId: eventId(1), eventType: TENANT_CREATED_TYPE, tenantId: TENANT_A, correlationId: "corr-1" });
  });

  it("hand TenantSuspended and TenantReactivated to the status use case, in order with TenantCreated, and acknowledge another type of the stream without it", async () => {
    await jsm.streams.add({ name: "TENANTS", subjects: ["chance.tenants.>"] });
    const created: TenantCreatedNotice[] = [];
    const statuses: TenantStatusNotice[] = [];
    const useCases = {
      provision: {
        execute: (notice: TenantCreatedNotice): Promise<ProvisionTenantResult> => {
          created.push(notice);
          return Promise.resolve("provisioned");
        },
      },
      changeStatus: {
        execute: (notice: TenantStatusNotice): Promise<ChangeTenantStatusResult> => {
          statuses.push(notice);
          return Promise.resolve("applied");
        },
      },
    };
    wire(TENANTS_CONSUMER, (data) => handleTenantMessage(data, useCases, logger));
    await send(`chance.tenants.TenantCreated.${TENANT_A}`, cloudEvent(TENANT_CREATED_TYPE, 1, TENANT_A, { tenantId: TENANT_A, slug: "acme" }));
    await send(`chance.tenants.TenantSuspended.${TENANT_A}`, cloudEvent(TENANT_SUSPENDED_TYPE, 2, TENANT_A, { tenantId: TENANT_A, reason: "spam", statusVersion: 1 }));
    await send(`chance.tenants.MemberJoined.${TENANT_A}`, cloudEvent("si.chance.tenants.MemberJoined.v1", 3, TENANT_A, { userId: "u-1" }));
    await send(`chance.tenants.TenantReactivated.${TENANT_A}`, cloudEvent(TENANT_REACTIVATED_TYPE, 4, TENANT_A, { tenantId: TENANT_A, statusVersion: 2 }));

    await until(() => statuses.length === 2);
    await until(async () => (await ackFloor("TENANTS")) === 4);
    expect(created).toHaveLength(1);
    expect(statuses).toEqual([
      { eventId: eventId(2), eventType: TENANT_SUSPENDED_TYPE, tenantId: TENANT_A, correlationId: "corr-2", status: "suspended", statusVersion: 1 },
      { eventId: eventId(4), eventType: TENANT_REACTIVATED_TYPE, tenantId: TENANT_A, correlationId: "corr-4", status: "active", statusVersion: 2 },
    ]);
  });

  it("hand market events to their use case and acknowledge another type of the wide filter without it", async () => {
    await jsm.streams.add({ name: "MARKETS", subjects: ["chance.markets.>"] });
    const notices: MarketEventNotice[] = [];
    const record = {
      execute: (notice: MarketEventNotice): Promise<MarketEventResult> => {
        notices.push(notice);
        return Promise.resolve("applied");
      },
    };
    wire(MARKETS_CONSUMER, (data) => handleMarketMessage(data, record, logger));
    await send(`chance.markets.MarketCreated.${TENANT_A}`, cloudEvent("si.chance.markets.MarketCreated.v1", 2, TENANT_A, { marketId: MARKET_1 }));
    await send(`chance.markets.MarketClosed.${TENANT_A}`, cloudEvent(MARKET_CLOSED_TYPE, 3, TENANT_A, { marketId: MARKET_1, version: 3, closedAt: "2026-12-01T10:00:00.000Z", closedBy: "admin-1" }));

    await until(() => notices.length === 1);
    await until(async () => (await ackFloor("MARKETS")) === 2);
    expect(notices[0]).toMatchObject({ kind: "market_closed", eventId: eventId(3), tenantId: TENANT_A, facts: { marketId: MARKET_1, version: 3 } });
  });

  it("hand payment events to their use case and acknowledge a refund that has no debit", async () => {
    await jsm.streams.add({ name: "PAYMENTS", subjects: ["chance.payments.>"] });
    const notices: PaymentEventNotice[] = [];
    const record = {
      execute: (notice: PaymentEventNotice): Promise<PaymentEventResult> => {
        notices.push(notice);
        return Promise.resolve(notice.kind === "withdrawal_failed" ? "no_debit" : "credited");
      },
    };
    wire(PAYMENTS_CONSUMER, (data) => handlePaymentMessage(data, record, logger));
    await send(`chance.payments.DepositSucceeded.${TENANT_B}`, cloudEvent(DEPOSIT_SUCCEEDED_TYPE, 4, TENANT_B, { depositId: eventId(40), userId: "trader-1", amount: 700 }));
    await send(`chance.payments.WithdrawalFailed.${TENANT_B}`, cloudEvent(WITHDRAWAL_FAILED_TYPE, 5, TENANT_B, { withdrawalId: eventId(50), userId: "trader-1", amount: 300, reason: "provider_error" }));

    await until(() => notices.length === 2);
    await until(async () => (await ackFloor("PAYMENTS")) === 2);
    expect(notices.map((notice) => notice.kind)).toEqual(["deposit_succeeded", "withdrawal_failed"]);
  });

  it("share the events of one durable between two instances and credit every deposit once", async () => {
    await jsm.streams.add({ name: "PAYMENTS", subjects: ["chance.payments.>"] });
    const core = await createCore();
    const instances = [new Array<string>(), new Array<string>()] as const;
    for (const handled of instances) {
      wire(PAYMENTS_CONSUMER, async (data) => {
        // Every event takes a while, so that the other instance gets some too.
        await new Promise((resolve) => setTimeout(resolve, 20));
        const result = await handlePaymentMessage(data, core.useCases.recordPaymentEvent, logger);
        handled.push((JSON.parse(new TextDecoder().decode(data)) as { id: string }).id);
        return result;
      });
    }
    // Both ask before there is anything, so the broker has two to hand the messages to.
    await until(async () => ((await jsm.consumers.info("PAYMENTS", "trading").catch(() => null))?.num_waiting ?? 0) >= 2);

    const deposits = Array.from({ length: 20 }, (_, n) => 100 + n);
    const deposit = (n: number): Promise<unknown> =>
      send(`chance.payments.DepositSucceeded.${TENANT_A}`, cloudEvent(DEPOSIT_SUCCEEDED_TYPE, n, TENANT_A, { depositId: eventId(1000 + n), userId: TRADER, amount: 7 }));
    for (const n of deposits) await deposit(n);
    // One of them twice in a row, so that both instances can have it in hand.
    await deposit(110);
    await until(async () => (await ackFloor("PAYMENTS")) === 21);

    expect([...instances[0], ...instances[1]].sort()).toEqual([...deposits, 110].sort().map(eventId));
    for (const handled of instances) expect(handled.length).toBeGreaterThan(0);
    expect((await core.useCases.getPortfolio.execute({ actor: trader() })).balanceMicro).toBe(20 * 7 * CREDIT);
  });
});
