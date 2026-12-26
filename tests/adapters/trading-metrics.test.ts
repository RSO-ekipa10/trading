import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CREATOR, MARKET_1, MARKET_2, TRADER } from "../support/fakes.js";
import { asTrader, call, createHarness, loseNextCommit, newKey, withKey } from "../support/harness.js";
import type { Harness } from "../support/harness.js";
import { samplesOf } from "../support/metrics.js";
import { CREDIT, grant, marketClosed, openMarket } from "../usecases/core.js";

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
  await openMarket(h.core);
  await grant(h.core, TRADER, 500);
});
afterEach(() => h.close());

const post = (path: "orders" | "sales", body: Record<string, unknown>, key = newKey(h.core)) =>
  call(h, "POST", `/v1/trading/${path}`, { user: asTrader(), headers: withKey(key), body: { marketId: MARKET_1, side: "YES", ...body } });
const buy = (patch: Record<string, unknown> = {}, key?: string) => post("orders", { amount: 10, ...patch }, key);
const sell = (patch: Record<string, unknown> = {}, key?: string) => post("sales", { sharesMicro: 10 * CREDIT, ...patch }, key);

const trades = () => samplesOf(h.registry, "trading_trades_total");
const refusals = async () => (await samplesOf(h.registry, "trading_orders_refused_total")).map(({ labels, value }) => ({ ...labels, value }));

describe("the counters of trades", () => {
  it("show both kinds at zero before the first trade", async () => {
    expect(await trades()).toEqual([
      { labels: { kind: "buy" }, value: 0 },
      { labels: { kind: "sale" }, value: 0 },
    ]);
  });

  it("count an executed order and sale once, and not the answers repeated from their keys", async () => {
    const [orderKey, saleKey] = [newKey(h.core), newKey(h.core)];
    const answers = [await buy({}, orderKey), await buy({}, orderKey), await sell({}, saleKey), await sell({}, saleKey)];

    expect(answers.map((answer) => answer.status)).toEqual([201, 200, 201, 200]);
    expect(await trades()).toEqual([
      { labels: { kind: "buy" }, value: 1 },
      { labels: { kind: "sale" }, value: 1 },
    ]);
    expect(await refusals()).toEqual([]);
  });

  it("count a refused order and sale under the code the caller got, and no trade", async () => {
    await buy({ amount: 10_000 });
    await sell();
    h.core.rules.rules.ordersEnabled = false;
    await sell();

    expect(await refusals()).toEqual([
      { kind: "buy", reason: "insufficient_credits", market_status: "none", value: 1 },
      { kind: "sale", reason: "insufficient_shares", market_status: "none", value: 1 },
      { kind: "sale", reason: "orders_paused", market_status: "none", value: 1 },
    ]);
    expect((await trades()).map((sample) => sample.value)).toEqual([0, 0]);
  });

  it("name the status of a market that takes no trades", async () => {
    await openMarket(h.core, { marketId: MARKET_2, creatorId: `${CREATOR}-2` });
    await h.core.useCases.recordMarketEvent.execute(marketClosed(h.core, { marketId: MARKET_2 }));

    expect((await buy({ marketId: MARKET_2 })).body).toMatchObject({ code: "market_not_open" });

    expect(await refusals()).toEqual([{ kind: "buy", reason: "market_not_open", market_status: "closed", value: 1 }]);
  });

  it.each([
    ["an order", buy, {}],
    ["a sale", sell, {}],
  ] as const)("do not call %s refused whose commit got no answer: it was executed, and the repeat with its key says so", async (_what, trade, patch) => {
    if (trade === sell) await buy();
    const key = newKey(h.core);
    const tradesBefore = await trades();
    const events = () => h.core.store.repositories.outbox.claimBatch(50);
    const written = (await events()).length;
    loseNextCommit(h.core);

    expect(await trade(patch, key)).toMatchObject({ status: 503, headers: { "retry-after": "5" }, body: { code: "database_unavailable" } });
    expect((await trade(patch, key)).status).toBe(200);

    expect(await refusals()).toEqual([]);
    expect(await trades()).toEqual(tradesBefore);
    expect((await events()).length).toBe(written + 1);
  });

  it("count a fault of the service as internal_error", async () => {
    vi.spyOn(h.core.store, "forTenant").mockRejectedValueOnce(new Error("the database is gone"));

    expect((await sell()).status).toBe(500);

    expect(await refusals()).toEqual([{ kind: "sale", reason: "internal_error", market_status: "none", value: 1 }]);
  });
});
