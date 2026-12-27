import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MemoryEventPublisher } from "../../src/adapters/memory/memory-publisher.js";
import { OutboxRelay } from "../../src/adapters/outbox/relay.js";
import { runMigrations } from "../../src/adapters/postgres/migrate.js";
import { PostgresStore, createPool } from "../../src/adapters/postgres/postgres-store.js";
import { DAY_MS } from "../../src/adapters/retention.js";
import { randomIds, systemClock } from "../../src/adapters/system.js";
import { traceDatabase } from "../../src/adapters/tracing/database.js";
import { inSpan } from "../../src/adapters/tracing/span.js";
import { startTracing } from "../../src/adapters/tracing/tracing.js";
import type { Tracing } from "../../src/adapters/tracing/tracing.js";
import { FundMarket } from "../../src/usecases/fund-market.js";
import { GrantCredits } from "../../src/usecases/grant-credits.js";
import { PlaceOrder } from "../../src/usecases/place-order.js";
import { RecordMarketEvent } from "../../src/usecases/record-market-event.js";
import { ReplaceBotOrders } from "../../src/usecases/replace-bot-orders.js";
import { MARKET_1, RecordingLogger, TENANT_A, TRADER, TestRules, actor, serviceCaller } from "../support/fakes.js";
import { startTraceStore } from "../support/traces.js";

// Needs a Docker daemon: "npm run test:integration", not part of "npm test". The spans of a real pool on a real server.

const logger = new RecordingLogger();
let container: StartedPostgreSqlContainer;
let pool: pg.Pool;
let store: PostgresStore;
let traces: Awaited<ReturnType<typeof startTraceStore>>;
let tracing: Tracing;

/** A pool as src/main.ts makes it. */
function tracedPool(max: number): pg.Pool {
  const made = createPool(container.getConnectionUri(), max, logger);
  traceDatabase(made);
  return made;
}

beforeAll(async () => {
  container = await new PostgreSqlContainer("postgres:18").withDatabase("trading").start();
  pool = tracedPool(8);
  await runMigrations(pool, logger);
  store = new PostgresStore(pool, logger);
  await store.ensureTenant(TENANT_A, systemClock.now());
}, 180_000);
afterAll(async () => {
  await pool?.end();
  await container?.stop();
});
beforeEach(async () => {
  traces = await startTraceStore();
  tracing = await startTracing({ service: "trading", version: "test", endpoint: traces.url, tenantOf: () => null, logger });
});
afterEach(async () => {
  await tracing.stop();
  await traces.close();
});

describe("the database work in a trace", () => {
  it("of an order has a span for each statement, none with a value or the tenant's schema, and goes on through the outbox", async () => {
    const deps = { store, clock: systemClock, ids: randomIds, logger };
    const rules = new TestRules();
    const at = systemClock.now();
    // A market that takes the order: funded, open and with an offer of the bot.
    await new GrantCredits(deps).execute({ tenantId: TENANT_A, userId: "creator-1", amount: 1000, grantId: "creator-grant", reason: "test" });
    await new FundMarket(deps).execute({ caller: serviceCaller("markets"), idempotencyKey: MARKET_1, marketId: MARKET_1, tenantId: TENANT_A, creatorId: "creator-1", amount: 1000 });
    await new RecordMarketEvent(deps).execute({
      kind: "market_opened",
      eventId: randomIds.newId(),
      eventType: "si.chance.markets.MarketOpened.v1",
      tenantId: TENANT_A,
      correlationId: "corr-1",
      facts: { marketId: MARKET_1, version: 1, question: "Will it snow?", closeTime: new Date(at.getTime() + DAY_MS), startingPriceMicro: 400_000, creatorId: "creator-1", openedAt: at },
      fundingAmount: 1000,
    });
    const offers = [{ side: "YES" as const, priceMicro: 400_000, sharesMicro: 500_000_000 }];
    await new ReplaceBotOrders({ ...deps, rules }).execute({ caller: serviceCaller("market-maker"), marketId: MARKET_1, basedOnSequence: 0, offers });
    await new GrantCredits(deps).execute({ tenantId: TENANT_A, userId: TRADER, amount: 100, grantId: "traced-grant", reason: "test" });
    await pool.query("DELETE FROM shared.outbox");

    const order = { actor: actor(TRADER, "trader", TENANT_A), idempotencyKey: "private-key-0001", marketId: MARKET_1, side: "YES" as const, amount: 10 };
    await inSpan("request", {}, () => new PlaceOrder({ ...deps, rules }).execute(order));
    const publisher = new MemoryEventPublisher();
    const relay = new OutboxRelay({ store, publisher, clock: systemClock, logger, pollMs: 10, streamMaxAgeMs: DAY_MS });
    expect(await relay.runOnce()).toEqual({ published: 1, failed: false });
    await tracing.stop();

    const spans = traces.spans();
    const request = spans.find(({ name }) => name === "request");
    const names = spans.map(({ name }) => name);
    for (const name of ["pool.connect", "BEGIN", "SELECT accounts", "INSERT ledger_events", "INSERT shared.outbox", "COMMIT"]) expect(names).toContain(name);
    expect(new Set(spans.map(({ traceId }) => traceId))).toEqual(new Set([request?.traceId]));
    expect(traces.raw()).not.toMatch(/private-key|tenant_[0-9a-f]|VALUES|\$1/);

    const { rows } = await pool.query<{ traceparent: string }>("SELECT traceparent FROM shared.outbox");
    expect(rows).toEqual([{ traceparent: `00-${request?.traceId}-${request?.spanId}-01` }]);
    const [publishing] = spans.filter(({ kind }) => kind === "producer");
    expect(publishing).toMatchObject({ traceId: request?.traceId, parentSpanId: request?.spanId });
    expect(publisher.published.map(({ headers }) => headers)).toEqual([{ traceparent: `00-${publishing?.traceId}-${publishing?.spanId}-01` }]);
  });

  it("has the server's code for a statement that failed, and not its message", async () => {
    const readsNoUuid = inSpan("request", {}, () => pool.query("SELECT * FROM shared.tenant_registry WHERE tenant_id = $1", ["private-input"]));
    await expect(readsNoUuid).rejects.toThrow("private-input");
    await tracing.stop();

    expect(traces.spans()).toEqual([
      expect.objectContaining({ name: "SELECT shared.tenant_registry", failed: true, attributes: expect.objectContaining({ "error.type": "22P02" }) }),
      expect.objectContaining({ name: "request", failed: true, attributes: { "error.type": "22P02" } }),
    ]);
    expect(traces.raw()).not.toContain("private");
  });

  it("stays with its own request when several wait for the one connection of the pool", async () => {
    const single = tracedPool(1);
    const requests = ["a", "b", "c", "d"].map((name) =>
      inSpan(`request ${name}`, {}, async () => {
        await single.query("SELECT pg_sleep(0.02)");
        const client = await single.connect();
        await client.query("SELECT pg_sleep(0.01)").finally(() => client.release());
      }),
    );
    await Promise.all(requests).finally(() => single.end());
    await tracing.stop();

    const spans = traces.spans();
    const parents = spans.filter(({ name }) => name.startsWith("request"));
    expect(parents).toHaveLength(4);
    for (const { spanId, traceId } of parents) {
      const children = spans.filter(({ parentSpanId }) => parentSpanId === spanId);
      expect(children.map(({ name }) => name)).toEqual(["SELECT pg_sleep", "pool.connect", "SELECT pg_sleep"]);
      expect(new Set(children.map((child) => child.traceId))).toEqual(new Set([traceId]));
    }
  });

  it("has no span outside a trace, as in the polls of the relay", async () => {
    await store.ping();
    await store.withRelayLock((outbox) => outbox.claimBatch(10));
    await tracing.stop();

    expect(traces.spans()).toEqual([]);
  });
});
