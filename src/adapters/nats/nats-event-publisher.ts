import { DiscardPolicy, jetstream, jetstreamManager, JetStreamApiCodes, JetStreamApiError, RetentionPolicy, StorageType } from "@nats-io/jetstream";
import type { JetStreamClient, JetStreamManager } from "@nats-io/jetstream";
import { connect, headers as messageHeaders, nanos } from "@nats-io/transport-node";
import type { NatsConnection } from "@nats-io/transport-node";
import type { CloudEvent } from "../../domain/events.js";
import { SUBJECT_PREFIX } from "../../domain/events.js";
import type { EventPublisher, Logger } from "../../usecases/ports.js";

export const STREAM_NAME = "TRADING";

/** The broker drops a repeated message id inside this window; the relay's at-least-once delivery relies on it. */
const DUPLICATE_WINDOW_MS = 120_000;

/**
 * TRADING's share of the broker's store of 1 GiB, which the broker sets aside for it. A stream that is full refuses the
 * next message, so the events wait in the outbox and the streams of the other services keep their room.
 */
const MAX_BYTES = 384 * 1024 * 1024;

interface Session {
  nc: NatsConnection;
  js: JetStreamClient;
}

/** The stream as trading wants it, for `add` and `update` alike. */
const streamConfigFor = (maxAgeMs: number) => ({
  name: STREAM_NAME,
  subjects: [`${SUBJECT_PREFIX}.>`],
  retention: RetentionPolicy.Limits,
  storage: StorageType.File,
  max_age: nanos(maxAgeMs),
  max_bytes: MAX_BYTES,
  discard: DiscardPolicy.New,
  duplicate_window: nanos(DUPLICATE_WINDOW_MS),
});

const streamIsMissing = (error: unknown): boolean => error instanceof JetStreamApiError && error.apiError().err_code === JetStreamApiCodes.StreamNotFound;

/** Nobody takes the subject: the stream was deleted, or the broker came back empty. The client exports no class for its error. */
const nobodyStores = (error: unknown): boolean => (error instanceof Error && error.name === "JetStreamNotEnabled") || streamIsMissing(error);

/**
 * Publishes to the TRADING stream of NATS JetStream (ADR-030). It connects on first use and again after a failure, so the
 * service starts and answers requests while the broker is down and the events wait in the outbox. Every new connection
 * creates the stream or brings it to the configured max age and size; a shorter age drops the older messages. A publish that finds
 * no stream fails and gives the connection up, so the next one makes the stream again.
 */
export class NatsEventPublisher implements EventPublisher {
  private session: Session | null = null;
  private pending: Promise<Session> | null = null;

  private readonly url: string;
  private readonly logger: Logger;
  private readonly maxAgeMs: number;

  /** `maxAgeMs` is the stream's max age (STREAM_MAX_AGE_DAYS), the value the relay purges its published rows with too. */
  constructor(url: string, logger: Logger, maxAgeMs: number) {
    this.url = url;
    this.logger = logger;
    this.maxAgeMs = maxAgeMs;
  }

  async publish(subject: string, event: CloudEvent<unknown>, messageId: string, headers: Readonly<Record<string, string>> = {}): Promise<void> {
    const body = new TextEncoder().encode(JSON.stringify(event));
    const session = await this.ready();
    const sent = messageHeaders();
    for (const [name, value] of Object.entries(headers)) sent.set(name, value);
    try {
      await session.js.publish(subject, body, { msgID: messageId, headers: sent });
    } catch (error) {
      if (nobodyStores(error)) await this.forget(session);
      throw error;
    }
  }

  /** Connects and ensures the stream. Startup tries it once without waiting; every publish goes through it. */
  ready(): Promise<Session> {
    if (this.session && !this.session.nc.isClosed()) return Promise.resolve(this.session);
    this.pending ??= this.open().finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  /** Sends what is still queued, then closes the connection. */
  async close(): Promise<void> {
    const { session } = this;
    this.session = null;
    if (session && !session.nc.isClosed()) await session.nc.drain();
  }

  /** Only the session that failed: another publish may have opened a new one since. */
  private async forget(session: Session): Promise<void> {
    if (this.session !== session) return;
    this.session = null;
    await session.nc.close().catch(() => undefined);
  }

  private async ensureStream(manager: JetStreamManager): Promise<void> {
    const config = streamConfigFor(this.maxAgeMs);
    const exists = await manager.streams.info(STREAM_NAME).then(
      () => true,
      (error: unknown) => {
        if (streamIsMissing(error)) return false;
        throw error;
      },
    );
    await (exists ? manager.streams.update(STREAM_NAME, config) : manager.streams.add(config));
  }

  private async open(): Promise<Session> {
    const nc = await connect({ servers: this.url, name: "trading", maxReconnectAttempts: -1 });
    try {
      await this.ensureStream(await jetstreamManager(nc));
    } catch (error) {
      await nc.close().catch(() => undefined);
      throw error;
    }
    this.logger.info({ stream: STREAM_NAME }, "Connected to NATS and ensured the stream");
    this.session = { nc, js: jetstream(nc) };
    return this.session;
  }
}
