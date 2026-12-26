import { describe, expect, it, vi } from "vitest";
import { MemoryStore } from "../src/adapters/memory/memory-store.js";
import { reviewParked } from "../src/parked-run.js";
import type { ParkedHandler } from "../src/parked-run.js";
import type { ParkedEvent } from "../src/usecases/ports.js";

const T0 = new Date("2026-11-01T10:00:00.000Z");

const parkedEvent = (consumer: string, streamSequence: number, minutes = 0): ParkedEvent => ({
  consumer,
  streamSequence,
  subject: "chance.payments.DepositSucceeded.t",
  payload: `body-${String(streamSequence)}`,
  reason: "database_down: The database is down",
  deliveries: 20,
  parkedAt: new Date(T0.getTime() + minutes * 60_000),
});

async function setup(...events: ParkedEvent[]) {
  const store = new MemoryStore();
  for (const event of events) await store.repositories.parkedEvents.park(event);
  const lines: string[] = [];
  return { repository: store.repositories.parkedEvents, lines, print: (line: string) => void lines.push(line) };
}

describe("reviewParked", () => {
  it("says so when nothing is parked", async () => {
    const { repository, lines, print } = await setup();

    expect(await reviewParked(repository, {}, { consumer: null, retry: false }, print)).toBe(0);

    expect(lines).toEqual(["No parked events."]);
  });

  it("lists the oldest first, with the reason, and touches nothing", async () => {
    const { repository, lines, print } = await setup(parkedEvent("payment-events", 7, 5), parkedEvent("market-events", 3, 1));
    const handler = vi.fn<ParkedHandler>();

    expect(await reviewParked(repository, { "market-events": handler, "payment-events": handler }, { consumer: null, retry: false }, print)).toBe(0);

    expect(lines).toEqual([
      "market-events #3 chance.payments.DepositSucceeded.t (20 deliveries, parked 2026-11-01T10:01:00.000Z)\n  database_down: The database is down",
      "payment-events #7 chance.payments.DepositSucceeded.t (20 deliveries, parked 2026-11-01T10:05:00.000Z)\n  database_down: The database is down",
    ]);
    expect(handler).not.toHaveBeenCalled();
    expect(await repository.list(null, 10)).toHaveLength(2);
  });

  it("limits the list to one consumer", async () => {
    const { repository, lines, print } = await setup(parkedEvent("payment-events", 7), parkedEvent("market-events", 3));

    await reviewParked(repository, {}, { consumer: "market-events", retry: false }, print);

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^market-events #3 /);
  });

  it("runs each event through the handler of its consumer with the stored body and removes the ones that are acknowledged", async () => {
    const { repository, lines, print } = await setup(parkedEvent("payment-events", 7), parkedEvent("payment-events", 8, 1));
    const seen: string[] = [];
    const handler: ParkedHandler = (data) => {
      seen.push(new TextDecoder().decode(data));
      return Promise.resolve({ kind: "ack" });
    };

    expect(await reviewParked(repository, { "payment-events": handler }, { consumer: null, retry: true }, print)).toBe(0);

    expect(seen).toEqual(["body-7", "body-8"]);
    expect(await repository.list(null, 10)).toEqual([]);
    expect(lines.every((line) => line.endsWith(": done, removed"))).toBe(true);
  });

  it("keeps an event that still fails, reports its reason and exits 1", async () => {
    const { repository, lines, print } = await setup(parkedEvent("payment-events", 7), parkedEvent("payment-events", 8, 1));
    const handler: ParkedHandler = (data) => Promise.resolve(new TextDecoder().decode(data) === "body-7" ? { kind: "nak", reason: "still down", busy: false } : { kind: "ack" });

    expect(await reviewParked(repository, { "payment-events": handler }, { consumer: null, retry: true }, print)).toBe(1);

    expect((await repository.list(null, 10)).map((event) => event.streamSequence)).toEqual([7]);
    expect(lines[0]).toMatch(/: still failing, left parked \(still down\)$/);
  });

  it("leaves an event whose consumer is unknown parked and exits 1", async () => {
    const { repository, lines, print } = await setup(parkedEvent("old-consumer", 1));

    expect(await reviewParked(repository, {}, { consumer: null, retry: true }, print)).toBe(1);

    expect(lines[0]).toMatch(/: unknown consumer, left parked$/);
    expect(await repository.list(null, 10)).toHaveLength(1);
  });
});
