import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CREDIT, DEFAULT_OFFERS, balanceOf, order } from "../usecases/core.js";
import { CREATOR, MARKET_1, TENANT_A, TRADER, closeTimeIn } from "../support/fakes.js";
import { callInternal, createHarness, sign, signService } from "../support/harness.js";
import type { Harness } from "../support/harness.js";

const EVENTS = "/v1/internal/local/events";
const TENANT_C = "018f3c1e-7a00-7000-8000-0000000000cc";
const WITHDRAWAL = "018f3c1e-7a00-7000-8000-0000000000d1";

type Service = "markets" | "payments" | "market-maker";

describe("POST /v1/internal/local/events", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness({ local: true, provision: false });
  });
  afterAll(async () => {
    await h.close();
  });

  /** A structured CloudEvent as the other services send it, with a new id unless `extra` sets one. */
  const event = (type: string, tenantid: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    specversion: "1.0",
    id: h.core.ids.newId(),
    source: "/chance/local",
    type,
    time: h.core.clock.now().toISOString(),
    datacontenttype: "application/json",
    tenantid,
    correlationid: "corr-local",
    data,
    ...extra,
  });
  const post = async (body: unknown, service: Service = "markets") => callInternal(h, "POST", EVENTS, { token: await signService(service), body });
  const deposit = (userId: string, amount: number) => event("si.chance.payments.DepositSucceeded.v1", TENANT_A, { depositId: h.core.ids.newId(), userId, amount });

  it("runs the flow of a local stack: tenant, deposits, funding, market events, an order, settlement and a refund", async () => {
    const created = event("si.chance.tenants.TenantCreated.v1", TENANT_A, {});
    expect((await post(created)).body).toEqual({ kind: "tenant_created", result: "provisioned" });
    expect((await post(created)).body).toEqual({ kind: "tenant_created", result: "duplicate" });

    const traderDeposit = deposit(TRADER, 200);
    expect((await post(deposit(CREATOR, 1000), "payments")).body).toEqual({ kind: "deposit_succeeded", result: "credited" });
    expect((await post(traderDeposit, "payments")).body).toEqual({ kind: "deposit_succeeded", result: "credited" });
    expect((await post(traderDeposit, "payments")).body).toEqual({ kind: "deposit_succeeded", result: "duplicate" });
    expect(balanceOf(h.core, TRADER)).toBe(200 * CREDIT);

    const funding = { marketId: MARKET_1, tenantId: TENANT_A, creatorId: CREATOR, amount: 1000 };
    const funded = await callInternal(h, "POST", "/v1/internal/market-funding", { token: await signService("markets"), body: funding, headers: { "idempotency-key": MARKET_1 } });
    expect(funded.status).toBe(201);
    const opened = event("si.chance.markets.MarketOpened.v1", TENANT_A, {
      marketId: MARKET_1,
      version: 1,
      question: "Will the bridge open before 2027?",
      closeTime: closeTimeIn(h.core.clock, 24).toISOString(),
      startingPrice: 0.4,
      creatorId: CREATOR,
      openedAt: h.core.clock.now().toISOString(),
      fundingAmount: 1000,
    });
    expect((await post(opened)).body).toMatchObject({ kind: "market_opened" });

    const marketMaker = await signService("market-maker");
    const offers = await callInternal(h, "PUT", `/v1/internal/markets/${MARKET_1}/bot-orders`, { token: marketMaker, body: { basedOnSequence: 0, offers: DEFAULT_OFFERS } });
    expect(offers.status).toBe(200);
    await order(h.core, TRADER, { amount: 10 });

    const closedAt = h.core.clock.now().toISOString();
    expect((await post(event("si.chance.markets.MarketClosed.v1", TENANT_A, { marketId: MARKET_1, version: 2, closedAt, closedBy: CREATOR }))).body).toMatchObject({ kind: "market_closed" });
    const resolved = event("si.chance.markets.MarketResolved.v1", TENANT_A, { marketId: MARKET_1, version: 3, outcome: "YES", resolvedAt: closedAt, resolvedBy: CREATOR, creatorId: CREATOR });
    expect((await post(resolved)).body).toEqual({ kind: "market_resolved", result: "settled" });
    // 10 credits bought 25 YES shares at 0.40, and each pays one credit.
    expect(balanceOf(h.core, TRADER)).toBe(215 * CREDIT);

    const debit = await callInternal(h, "POST", "/v1/internal/debits", { token: await signService("payments"), body: { withdrawalId: WITHDRAWAL, tenantId: TENANT_A, userId: TRADER, amount: 15 } });
    expect(debit.status).toBe(200);
    const failed = (withdrawalId: string, amount: number) => event("si.chance.payments.WithdrawalFailed.v1", TENANT_A, { withdrawalId, userId: TRADER, amount, reason: "payout_failed" });
    expect((await post(failed(WITHDRAWAL, 15), "payments")).body).toEqual({ kind: "withdrawal_failed", result: "refunded" });
    expect(balanceOf(h.core, TRADER)).toBe(215 * CREDIT);
    expect((await post(failed(WITHDRAWAL, 15), "payments")).body).toMatchObject({ result: "duplicate" });
    expect((await post(failed("018f3c1e-7a00-7000-8000-0000000000d8", 1), "payments")).body).toMatchObject({ result: "no_debit" });
  });

  it("applies TenantSuspended and TenantReactivated by their version, and answers what the consumer would have done", async () => {
    const status = (type: string, statusVersion: number) => event(type, TENANT_C, { statusVersion }, { id: h.core.ids.newId() });
    const suspend = status("si.chance.tenants.TenantSuspended.v1", 1);
    expect((await post(suspend)).body).toEqual({ kind: "tenant_status", result: "applied" });
    expect(await h.core.store.repositories.tenants.isSuspended(TENANT_C)).toBe(true);
    expect((await post(suspend)).body).toEqual({ kind: "tenant_status", result: "duplicate" });
    expect((await post(status("si.chance.tenants.TenantReactivated.v1", 1))).body).toEqual({ kind: "tenant_status", result: "stale" });

    expect((await post(status("si.chance.tenants.TenantReactivated.v1", 2))).body).toEqual({ kind: "tenant_status", result: "applied" });
    expect(await h.core.store.repositories.tenants.isSuspended(TENANT_C)).toBe(false);
  });

  it("admits each of the three services, and no user and no token", async () => {
    for (const service of ["markets", "payments", "market-maker"] as const) {
      const answer = await post(event("si.chance.tenants.TenantCreated.v1", TENANT_C, {}), service);
      expect(answer.status, service).toBe(200);
    }
    const body = event("si.chance.tenants.TenantCreated.v1", TENANT_C, {});
    expect((await callInternal(h, "POST", EVENTS, { body })).status).toBe(401);
    expect((await callInternal(h, "POST", EVENTS, { token: await sign(), body })).status).toBe(403);
  });

  it("answers 400 with the field at fault for an event it cannot use", async () => {
    const good = deposit(TRADER, 5);
    const bad: Array<[string, unknown, string]> = [
      ["a type trading does not consume", event("si.chance.markets.MarketDeleted.v1", TENANT_A, {}), "type"],
      ["a constructor name as the type", { ...good, type: "constructor" }, "type"],
      ["no type", { ...good, type: undefined }, "type"],
      ["no tenant", { ...good, tenantid: undefined }, "event"],
      ["an amount of zero", event("si.chance.payments.DepositSucceeded.v1", TENANT_A, { depositId: h.core.ids.newId(), userId: TRADER, amount: 0 }), "event"],
      ["a suspension without a version", event("si.chance.tenants.TenantSuspended.v1", TENANT_A, { reason: "spam" }), "event"],
      ["a reactivation of a tenant in the data that differs", event("si.chance.tenants.TenantReactivated.v1", TENANT_A, { tenantId: TENANT_C, statusVersion: 2 }), "event"],
      ["a tenant in the data that differs", event("si.chance.markets.MarketClosed.v1", TENANT_A, { tenantId: TENANT_C, marketId: MARKET_1, version: 9, closedAt: h.core.clock.now().toISOString(), closedBy: CREATOR }), "event"],
    ];
    for (const [name, body, field] of bad) {
      const answer = await post(body, "payments");
      expect(answer.status, name).toBe(400);
      expect(answer.body, name).toMatchObject({ code: "validation_failed" });
      expect((answer.body?.["errors"] as Array<{ field: string }>).map((error) => error.field), name).toContain(field);
    }
    expect((await post([good])).status).toBe(400);
  });
});

describe("a run with a broker", () => {
  it("has no such route on the internal port", async () => {
    const h = await createHarness();
    expect(h.internalApp.registeredRoutes.map((route) => route.url)).not.toContain(EVENTS);
    const answer = await callInternal(h, "POST", EVENTS, { token: await signService("markets"), body: { type: "si.chance.tenants.TenantCreated.v1" } });
    expect(answer.status).toBe(404);
    await h.close();
  });
});
