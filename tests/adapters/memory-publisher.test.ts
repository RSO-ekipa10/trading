import { describe, expect, it } from "vitest";
import { MemoryEventPublisher } from "../../src/adapters/memory/memory-publisher.js";
import type { CloudEvent } from "../../src/domain/events.js";
import { RecordingLogger } from "../support/fakes.js";

const SUBJECT = "chance.trading.OrderFilled.tenant-7";

function eventWithId(id: string): CloudEvent<unknown> {
  return {
    specversion: "1.0",
    id,
    source: "/chance/trading",
    type: "si.chance.trading.OrderFilled.v1",
    subject: "order/o-9",
    time: "2026-11-02T08:30:00.000Z",
    datacontenttype: "application/json",
    tenantid: "tenant-7",
    correlationid: "c-9",
    causationid: "r-9",
    data: { filled: true },
  };
}

describe("the in-memory publisher", () => {
  it("keeps every message in order when it has no logger", async () => {
    const publisher = new MemoryEventPublisher();
    const first = eventWithId("e-1");
    const second = eventWithId("e-2");

    await publisher.publish(SUBJECT, first, first.id);
    await publisher.publish(SUBJECT, second, second.id, { "x-kept": "yes" });

    expect(publisher.published).toEqual([
      { subject: SUBJECT, event: first, messageId: "e-1", headers: {} },
      { subject: SUBJECT, event: second, messageId: "e-2", headers: { "x-kept": "yes" } },
    ]);
  });

  it("writes one log line per message and keeps nothing when given a logger", async () => {
    const logger = new RecordingLogger();
    const publisher = new MemoryEventPublisher(logger);
    const sent = eventWithId("e-3");

    await publisher.publish(SUBJECT, sent, "e-3");

    expect(publisher.published).toHaveLength(0);
    expect(logger.lines).toHaveLength(1);
    expect(logger.lines[0]).toMatchObject({ level: "info", message: "Event published (in memory)", fields: { subject: SUBJECT, eventId: "e-3", type: sent.type } });
  });

  it("rejects exactly as many calls as failNext says and records none of them", async () => {
    const publisher = new MemoryEventPublisher();
    publisher.failNext = 2;
    const outcomes = [];
    for (const id of ["x", "y", "z"]) {
      outcomes.push(await publisher.publish(SUBJECT, eventWithId(id), id).then(() => "sent", () => "refused"));
    }

    expect(outcomes).toEqual(["refused", "refused", "sent"]);
    expect(publisher.published.map(({ messageId }) => messageId)).toEqual(["z"]);
    expect(publisher.failNext).toBe(0);
  });
});
