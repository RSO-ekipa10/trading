import { describe, expect, it } from "vitest";
import { TENANT_REACTIVATED_TYPE, TENANT_SUSPENDED_TYPE } from "../../src/domain/tenant.js";
import { TenantSuspended, TenantNotReady } from "../../src/usecases/errors.js";
import { serviceCaller } from "../support/fakes.js";
import { CREATOR, CREDIT, MARKET_1, MARKET_2, TENANT_A, TENANT_B, TRADER, balanceOf, createCore, depositSucceeded, expectReplayEqual, grant, marketClosed, marketResolved, openMarket, order, putOffers, trader, withdrawalFailed } from "./core.js";
import type { Core } from "./core.js";

const WITHDRAWAL = "018f3c1e-7a00-7000-8000-0000000000d1";
const botCaller = serviceCaller("market-maker");

/** A tenant moves to `status` through the use case of the TENANTS consumer, as an event with this version would. */
const setStatus = (core: Core, status: "suspended" | "active", statusVersion: number, tenantId = TENANT_A) =>
  core.useCases.changeTenantStatus.execute({
    eventId: `status-${tenantId}-${String(statusVersion)}`,
    eventType: status === "suspended" ? TENANT_SUSPENDED_TYPE : TENANT_REACTIVATED_TYPE,
    tenantId,
    correlationId: null,
    status,
    statusVersion,
  });

/** An open market with a quoted book, and a trader who holds 500 credits. */
async function marketWithTrader(): Promise<Core> {
  const core = await createCore();
  await openMarket(core);
  await grant(core, TRADER, 500);
  return core;
}

const orderKeys = (core: Core, tenantId = TENANT_A) => (core.store.snapshot().tenantData[tenantId]?.idempotency ?? []).filter((row) => row.scope.startsWith("order:"));

describe("PlaceOrder in a suspended organization", () => {
  it("refuses with tenant_suspended and writes nothing, not even the Idempotency-Key", async () => {
    const core = await marketWithTrader();
    await setStatus(core, "suspended", 1);
    const before = core.store.snapshot();

    const refused = await order(core, TRADER, { amount: 5, key: "suspended-key-1" }).catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(TenantSuspended);
    expect(refused).toMatchObject({ kind: "forbidden", code: "tenant_suspended" });
    expect(core.store.snapshot()).toEqual(before);
    expect(orderKeys(core)).toEqual([]);
  });

  it("takes the same order again with the same key once the organization is reactivated", async () => {
    const core = await marketWithTrader();
    await setStatus(core, "suspended", 1);
    await expect(order(core, TRADER, { amount: 5, key: "suspended-key-2" })).rejects.toBeInstanceOf(TenantSuspended);

    await setStatus(core, "active", 2);
    const placed = await order(core, TRADER, { amount: 5, key: "suspended-key-2" });

    expect(placed.replayed).toBe(false);
    expect(balanceOf(core, TRADER)).toBe(495 * CREDIT);
  });

  it("stays refused while an older reactivation arrives late", async () => {
    const core = await marketWithTrader();
    await setStatus(core, "suspended", 3);

    expect(await setStatus(core, "active", 2)).toBe("stale");

    await expect(order(core, TRADER, { amount: 5 })).rejects.toBeInstanceOf(TenantSuspended);
  });

  it("refuses only the suspended tenant's orders", async () => {
    const core = await marketWithTrader();
    await openMarket(core, { marketId: MARKET_2, tenantId: TENANT_B });
    await grant(core, TRADER, 100, TENANT_B);
    await setStatus(core, "suspended", 1, TENANT_B);

    expect((await order(core, TRADER, { amount: 5 })).replayed).toBe(false);
    await expect(order(core, TRADER, { amount: 5, marketId: MARKET_2 }, TENANT_B)).rejects.toBeInstanceOf(TenantSuspended);
  });

  it("answers a key that completed before with its stored result, as it does after the orders were paused", async () => {
    const core = await marketWithTrader();
    const first = await order(core, TRADER, { amount: 5, key: "suspended-key-3" });
    await setStatus(core, "suspended", 1);

    const again = await order(core, TRADER, { amount: 5, key: "suspended-key-3" });

    expect(again).toEqual({ result: first.result, replayed: true });
    expect(balanceOf(core, TRADER)).toBe(495 * CREDIT);
  });

  it("still asks a tenant that is not set up to wait", async () => {
    const core = await createCore({ provision: false });
    const unknown = "018f3c1e-7a00-7000-8000-0000000000cc";

    await expect(core.useCases.placeOrder.execute({ actor: trader(TRADER, unknown), idempotencyKey: "unknown-key-1", marketId: MARKET_1, side: "YES", amount: 5 })).rejects.toBeInstanceOf(TenantNotReady);
  });
});

describe("what a suspended organization keeps", () => {
  it("quotes, shows the portfolio, takes deposits, debits and refunds withdrawals, settles markets and serves the bot", async () => {
    const core = await marketWithTrader();
    await order(core, TRADER, { amount: 20 });
    await setStatus(core, "suspended", 1);
    const { useCases } = core;

    const quote = await useCases.getQuote.execute({ actor: trader(), marketId: MARKET_1, side: "NO", amount: 5 });
    expect(quote.amount).toBe(5);
    const before = await useCases.getPortfolio.execute({ actor: trader() });
    expect(before.balanceMicro).toBe(480 * CREDIT);

    expect(await useCases.recordPaymentEvent.execute(depositSucceeded(core, TRADER, 50))).toBe("credited");
    const debit = { caller: serviceCaller("payments"), idempotencyKey: undefined, withdrawalId: WITHDRAWAL, tenantId: TENANT_A, userId: TRADER, amount: 30 };
    expect(await useCases.debitWithdrawal.execute(debit)).toEqual({ kind: "debited", withdrawalId: WITHDRAWAL });
    expect(balanceOf(core, TRADER)).toBe(500 * CREDIT);
    expect(await useCases.recordPaymentEvent.execute(withdrawalFailed(core, WITHDRAWAL, TRADER, 30))).toBe("refunded");
    expect(balanceOf(core, TRADER)).toBe(530 * CREDIT);

    expect((await useCases.getBotBook.execute({ caller: botCaller, marketId: MARKET_1 })).tradeSequence).toBe(1);
    await putOffers(core, MARKET_1, [{ side: "YES", priceMicro: 450_000, sharesMicro: 10 * CREDIT }]);
    await openMarket(core, { marketId: MARKET_2, creatorId: CREATOR });
    expect((await useCases.listOpenMarkets.execute({ caller: botCaller })).items.map((market) => market.marketId)).toContain(MARKET_2);

    await useCases.recordMarketEvent.execute(marketClosed(core));
    expect(await useCases.recordMarketEvent.execute(marketResolved(core, "YES"))).toBe("settled");
    expect(balanceOf(core, TRADER)).toBeGreaterThan(530 * CREDIT);
    await expectReplayEqual(core);
  });
});
