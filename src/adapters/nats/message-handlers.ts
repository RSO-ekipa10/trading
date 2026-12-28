import { readMarketEvent, readPaymentEvent } from "../../domain/consumed.js";
import type { MarketEventNotice, PaymentEventNotice } from "../../domain/consumed.js";
import type { Envelope, IgnoredEvent } from "../../domain/envelope.js";
import { readTenantEvent } from "../../domain/tenant.js";
import type { TenantCreatedNotice, TenantStatusNotice } from "../../domain/tenant.js";
import { Unavailable } from "../../usecases/errors.js";
import type { Logger, ParkedEvent } from "../../usecases/ports.js";
import type { ChangeTenantStatusUseCase, ProvisionTenantUseCase, RecordMarketEventUseCase, RecordPaymentEventUseCase } from "../../usecases/use-cases.js";
import { databaseUnavailable } from "../postgres/unavailable.js";
import type { Handling } from "../tracing/consumed.js";

// What a consumer does with one message, written without any NATS type so that the rules are tested on their own. A
// message is acknowledged only after the use case's transaction committed; an error asks for another delivery, and the
// delivery number PARK_AFTER_DELIVERIES parks the message instead (settleMessage), unless the service was only busy.

/**
 * The consumer acknowledges the message, or asks the broker to deliver it again later. `busy` says that nothing is wrong
 * with the event: the database was away or a lock was taken, so it is never parked.
 */
export type HandleResult = { kind: "ack" } | { kind: "nak"; reason: string; busy: boolean };

const ACK: HandleResult = { kind: "ack" };

const REASON_LIMIT = 500;

/** Error code and message for the log, the parked row and the next delivery; never a token or a message body. */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error).slice(0, REASON_LIMIT);
  // Use case and domain errors carry a stable `code`, a database error its SQLSTATE; anything else has only its name.
  const { code } = error as Error & { code?: unknown };
  const label = typeof code === "string" && code !== "" ? code : error.name;
  return `${label}: ${error.message}`.slice(0, REASON_LIMIT);
}

/**
 * The same event may well pass later: the database is out of reach, slow or locked, or a use case asks to be repeated
 * (TenantNotReady, ConcurrentUpdate).
 */
const isBusy = (error: unknown): boolean => error instanceof Unavailable || databaseUnavailable(error);

/** The body as text. A NUL is replaced, because a PostgreSQL text column cannot hold one. */
export const payloadText = (data: Uint8Array): string => new TextDecoder().decode(data).replaceAll("\u0000", "\ufffd");

function parseJson(data: Uint8Array): { body: unknown } | null {
  try {
    return { body: JSON.parse(new TextDecoder().decode(data)) as unknown };
  } catch {
    return null;
  }
}

/** One delivery of a message: where it is in its stream, and what its trace takes. */
export type Delivery = Handling & { streamSequence: number; subject: string };

/** Leads a person to a message that is only skipped and not kept, for as long as its stream holds it. */
const placeOf = (delivery: Delivery | undefined): object => (delivery === undefined ? {} : { streamSequence: delivery.streamSequence, subject: delivery.subject });

/** One stream's rules: how to read a body, which use case to run and how to describe the outcome in the log. */
interface Intake<Notice extends Envelope> {
  stream: string;
  read(body: unknown): { notice: Notice } | IgnoredEvent;
  apply(notice: Notice): Promise<string>;
  /** Fields that tell the events of the stream apart in the log, besides the ids every event has. */
  fieldsOf(notice: Notice): object;
  handled: string;
  failed: string;
}

/** What the trace says about a message that can never be handled. */
const UNUSABLE = { code: "unusable_event" };

/**
 * A well-formed event of a type trading does not act on is normal on a wide filter (info). Anything else that is not
 * usable is an error for a person: the deposit or the resolution it may have been is lost to trading until somebody acts.
 * Either way the message is acknowledged, because a poison message must never block its stream and a second delivery
 * would change nothing. Only the second kind is a failure in the trace.
 */
function logSkipped(logger: Logger, stream: string, skipped: IgnoredEvent, delivery?: Delivery): void {
  const fields = { eventId: skipped.eventId, reason: skipped.reason };
  if (skipped.reason.startsWith("Unknown event type")) logger.info(fields, `A message of the ${stream} stream is not an event trading acts on; it is acknowledged and skipped`);
  else {
    delivery?.failed(UNUSABLE);
    logger.error({ ...placeOf(delivery), ...fields, needsPerson: true }, `A message of the ${stream} stream is not a usable event; it is acknowledged and skipped`);
  }
}

async function handleWith<Notice extends Envelope>(
  data: Uint8Array,
  intake: Intake<Notice>,
  logger: Logger,
  delivery?: Delivery,
): Promise<HandleResult> {
  const parsed = parseJson(data);
  if (parsed === null) {
    delivery?.failed(UNUSABLE);
    logger.error({ ...placeOf(delivery), bytes: data.byteLength, needsPerson: true }, `A message of the ${intake.stream} stream is not JSON; it is acknowledged and skipped`);
    return ACK;
  }
  const read = intake.read(parsed.body);
  if (!("notice" in read)) {
    logSkipped(logger, intake.stream, read, delivery);
    return ACK;
  }
  const { notice } = read;
  delivery?.event({ id: notice.eventId, type: notice.eventType });
  const fields = { tenantId: notice.tenantId, eventId: notice.eventId, correlationId: notice.correlationId, ...intake.fieldsOf(notice) };
  try {
    const result = await intake.apply(notice);
    logger.info({ ...fields, result }, intake.handled);
    return ACK;
  } catch (error) {
    delivery?.failed(error);
    logger.error({ ...fields, err: error }, intake.failed);
    return { kind: "nak", reason: describeError(error), busy: isBusy(error) };
  }
}

/** The use cases a message of the TENANTS stream can reach. */
export type TenantEventUseCases = { provision: ProvisionTenantUseCase; changeStatus: ChangeTenantStatusUseCase };

/**
 * A message of the TENANTS stream. TenantCreated registers the tenant and makes its schema in one transaction with the
 * inbox entry; TenantSuspended and TenantReactivated set its status in the same way. "duplicate" and "stale" are
 * acknowledged like "provisioned" and "applied": a second delivery would change nothing. A failure rolled everything
 * back and is delivered again.
 */
export function handleTenantMessage(data: Uint8Array, useCases: TenantEventUseCases, logger: Logger, delivery?: Delivery): Promise<HandleResult> {
  return handleWith<TenantCreatedNotice | TenantStatusNotice>(
    data,
    {
      stream: "TENANTS",
      read: (body) => {
        const event = readTenantEvent(body);
        return event.kind === "ignored" ? event : { notice: event.notice };
      },
      apply: (notice) => ("statusVersion" in notice ? useCases.changeStatus.execute(notice) : useCases.provision.execute(notice)),
      fieldsOf: (notice) => ({ eventType: notice.eventType }),
      handled: "A tenant event was handled",
      failed: "A tenant event could not be processed; it will be delivered again",
    },
    logger,
    delivery,
  );
}

/**
 * A message of the MARKETS stream. The filter is `chance.markets.>`, so most types are not ours. MarketOpened,
 * MarketClosed and MarketResolved go to RecordMarketEvent, whose transaction holds the inbox entry, the market copy and
 * for a resolution the settlement.
 */
export function handleMarketMessage(data: Uint8Array, record: RecordMarketEventUseCase, logger: Logger, delivery?: Delivery): Promise<HandleResult> {
  return handleWith<MarketEventNotice>(
    data,
    {
      stream: "MARKETS",
      read: (body) => {
        const event = readMarketEvent(body);
        return event.kind === "ignored" ? event : { notice: event };
      },
      apply: (notice) => record.execute(notice),
      fieldsOf: (notice) => ({ marketId: notice.facts.marketId, eventType: notice.eventType }),
      handled: "A market event was handled",
      failed: "A market event could not be processed; it will be delivered again",
    },
    logger,
    delivery,
  );
}

/**
 * A message of the PAYMENTS stream: DepositSucceeded credits the user once, WithdrawalFailed refunds the debit once. The
 * result "no_debit" (a failed withdrawal that was never debited here) is acknowledged, since the use case logged it
 * and a second delivery would change nothing.
 */
export function handlePaymentMessage(data: Uint8Array, record: RecordPaymentEventUseCase, logger: Logger, delivery?: Delivery): Promise<HandleResult> {
  return handleWith<PaymentEventNotice>(
    data,
    {
      stream: "PAYMENTS",
      read: (body) => {
        const event = readPaymentEvent(body);
        return event.kind === "ignored" ? event : { notice: event };
      },
      apply: (notice) => record.execute(notice),
      fieldsOf: (notice) => ({ eventType: notice.eventType }),
      handled: "A payment event was handled",
      failed: "A payment event could not be processed; it will be delivered again",
    },
    logger,
    delivery,
  );
}

/** What settleMessage needs of a JetStream message; a `JsMsg` fits. */
export interface SettleableMessage {
  subject: string;
  /** The stream sequence. */
  seq: number;
  info: { deliveryCount: number };
  data: Uint8Array;
  nak(millis?: number): void;
  ack(): void;
}

export interface SettleOptions {
  logger: Logger;
  /** The inbox name of the consumer. */
  consumer: string;
  now: () => Date;
  nakDelayMs: number;
  /** The delivery number from which a failing message is parked, but for a busy service. */
  parkAfter: number;
  park: (event: ParkedEvent) => Promise<void>;
}

/**
 * Carries out a handler's result. An ack acknowledges. A nak asks for another delivery after `nakDelayMs`, unless this
 * was delivery `parkAfter` or later: then the message is written to the parked events and acknowledged, so one failing
 * event never holds back the rest of its stream. A busy service parks nothing, however often it was asked: a deposit that
 * waits for a lock is a good event. When parking fails too (the database is down) the message is nak'd and stays on the
 * broker, which never drops it.
 */
export async function settleMessage(message: SettleableMessage, result: HandleResult, options: SettleOptions): Promise<"acked" | "naked" | "parked"> {
  if (result.kind === "ack") {
    message.ack();
    return "acked";
  }
  const { consumer, parkAfter, nakDelayMs, park, logger } = options;
  const deliveries = message.info.deliveryCount;
  if (deliveries >= parkAfter && !result.busy) {
    const where = { consumer, streamSequence: message.seq, subject: message.subject, deliveries };
    try {
      await park({ ...where, payload: payloadText(message.data), reason: result.reason, parkedAt: options.now() });
      logger.error({ ...where, reason: result.reason, needsPerson: true }, "An event failed too many deliveries; it was parked and acknowledged (npm run parked lists it)");
      message.ack();
      return "parked";
    } catch (error) {
      logger.error({ ...where, err: error }, "An event could not be parked; it will be delivered again");
    }
  }
  message.nak(nakDelayMs);
  return "naked";
}
