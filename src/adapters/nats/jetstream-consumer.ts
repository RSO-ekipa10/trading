import { AckPolicy, DeliverPolicy, JetStreamApiCodes, JetStreamApiError, jetstream, jetstreamManager } from "@nats-io/jetstream";
import type { ConsumerConfig, ConsumerMessages, JetStreamManager, JsMsg } from "@nats-io/jetstream";
import { connect, nanos } from "@nats-io/transport-node";
import type { NatsConnection } from "@nats-io/transport-node";
import type { Logger, ParkedEvent } from "../../usecases/ports.js";
import { CONSUMER_MAX_ACK_PENDING, MARKET_EVENTS_CONSUMER, PARK_AFTER_DELIVERIES, PAYMENT_EVENTS_CONSUMER, TENANT_CREATED_CONSUMER } from "../../usecases/support.js";
import { processInTrace } from "../tracing/consumed.js";
import { settleMessage } from "./message-handlers.js";
import type { Delivery, HandleResult } from "./message-handlers.js";

/** How long one attempt waits for a broker that takes the connection and says nothing. The Pod gets ready only after it. */
const CONNECTION_WAIT_MS = 3000;

/** One durable consumer of another service's stream. */
export interface ConsumerSpec {
  /** Its name in the parked events, and in shared.inbox for the event it is named after. */
  consumer: string;
  /** TENANTS, MARKETS or PAYMENTS. */
  stream: string;
  filterSubjects: string[];
  /** The broker keeps this consumer's position under this name, across restarts. */
  durable: string;
  maxAckPending: number;
}

/**
 * The trace that a message names; none when it names two. The client reads the headers only when they are asked for, and
 * throws over a name that none may have: an error here would end the loop, and the message would come again for ever.
 */
function traceparentOf(message: JsMsg): string | null {
  try {
    const [traceparent = null, ...more] = message.headers?.values("traceparent") ?? [];
    return more.length === 0 ? traceparent : null;
  } catch {
    return null;
  }
}

/** Every stream's consumer is called the same; the stream already says whose events they are. */
const DURABLE_NAME = "trading";

const specFor = (stream: string, consumer: string, ...filterSubjects: string[]): ConsumerSpec => ({
  stream,
  consumer,
  filterSubjects,
  durable: DURABLE_NAME,
  maxAckPending: CONSUMER_MAX_ACK_PENDING,
});

// Durable pull consumers with explicit acks, delivering everything the stream still holds (an event from before trading
// existed is not missed while the stream keeps it), and no limit on deliveries: the broker never drops an event, and
// parking is what gets a stuck one out of the way.
export const TENANTS_CONSUMER = specFor(
  "TENANTS",
  TENANT_CREATED_CONSUMER,
  "chance.tenants.TenantCreated.*",
  "chance.tenants.TenantSuspended.*",
  "chance.tenants.TenantReactivated.*",
);

/** The whole stream: the version guards make the events independent of order, and other types are acknowledged. */
export const MARKETS_CONSUMER = specFor("MARKETS", MARKET_EVENTS_CONSUMER, "chance.markets.>");

export const PAYMENTS_CONSUMER = specFor("PAYMENTS", PAYMENT_EVENTS_CONSUMER, "chance.payments.DepositSucceeded.*", "chance.payments.WithdrawalFailed.*");

export interface JetStreamConsumerOptions {
  logger: Logger;
  url: string;
  spec: ConsumerSpec;
  /** Applies one message body; "ack" only after the use case committed. */
  handle: (data: Uint8Array, delivery: Delivery) => Promise<HandleResult>;
  /** Stores a message that was delivered `parkAfter` times without success. */
  park: (event: ParkedEvent) => Promise<void>;
  /** Default PARK_AFTER_DELIVERIES. */
  parkAfter?: number;
  /** How long the broker waits for an ack before it delivers again. Default 30 s. */
  ackWaitMs?: number;
  /** Delay of the next delivery after an error. Default 5 s. */
  nakDelayMs?: number;
  /** Wait before connecting again after a failure, or while the stream does not exist yet. Default 5 s. */
  reconnectDelayMs?: number;
}

/**
 * How the attempts since the start went. Until the first one has ended in some way it is "pending". Then "read" once it
 * has begun to read, whatever comes later; "refused" when the broker does not take the consumer, a fault of this version,
 * which must not take the place of one that reads; and "failed" for the rest, such as a broker that is away.
 */
export type ConsumerOutcome = "pending" | "read" | "refused" | "failed";

const apiCodeOf = (error: unknown): number | null => (error instanceof JetStreamApiError ? error.apiError().err_code : null);

const streamMissing = (error: unknown): boolean => apiCodeOf(error) === JetStreamApiCodes.StreamNotFound;

/** The broker is there and does not take what this version asks for. With a 5xx it is only busy or still starting. */
const isRefusal = (error: unknown): boolean => error instanceof JetStreamApiError && !streamMissing(error) && error.apiError().code < 500;

/**
 * A durable pull consumer of a stream of another service. The consumer is created, or brought to the spec, on every
 * connect, as the publisher does for its own stream.
 *
 * The service starts and serves without it: a stream that is not there yet (its owner may start later), a refused
 * connection or a failed consumer is logged and tried again after `reconnectDelayMs`. Messages are handled one at a
 * time, in order, and acknowledged only when the handler says so; stop() finishes the message in hand.
 */
export class JetStreamConsumer {
  private nc: NatsConnection | null = null;
  private loop: Promise<void> | null = null;
  private stopping = false;
  private messages: ConsumerMessages | null = null;
  private wakeUp: (() => void) | null = null;
  /** Failures in a row since the last time consuming began. */
  private failures = 0;
  private latestOutcome: ConsumerOutcome = "pending";

  constructor(private readonly options: JetStreamConsumerOptions) {}

  /** The stream it reads, which tells it from the others: all durables have the same name. */
  get stream(): string {
    return this.options.spec.stream;
  }

  get outcome(): ConsumerOutcome {
    return this.latestOutcome;
  }

  /** Returns at once and never throws. */
  start(): void {
    if (this.loop) return;
    this.stopping = false;
    this.loop = this.keepConsuming();
  }

  /** Waits for the message in progress, then closes the connection. */
  async stop(): Promise<void> {
    this.stopping = true;
    this.wakeUp?.();
    this.messages?.stop();
    await this.loop;
    this.loop = null;
    const { nc } = this;
    this.nc = null;
    if (nc && !nc.isClosed()) await nc.drain().catch(() => undefined);
  }

  private async ensureConsumer(manager: JetStreamManager): Promise<void> {
    const { stream, durable, filterSubjects, maxAckPending } = this.options.spec;
    // The broker refuses filter_subject and filter_subjects together, and an update merges into what is stored, so the
    // key that is not used is set to undefined explicitly.
    const filter =
      filterSubjects.length === 1
        ? { filter_subject: filterSubjects[0], filter_subjects: undefined }
        : { filter_subject: undefined, filter_subjects: filterSubjects };
    const settings: Partial<ConsumerConfig> = { ack_wait: nanos(this.options.ackWaitMs ?? 30_000), max_ack_pending: maxAckPending, max_deliver: -1, ...filter };
    try {
      await manager.consumers.info(stream, durable);
    } catch (error) {
      // A missing stream throws here as well; the loop logs it and tries again.
      if (apiCodeOf(error) !== JetStreamApiCodes.ConsumerNotFound) throw error;
      await manager.consumers.add(stream, { ...settings, durable_name: durable, ack_policy: AckPolicy.Explicit, deliver_policy: DeliverPolicy.All });
      return;
    }
    await manager.consumers.update(stream, durable, settings);
  }

  /** One connection's worth of work: set up, then handle messages until the stream ends or stop() is called. */
  private async consumeOnce(): Promise<void> {
    const { url, spec, handle, park, logger } = this.options;
    const nc = this.nc && !this.nc.isClosed() ? this.nc : await connect({ servers: url, name: `trading-consumer-${spec.consumer}`, maxReconnectAttempts: -1, timeout: CONNECTION_WAIT_MS });
    this.nc = nc;
    await this.ensureConsumer(await jetstreamManager(nc));
    const consumer = await jetstream(nc).consumers.get(spec.stream, spec.durable);
    // Left to itself consume() waits silently for a deleted stream to return and nothing here would bring the consumer
    // back; with abort_on_missing_resource the iteration ends, the loop logs it and ensureConsumer() makes it again.
    // One at a time: a message that waited in here behind a slow one would pass its ack_wait and be delivered again.
    const messages = await consumer.consume({ max_messages: 1, abort_on_missing_resource: true });
    this.messages = messages;
    this.failures = 0;
    this.latestOutcome = "read";
    void this.endWhenNobodyAnswers(messages);
    // stop() may have run while this was being set up, when there was nothing to stop yet.
    if (this.stopping) messages.stop();
    logger.info({ stream: spec.stream, durable: spec.durable, filters: spec.filterSubjects }, "Consuming events");
    const settle = {
      consumer: spec.consumer,
      parkAfter: this.options.parkAfter ?? PARK_AFTER_DELIVERIES,
      nakDelayMs: this.options.nakDelayMs ?? 5000,
      park,
      logger,
      now: () => new Date(),
    };
    try {
      for await (const message of messages) {
        const about = { subject: message.subject, traceparent: traceparentOf(message) };
        await processInTrace(about, async (handling) => {
          const delivery = { ...handling, streamSequence: message.seq, subject: message.subject };
          return settleMessage(message, await handle(message.data, delivery), settle);
        });
      }
    } finally {
      this.messages = null;
    }
  }

  /**
   * A consumer that vanished while a message was handled is not there for the next request. The client then asks again at
   * once and for ever, and each answer passes for a sign of life; so the reading ends here and the loop makes it again.
   */
  private async endWhenNobodyAnswers(messages: ConsumerMessages): Promise<void> {
    for await (const { type } of messages.status()) {
      if (type === "no_responders") messages.stop(new Error("Nobody answers for the consumer; it is gone"));
    }
  }

  private async keepConsuming(): Promise<void> {
    const { stream, durable } = this.options.spec;
    while (!this.stopping) {
      try {
        await this.consumeOnce();
      } catch (error) {
        this.failures += 1;
        if (isRefusal(error) && this.latestOutcome !== "read") this.latestOutcome = "refused";
        else if (this.latestOutcome === "pending") this.latestOutcome = "failed";
        const what = streamMissing(error) ? `The ${stream} stream does not exist yet` : `The ${stream} consumer failed`;
        this.options.logger.warn({ stream, durable, attempt: this.failures, err: error }, `${what}; trying again`);
      }
      if (!this.stopping) await this.pause(this.options.reconnectDelayMs ?? 5000);
    }
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => end(), ms);
      const end = (): void => {
        clearTimeout(timer);
        this.wakeUp = null;
        resolve();
      };
      this.wakeUp = end;
    });
  }
}
