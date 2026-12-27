import { afterEach, beforeEach, expect, it } from "vitest";
import { PostgresStore, createPool } from "../../src/adapters/postgres/postgres-store.js";
import { traceDatabase } from "../../src/adapters/tracing/database.js";
import { inSpan } from "../../src/adapters/tracing/span.js";
import { startTracing } from "../../src/adapters/tracing/tracing.js";
import type { Tracing } from "../../src/adapters/tracing/tracing.js";
import type { CloudEvent } from "../../src/domain/events.js";
import type { OutboxMessage } from "../../src/usecases/ports.js";
import { FakePostgres } from "../support/fake-postgres.js";
import { RecordingLogger } from "../support/fakes.js";
import { startTraceStore } from "../support/traces.js";

// What a trace adds to a transaction, with the real pool against a stand-in; tests/integration has the real server.

let traces: Awaited<ReturnType<typeof startTraceStore>>;
let tracing: Tracing;
let database: FakePostgres;

beforeEach(async () => {
  traces = await startTraceStore();
  tracing = await startTracing({ service: "trading", version: "test", endpoint: traces.url, tenantOf: () => null, logger: new RecordingLogger() });
  database = new FakePostgres();
});
afterEach(async () => {
  await database.stop();
  await tracing.stop();
  await traces.close();
});

const message: OutboxMessage = {
  id: "018f3c1e-7a00-7000-8000-00000000e001",
  aggregateId: "market-1",
  subject: "chance.trading.TradeExecuted.acme",
  type: "si.chance.trading.TradeExecuted.v1",
  payload: { id: "e-1" } as CloudEvent<unknown>,
  createdAt: new Date("2026-11-01T10:00:00.000Z"),
};

it("a transaction in a trace sends the statements it sends without one, and the outbox row has the trace", async () => {
  const pool = createPool(await database.start(), 1);
  traceDatabase(pool);
  const store = new PostgresStore(pool);
  const write = () => store.transaction(({ outbox }) => outbox.add(message));
  try {
    await write();
    const without = database.statements.splice(0);
    expect(without).toEqual(["BEGIN", expect.stringMatching(/^INSERT INTO shared\.outbox /), "COMMIT"]);
    expect(database.values.join()).not.toMatch(/00-[0-9a-f]{32}/);

    await inSpan("request", {}, write);
    expect(database.statements).toEqual(without);
  } finally {
    await pool.end();
  }
  await tracing.stop();

  const spans = traces.spans();
  expect(spans.map(({ name }) => name)).toEqual(["pool.connect", "BEGIN", "INSERT shared.outbox", "COMMIT", "request"]);
  const request = spans.at(-1);
  expect(database.values.at(-1)).toContain(`00-${request?.traceId}-${request?.spanId}-01`);
  expect(traces.raw()).not.toMatch(/VALUES|market-1|\$1/);
});
