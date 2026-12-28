import { describe, expect, it } from "vitest";
import { TooManyTrades } from "../../src/usecases/errors.js";
import { CREDIT, MARKET_1, MARKET_2, TENANT_A, TENANT_B, TRADER, createCore, grant, openMarket, order, sell } from "./core.js";
import type { Core } from "./core.js";
import { closeTimeIn } from "../support/fakes.js";

const OTHER = "trader-2";
const HOUR_MS = 3_600_000;

/** Two markets that stay open for a week and two traders with 100 credits each. */
async function twoMarkets(limits: { userTradesPerDayMax?: number; tenantTradesPerDayMax?: number }): Promise<Core> {
  const core = await createCore();
  for (const marketId of [MARKET_1, MARKET_2]) await openMarket(core, { marketId, closeTime: closeTimeIn(core.clock, 7 * 24) });
  for (const user of [TRADER, OTHER]) await grant(core, user, 100);
  core.rules.rules = { ...core.rules.rules, ...limits };
  return core;
}

/** The refusal of a trade, which must leave the store as it was. */
async function refusal(core: Core, attempt: () => Promise<unknown>): Promise<TooManyTrades> {
  const before = core.store.snapshot();
  const error = await attempt().then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(TooManyTrades);
  expect(core.store.snapshot()).toEqual(before);
  return error as TooManyTrades;
}

describe("the limit of trades per day", () => {
  it("counts a trader's buys and sales in all markets together, and nobody else's", async () => {
    const core = await twoMarkets({ userTradesPerDayMax: 3 });
    await order(core, TRADER, { amount: 10 });
    await sell(core, TRADER, { sharesMicro: CREDIT });
    await order(core, TRADER, { amount: 1, marketId: MARKET_2 });

    expect(await refusal(core, () => sell(core, TRADER, { sharesMicro: CREDIT }))).toMatchObject({ kind: "too_many", code: "too_many_trades" });
    expect((await refusal(core, () => order(core, TRADER, { amount: 1, marketId: MARKET_2 }))).message).toContain("You have reached the limit of 3 trades");
    expect((await order(core, OTHER, { amount: 1 })).replayed).toBe(false);
  });

  it("counts the trades of an organization together, and those of another one apart", async () => {
    const core = await twoMarkets({ tenantTradesPerDayMax: 2 });
    await openMarket(core, { marketId: "018f3c1e-7a00-7000-8000-000000000103", tenantId: TENANT_B });
    await grant(core, TRADER, 10, TENANT_B);
    await order(core, TRADER, { amount: 1 });
    await order(core, OTHER, { amount: 1, marketId: MARKET_2 });

    expect((await refusal(core, () => order(core, OTHER, { amount: 1 }))).message).toContain("Your organization has reached the limit of 2 trades");
    expect((await order(core, TRADER, { amount: 1, marketId: "018f3c1e-7a00-7000-8000-000000000103" }, TENANT_B)).replayed).toBe(false);
  });

  it("makes room when the oldest trade is a day old, says how long that takes, and then takes the refused key", async () => {
    const core = await twoMarkets({ userTradesPerDayMax: 2 });
    await order(core, TRADER, { amount: 1 });
    core.clock.advanceMs(5 * HOUR_MS);
    await order(core, TRADER, { amount: 1 });
    core.clock.advanceMs(HOUR_MS + 500);

    const again = () => order(core, TRADER, { amount: 1, key: "one-too-many" });
    expect((await refusal(core, again)).retryAfterSeconds).toBe(18 * 3600);
    core.clock.advanceMs(18 * HOUR_MS - 501);
    expect((await refusal(core, again)).retryAfterSeconds).toBe(1);
    core.clock.tick();
    expect((await again()).replayed).toBe(false);
    // Only one place became free.
    expect((await refusal(core, () => order(core, TRADER, { amount: 1 }))).retryAfterSeconds).toBe(5 * 3600);
  });

  it("answers a repeated key with its first result when the limit is reached, and needs no place for it", async () => {
    const core = await twoMarkets({ userTradesPerDayMax: 1, tenantTradesPerDayMax: 1 });
    const first = await order(core, TRADER, { amount: 1, key: "the-only-one" });

    await refusal(core, () => order(core, TRADER, { amount: 1 }));
    expect(await order(core, TRADER, { amount: 1, key: "the-only-one" })).toEqual({ result: first.result, replayed: true });
  });

  it("follows a limit that is changed while the service runs", async () => {
    const core = await twoMarkets({ userTradesPerDayMax: 1 });
    await order(core, TRADER, { amount: 1 });
    await refusal(core, () => order(core, TRADER, { amount: 1 }));

    core.rules.rules = { ...core.rules.rules, userTradesPerDayMax: 2 };
    await order(core, TRADER, { amount: 1 });
    expect(core.store.snapshot().tenantData[TENANT_A]?.ledger.filter((event) => event.type === "SharesBought")).toHaveLength(2);
  });
});
