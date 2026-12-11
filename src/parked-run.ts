import type { HandleResult } from "./adapters/nats/message-handlers.js";
import type { ParkedEvent, ParkedEventRepository } from "./usecases/ports.js";

/** What one consumer does with a message body; the same function the consumer itself runs. */
export type ParkedHandler = (data: Uint8Array) => Promise<HandleResult>;

/** The most rows one run looks at. */
export const PARKED_LIST_LIMIT = 1000;

const headline = (event: ParkedEvent): string =>
  `${event.consumer} #${String(event.streamSequence)} ${event.subject} (${String(event.deliveries)} deliveries, parked ${event.parkedAt.toISOString()})`;

/**
 * Lists the parked events through `print`; with `retry` it runs each through the handler of its consumer and deletes the
 * row once the handler acknowledges it (the inbox and the ledger keys make a repeat harmless). A row that still fails, or
 * that no handler knows, stays. Returns the process exit code: 0 unless something is still parked after a retry.
 */
export async function reviewParked(
  parked: ParkedEventRepository,
  handlers: Readonly<Record<string, ParkedHandler>>,
  options: { consumer: string | null; retry: boolean },
  print: (line: string) => void,
): Promise<number> {
  const events = await parked.list(options.consumer, PARKED_LIST_LIMIT);
  if (events.length === 0) print("No parked events.");
  let left = 0;
  for (const event of events) {
    if (!options.retry) {
      print(`${headline(event)}\n  ${event.reason}`);
      continue;
    }
    const handler = handlers[event.consumer];
    if (handler === undefined) {
      print(`${headline(event)}: unknown consumer, left parked`);
      left += 1;
      continue;
    }
    const result = await handler(new TextEncoder().encode(event.payload));
    if (result.kind === "ack") {
      await parked.remove(event.consumer, event.streamSequence);
      print(`${headline(event)}: done, removed`);
    } else {
      print(`${headline(event)}: still failing, left parked (${result.reason})`);
      left += 1;
    }
  }
  return left === 0 ? 0 : 1;
}
