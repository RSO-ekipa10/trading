import { describe, expect, it } from "vitest";
import { UseCaseError } from "../../src/usecases/errors.js";
import type { Outcome, Side } from "../../src/domain/units.js";
import { CREDIT, MARKET_1, TENANT_A, accountsOf, createCore, expectReplayEqual, grant, marketResolved, openMarket, order, putOffers, sell, systemValue } from "./core.js";

const RUNS = 30;
const STEPS = 40;
const TRADERS = ["trader-1", "trader-2", "trader-3"];
const GRANTED = 500;

/** A small seeded generator (mulberry32), so that a failing run can be repeated. */
function random(seed: number): (bound: number) => number {
  let state = seed;
  return (bound) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return (((mixed ^ (mixed >>> 14)) >>> 0) % bound) | 0;
  };
}

/** Refusals are part of the run (too few offers, shares or credits); anything else fails it. */
async function attempt<T>(work: Promise<T>): Promise<T | null> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof UseCaseError) return null;
    throw error;
  }
}

async function run(seed: number): Promise<{ sales: number }> {
  const next = random(seed);
  const core = await createCore();
  await openMarket(core);
  for (const userId of TRADERS) await grant(core, userId, GRANTED);
  const value = systemValue(core);
  /** What each trader paid less what its sales brought, by its own answers. */
  const net = new Map(TRADERS.map((userId) => [userId, 0]));
  let sales = 0;

  for (let step = 0; step < STEPS; step += 1) {
    const userId = TRADERS[next(TRADERS.length)] ?? "";
    const side: Side = next(2) === 0 ? "YES" : "NO";
    const action = next(5);
    if (action === 0) {
      // Prices move, so sales win and lose.
      const price = (next(19) + 1) * 50_000;
      const size = (next(100) + 1) * CREDIT;
      await attempt(putOffers(core, MARKET_1, [{ side: "YES", priceMicro: price, sharesMicro: size }, { side: "NO", priceMicro: 1_000_000 - price, sharesMicro: size }]));
    } else if (action <= 2) {
      const placed = await attempt(order(core, userId, { side, amount: next(30) + 1 }));
      if (placed) net.set(userId, (net.get(userId) ?? 0) + placed.result.costMicro);
    } else {
      const held = accountsOf(core).find((account) => account.streamId === `account:${userId}`)?.positions[MARKET_1];
      const holding = (side === "YES" ? held?.yesMicro : held?.noMicro) ?? 0;
      if (holding === 0) continue;
      // Everything, or an odd part of it, so that costs have to round.
      const sharesMicro = next(3) === 0 ? holding : next(holding) + 1;
      const sold = await attempt(sell(core, userId, { side, sharesMicro }));
      if (sold) {
        sales += 1;
        net.set(userId, (net.get(userId) ?? 0) - sold.result.proceedsMicro);
      }
    }
    expect(systemValue(core), `seed ${seed}, step ${step}`).toBe(value);
  }

  const outcome: Outcome = (["YES", "NO", "INVALID"] as const)[seed % 3] ?? "INVALID";
  await core.useCases.recordMarketEvent.execute(marketResolved(core, outcome));

  expect(systemValue(core), `seed ${seed}, ${outcome}`).toBe(value);
  expect(accountsOf(core, TENANT_A).flatMap((account) => Object.values(account.positions))).toEqual([]);
  await expectReplayEqual(core);
  if (outcome === "INVALID") {
    const claims = [...net.values()].reduce((sum, paid) => sum + Math.max(0, paid), 0);
    const refunds = core.store.snapshot().tenantData[TENANT_A]?.ledger.flatMap((event) => (event.type === "PositionRefunded" ? [event] : [])) ?? [];
    const refunded = refunds.reduce((sum, event) => sum + event.data.refundMicro, 0);
    expect(refunded).toBeLessThanOrEqual(claims);
    for (const { streamId, data } of refunds) {
      // The ledger's sums are what the traders' own answers added up to.
      const paid = net.get(streamId.slice("account:".length)) ?? 0;
      expect(data.paidMicro - data.returnedMicro, `seed ${seed}, ${streamId}`).toBe(paid);
      expect(data.refundMicro, `seed ${seed}, ${streamId}`).toBeLessThanOrEqual(Math.max(0, paid));
      // Cut only when the market held less than all claims, and then by no more than the same share for everyone.
      if (refunded === claims) expect(data.refundMicro).toBe(Math.max(0, paid));
    }
  }
  return { sales };
}

describe("buys and sales in random order, then a resolution (seeded)", () => {
  it(`keeps every microcredit over ${RUNS} runs of ${STEPS} steps`, async () => {
    let sales = 0;
    for (let seed = 1; seed <= RUNS; seed += 1) sales += (await run(seed)).sales;
    // The runs are worth nothing if hardly anything sells.
    expect(sales).toBeGreaterThan(RUNS * 3);
  });
});
