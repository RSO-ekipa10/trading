import { createServer } from "node:net";
import type { Socket } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MARKETS_CONSUMER, PAYMENTS_CONSUMER, JetStreamConsumer } from "../../src/adapters/nats/jetstream-consumer.js";
import type { ConsumerSpec } from "../../src/adapters/nats/jetstream-consumer.js";
import { FakeNats } from "../support/fake-nats.js";
import { ownPorts } from "../support/ports.js";

// What readiness goes by, against a stand-in for the broker that can refuse; tests/integration has a real broker.

// How long these take is up to a busy machine; only a test that hangs gets this far.
const eventually = (expectations: () => void): Promise<void> => vi.waitFor(expectations, { timeout: 15_000, interval: 5 });
vi.setConfig({ testTimeout: 40_000 });

const NAME_IN_USE = { code: 400, err_code: 10_148, description: "consumer already exists" };

describe("the outcome of a consumer's attempts", () => {
  let own: Awaited<ReturnType<typeof ownPorts>>;
  let broker: FakeNats;
  let running: JetStreamConsumer[];
  let handled: string[];
  let inHand: Promise<void>;
  let warnings: string[];

  beforeAll(async () => {
    own = await ownPorts();
  });
  afterAll(() => own.release());
  beforeEach(() => {
    broker = new FakeNats(own.ports[0] as number);
    broker.addStream("MARKETS");
    running = [];
    handled = [];
    inHand = Promise.resolve();
    warnings = [];
  });
  afterEach(async () => {
    for (const consumer of running) await consumer.stop();
    await broker.down();
  });

  function consume(spec: ConsumerSpec = MARKETS_CONSUMER): JetStreamConsumer {
    const consumer = new JetStreamConsumer({
      url: broker.url,
      spec,
      handle: async (data) => {
        handled.push(new TextDecoder().decode(data));
        await inHand;
        return { kind: "ack" };
      },
      park: () => Promise.resolve(),
      logger: { info: () => undefined, warn: (_fields, message) => void warnings.push(message ?? ""), error: () => undefined },
      reconnectDelayMs: 5,
    });
    running.push(consumer);
    consumer.start();
    return consumer;
  }

  it("is a refusal until the broker takes it, and then it reads", async () => {
    broker.creationError = NAME_IN_USE;
    await broker.up();
    const consumer = consume();
    await eventually(() => expect(consumer.outcome).toBe("refused"));
    expect(consumer.stream).toBe("MARKETS");

    broker.creationError = null;
    broker.publish("MARKETS", "chance.markets.Event.1", "first");
    await eventually(() => expect(handled).toEqual(["first"]));
    expect(consumer.outcome).toBe("read");
  });

  it("is pending until the first attempt has ended, and no refusal when the broker is away or busy or the stream is missing", async () => {
    const early = consume();
    expect(early.outcome).toBe("pending");
    await eventually(() => expect(warnings.length).toBeGreaterThan(2));
    expect(early.outcome).toBe("failed");

    broker.creationError = { code: 503, err_code: 10_008, description: "JetStream system temporarily unavailable" };
    await broker.up();
    await eventually(() => expect(broker.creations).toBeGreaterThan(2));
    expect(early.outcome).toBe("failed");

    const withoutStream = consume(PAYMENTS_CONSUMER);
    await eventually(() => expect(warnings.filter((message) => message.includes("PAYMENTS stream does not exist yet")).length).toBeGreaterThan(2));
    expect(withoutStream.outcome).toBe("failed");
  });

  it("is a failure after three seconds when the broker takes the connection and says nothing", async () => {
    const sockets: Socket[] = [];
    const silent = createServer((socket) => void sockets.push(socket.on("error", () => undefined)));
    await new Promise<void>((resolve) => silent.listen(own.ports[0], "127.0.0.1", resolve));
    try {
      const consumer = consume();
      // The driver's own limit is 20 seconds.
      await eventually(() => expect(consumer.outcome).toBe("failed"));
      await consumer.stop();
    } finally {
      sockets.forEach((socket) => socket.destroy());
      await new Promise((resolve) => silent.close(resolve));
    }
  });

  it("takes no message from the broker while one is in hand", async () => {
    let finish = (): void => undefined;
    inHand = new Promise((resolve) => (finish = resolve));
    await broker.up();
    for (const body of ["first", "second", "third"]) broker.publish("MARKETS", "chance.markets.Event.1", body);
    consume();
    await eventually(() => expect(handled).toEqual(["first"]));
    // Long enough for a message that was asked for to arrive.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(broker.undelivered("MARKETS")).toEqual(["second", "third"]);

    finish();
    await eventually(() => expect(handled).toEqual(["first", "second", "third"]));
  });

  it("stays \"read\" once it has read, so that a broker that changes its mind takes no running Pod out", async () => {
    await broker.up();
    const consumer = consume();
    broker.publish("MARKETS", "chance.markets.Event.1", "first");
    await eventually(() => expect(handled).toEqual(["first"]));

    // Refused as a client, it connects anew and declares its consumer again.
    await broker.down();
    broker.refusing = true;
    broker.creationError = NAME_IN_USE;
    await broker.up();
    await eventually(() => expect(warnings.length).toBeGreaterThan(0));
    const before = broker.creations;
    broker.refusing = false;
    await eventually(() => expect(broker.creations).toBeGreaterThan(before + 2));
    expect(consumer.outcome).toBe("read");
  });
});
