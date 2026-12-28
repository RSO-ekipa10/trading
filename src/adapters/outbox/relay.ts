import type { Clock, EventPublisher, Logger, OutboxRepository, OutboxRow, Store } from "../../usecases/ports.js";
import { ORDER_KEY_RETENTION_MS, ORDER_SCOPE_PREFIX } from "../../usecases/support.js";
import { inboxRetentionFor } from "../retention.js";
import { publishInTrace } from "../tracing/events.js";

export interface RelayOptions {
  store: Store;
  publisher: EventPublisher;
  clock: Clock;
  logger: Logger;
  /** Wait between polls while the outbox is empty. */
  pollMs: number;
  /** The stream's max age (STREAM_MAX_AGE_DAYS) in milliseconds: a published row is kept that long and then deleted. */
  streamMaxAgeMs: number;
  /** Rows read per poll. Default 50. */
  batchSize?: number;
  /** Longest wait after failed polls. Default 30 s. */
  maxBackoffMs?: number;
  /** How long an inbox entry stays. Default: the max age plus a day. */
  inboxRetentionMs?: number;
  /** How long the key of an order stays. Default 7 days. */
  orderKeyRetentionMs?: number;
  /** Housekeeping runs at most this often. Default 1 hour. */
  purgeEveryMs?: number;
}

export interface RunResult {
  published: number;
  failed: boolean;
}

const DEFAULT_BATCH = 50;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
const DEFAULT_PURGE_EVERY_MS = 3_600_000;

/**
 * Transactional outbox relay (ADR-031). A poll takes the relay lock, reads a batch of unsent rows, publishes
 * them in order and marks each one on its own; no database transaction stays open while the broker answers. The lock is
 * what keeps the events of a tenant in order with two Pods: the one that does not get it does nothing that poll. The first failed publish ends the batch, counts an attempt on that row and sends the relay
 * into backoff. Delivery is at least once (a crash between the publish and the mark sends the row again); the event id
 * is the deduplication id on the broker and in every consumer.
 *
 * Between polls it also deletes, at most once per purge interval, the published rows past the stream's max age, the
 * inbox entries past their retention and the order keys of every tenant past theirs (funding and debit
 * keys are business keys and stay). Every Pod does this without a lock: the DELETEs go by age alone, so the second one
 * finds nothing left.
 */
export class OutboxRelay {
  private readonly keepInboxMs: number;
  private readonly keepOrderKeysMs: number;
  private readonly purgeGapMs: number;
  private readonly batch: number;
  private readonly backoffCapMs: number;
  private lastPurgeAt: number | null = null;
  private failureStreak = 0;
  private loop: Promise<void> | null = null;
  private stopping = false;
  private wakeUp: (() => void) | null = null;

  constructor(private readonly options: RelayOptions) {
    this.batch = options.batchSize ?? DEFAULT_BATCH;
    this.backoffCapMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.keepInboxMs = options.inboxRetentionMs ?? inboxRetentionFor(options.streamMaxAgeMs);
    this.keepOrderKeysMs = options.orderKeyRetentionMs ?? ORDER_KEY_RETENTION_MS;
    this.purgeGapMs = options.purgeEveryMs ?? DEFAULT_PURGE_EVERY_MS;
  }

  /** One poll. Publishes nothing, without failing, while another instance holds the relay lock. */
  async runOnce(): Promise<RunResult> {
    const result = await this.options.store.withRelayLock(async (outbox) => {
      const rows = await outbox.claimBatch(this.batch);
      let published = 0;
      for (const row of rows) {
        if (!(await this.deliver(outbox, row))) return { published, failed: true };
        published += 1;
      }
      return { published, failed: false };
    });
    return result ?? { published: 0, failed: false };
  }

  /** Sends one row and records how it went; false when the broker refused it. */
  private async deliver(outbox: OutboxRepository, row: OutboxRow): Promise<boolean> {
    const { publisher, clock, logger } = this.options;
    try {
      await publishInTrace(row, (headers) => publisher.publish(row.subject, row.payload, row.id, headers));
    } catch (error) {
      await outbox.markFailed(row.id, error instanceof Error ? error.message : String(error));
      logger.warn({ eventId: row.id, subject: row.subject, attempts: row.attempts + 1, err: error }, "Publishing an event failed");
      return false;
    }
    await outbox.markPublished(row.id, clock.now());
    return true;
  }

  /**
   * Deletes what is past its retention, unless the last attempt was less than the purge interval ago (the first call
   * always runs). Returns the number of outbox rows deleted. A failed attempt counts too, so a database that is down is
   * not asked again at every poll. Each step fails on its own, with a warning, and the others still run.
   */
  async purgeIfDue(): Promise<number> {
    const { store, clock, logger } = this.options;
    const now = clock.now().getTime();
    if (this.lastPurgeAt !== null && now - this.lastPurgeAt < this.purgeGapMs) return 0;
    this.lastPurgeAt = now;

    let rows = 0;
    await this.purgeStep("published events", async () => {
      rows = await store.repositories.outbox.purgePublished(new Date(now - this.options.streamMaxAgeMs));
      if (rows > 0) logger.info({ purged: rows }, "Deleted published events from the outbox");
    });
    await this.purgeStep("inbox entries", async () => {
      const entries = await store.repositories.inbox.purge(new Date(now - this.keepInboxMs));
      if (entries > 0) logger.info({ purged: entries }, "Deleted old entries of the inbox");
    });
    await this.purgeStep("order keys", () => this.purgeOrderKeys(new Date(now - this.keepOrderKeysMs)));
    return rows;
  }

  private async purgeStep(what: string, step: () => Promise<void>): Promise<void> {
    try {
      await step();
    } catch (error) {
      this.options.logger.warn({ err: error }, `The outbox relay could not delete old ${what}`);
    }
  }

  /** One tenant that cannot be reached is logged and skipped; it does not hold back the others. */
  private async purgeOrderKeys(olderThan: Date): Promise<void> {
    const { store, logger } = this.options;
    for (const tenantId of await store.repositories.tenants.list()) {
      try {
        const tenant = await store.forTenant(tenantId);
        const purged = (await tenant?.repositories.idempotency.purge(ORDER_SCOPE_PREFIX, olderThan)) ?? 0;
        if (purged > 0) logger.info({ tenantId, purged }, "Deleted old idempotency keys of orders");
      } catch (error) {
        logger.warn({ tenantId, err: error }, "The relay could not delete old idempotency keys of orders");
      }
    }
  }

  /** Starts polling in the background until stop(); a second call changes nothing. */
  start(): void {
    if (this.loop) return;
    this.stopping = false;
    this.loop = this.poll();
  }

  /** Ends the loop after the poll in progress. */
  async stop(): Promise<void> {
    this.stopping = true;
    this.wakeUp?.();
    await this.loop;
    this.loop = null;
  }

  private async poll(): Promise<void> {
    while (!this.stopping) {
      const wait = await this.pollOnce();
      if (!this.stopping) await this.purgeIfDue();
      if (wait > 0 && !this.stopping) await this.nap(wait);
    }
  }

  /** A poll that never throws: the wait before the next one. */
  private async pollOnce(): Promise<number> {
    let result: RunResult;
    try {
      result = await this.runOnce();
    } catch (error) {
      this.options.logger.error({ err: error }, "The outbox relay could not read the outbox");
      return this.backOff();
    }
    if (result.failed) return this.backOff();
    this.failureStreak = 0;
    // A full batch means there is probably more.
    return result.published >= this.batch ? 0 : this.options.pollMs;
  }

  /** Doubles the wait with every failure in a row, up to the cap, with jitter between half and all of it. */
  private backOff(): number {
    this.failureStreak += 1;
    const ceiling = Math.min(this.backoffCapMs, this.options.pollMs * 2 ** Math.min(this.failureStreak, 16));
    return Math.round(ceiling * (0.5 + Math.random() / 2));
  }

  private nap(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => done(), ms);
      const done = (): void => {
        clearTimeout(timer);
        this.wakeUp = null;
        resolve();
      };
      this.wakeUp = done;
    });
  }
}
