import type { CloudEvent } from "../../domain/events.js";
import type { EventPublisher, Logger } from "../../usecases/ports.js";

export type PublishedMessage = {
  messageId: string;
  subject: string;
  event: CloudEvent<unknown>;
  headers: Readonly<Record<string, string>>;
};

/**
 * The publisher of tests and of local runs without a broker. With a logger it only logs, because a process that runs for
 * days must not keep every event in memory; without one it records the messages in `published`.
 */
export class MemoryEventPublisher implements EventPublisher {
  readonly published: PublishedMessage[] = [];
  /** The next this many calls are refused, like an unreachable broker. */
  failNext = 0;
  private readonly accept: (message: PublishedMessage) => void;

  constructor(logger?: Logger) {
    this.accept = logger
      ? (message) => logger.info({ subject: message.subject, eventId: message.messageId, type: message.event.type }, "Event published (in memory)")
      : (message) => void this.published.push(message);
  }

  publish(subject: string, event: CloudEvent<unknown>, messageId: string, headers: Readonly<Record<string, string>> = {}): Promise<void> {
    const refused = this.failNext > 0;
    if (refused) this.failNext -= 1;
    if (refused) return Promise.reject(new Error("The in-memory publisher was told to fail"));
    this.accept({ messageId, subject, event, headers });
    return Promise.resolve();
  }
}
