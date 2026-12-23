import { describe, expect, it } from "vitest";
import { DomainError } from "../../src/domain/errors.js";
import {
  applyClosed,
  applyOpened,
  applyResolved,
  assertOffersAccepted,
  assertTradable,
  markSettled,
  needsSettlement,
  newFundedMarket,
  offerRefusal,
  recordFunding,
  tradingRefusal,
  withTrade,
} from "../../src/domain/market-state.js";
import type { MarketState, OpenedFacts } from "../../src/domain/market-state.js";
import { CREATOR, MARKET_1 } from "../support/fakes.js";

const SHARE = 1_000_000;
const NOW = new Date("2026-11-01T10:00:00.000Z");
const CLOSE = new Date("2026-11-02T10:00:00.000Z");
const NO_SUMMARY = { payoutTotalMicro: 0, payoutCount: 0, botPayoutMicro: 0, returnedToCreatorMicro: 0 };

const opened = (version = 1): OpenedFacts => ({
  marketId: MARKET_1,
  version,
  question: "Will it rain?",
  closeTime: CLOSE,
  startingPriceMicro: 500_000,
  creatorId: CREATOR,
  openedAt: NOW,
});
const closedAt = (version: number) => ({ marketId: MARKET_1, version, closedAt: NOW });
const resolvedAs = (version: number, outcome: "YES" | "NO" | "INVALID" = "YES") => ({ marketId: MARKET_1, version, outcome, resolvedAt: NOW, creatorId: CREATOR });

const funded = (): MarketState => newFundedMarket(MARKET_1, CREATOR, SHARE, NOW);
/** Opened with no funding yet. */
const openUnfunded = (): MarketState => applyOpened(null, opened(), NOW).state;
const openFunded = (): MarketState => applyOpened(funded(), opened(), NOW).state;

function thrown(work: () => unknown): DomainError | undefined {
  try {
    work();
  } catch (error) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  return undefined;
}

describe("arrival order of funding and MarketOpened", () => {
  it("funding first leaves a funded copy that MarketOpened then opens", () => {
    const copy = newFundedMarket(MARKET_1, CREATOR, 30 * SHARE, NOW);
    expect(copy).toMatchObject({ status: "funded", version: 0, fundingMicro: 30 * SHARE, tradeSequence: 0, question: null });
    const result = applyOpened(copy, opened(3), NOW);
    expect(result.kind).toBe("applied");
    expect(result.state).toMatchObject({ status: "open", version: 3, question: "Will it rain?", startingPriceMicro: 500_000, fundingMicro: 30 * SHARE });
  });

  it("MarketOpened first leaves an unfunded copy that the funding call then funds", () => {
    const copy = openUnfunded();
    expect(copy).toMatchObject({ status: "open", fundingMicro: null, creatorId: CREATOR });
    const funded = recordFunding(copy, "someone-else", 30 * SHARE, NOW);
    expect(funded).toMatchObject({ status: "open", fundingMicro: 30 * SHARE, fundedAt: NOW, creatorId: CREATOR });
    expect(tradingRefusal(funded, NOW)).toBeNull();
  });

  it("cannot be funded twice", () => {
    expect(thrown(() => recordFunding(openFunded(), CREATOR, 1, NOW))?.code).toBe("invariant_violated");
  });

  it("cannot be funded after it is closed or resolved", () => {
    const closed = applyClosed(openUnfunded(), closedAt(2), NOW).state;
    const resolved = applyResolved(closed, resolvedAs(3), NOW).state;
    expect(thrown(() => recordFunding(closed, CREATOR, 1, NOW))?.code).toBe("market_closed");
    expect(thrown(() => recordFunding(resolved, CREATOR, 1, NOW))?.code).toBe("market_closed");
  });
});

describe("version guard (DM-04)", () => {
  it("treats an event with the stored or a lower version as stale and returns the copy untouched", () => {
    const open = openUnfunded();
    expect(applyOpened(open, opened(1), NOW)).toEqual({ state: open, kind: "stale" });
    expect(applyOpened(open, opened(0), NOW).state).toBe(open);
  });

  it("moves forward through closed to resolved", () => {
    const closed = applyClosed(openUnfunded(), closedAt(4), NOW);
    expect(closed.kind).toBe("applied");
    expect(closed.state).toMatchObject({ status: "closed", version: 4, closedAt: NOW });
    const resolved = applyResolved(closed.state, resolvedAs(5, "NO"), NOW);
    expect(resolved.state).toMatchObject({ status: "resolved", version: 5, outcome: "NO", resolvedAt: NOW });
  });

  it("resolves as INVALID like any outcome, and nothing turns it into another one", () => {
    const resolved = applyResolved(openUnfunded(), resolvedAs(3, "INVALID"), NOW).state;
    expect(resolved).toMatchObject({ status: "resolved", version: 3, outcome: "INVALID" });
    expect(applyResolved(resolved, resolvedAs(4, "YES"), NOW)).toEqual({ state: resolved, kind: "stale" });
  });

  it("applies a close or resolution to a market that trading has not seen open", () => {
    expect(applyClosed(null, closedAt(4), NOW).state).toMatchObject({ status: "closed", version: 4, creatorId: null });
    expect(applyResolved(null, resolvedAs(5), NOW).state).toMatchObject({ status: "resolved", creatorId: CREATOR });
  });

  it("ignores a repeated or older event after a close", () => {
    const closed = applyClosed(openUnfunded(), closedAt(4), NOW).state;
    expect(applyOpened(closed, opened(3), NOW).kind).toBe("stale");
    expect(applyClosed(closed, closedAt(4), NOW).kind).toBe("stale");
  });

  it("never moves back to an earlier status, even with a higher version", () => {
    const closed = applyClosed(openUnfunded(), closedAt(4), NOW).state;
    const late = applyOpened(closed, opened(9), NOW);
    expect(late.state).toMatchObject({ status: "closed", version: 4 });
    const resolved = applyResolved(closed, resolvedAs(5), NOW).state;
    expect(applyClosed(resolved, closedAt(9), NOW)).toEqual({ state: resolved, kind: "stale" });
  });

  it("keeps a resolved copy final, whatever arrives later", () => {
    const resolved = applyResolved(openUnfunded(), resolvedAs(5, "NO"), NOW).state;
    expect(applyResolved(resolved, resolvedAs(5, "YES"), NOW).kind).toBe("stale");
    expect(applyResolved(resolved, resolvedAs(8, "YES"), NOW)).toEqual({ state: resolved, kind: "stale" });
    expect(resolved.outcome).toBe("NO");
  });

  it("keeps the creator the funding call or MarketOpened gave", () => {
    const first = newFundedMarket(MARKET_1, "funder", SHARE, NOW);
    expect(applyOpened(first, opened(), NOW).state.creatorId).toBe("funder");
    expect(applyResolved(first, resolvedAs(2), NOW).state.creatorId).toBe("funder");
  });
});

describe("a late MarketOpened for a copy first seen as closed", () => {
  const closedFirst = () => applyClosed(null, closedAt(4), NOW).state;

  it("fills in the static fields without reopening the market", () => {
    expect(closedFirst().creatorId).toBeNull();
    const filled = applyOpened(closedFirst(), opened(), NOW);
    expect(filled.kind).toBe("filled");
    expect(filled.state).toMatchObject({ status: "closed", version: 4, question: "Will it rain?", creatorId: CREATOR, closeTime: CLOSE, startingPriceMicro: 500_000, openedAt: NOW });
  });

  it("keeps values that are set and reports a second fill as stale", () => {
    const filled = applyOpened(closedFirst(), opened(), NOW).state;
    const again = applyOpened(filled, { ...opened(), question: "Another?", creatorId: "other" }, NOW);
    expect(again).toEqual({ state: filled, kind: "stale" });
  });

  it("fills only the fields that are still empty", () => {
    const partly = { ...closedFirst(), creatorId: "kept" };
    const filled = applyOpened(partly, opened(), NOW).state;
    expect(filled).toMatchObject({ creatorId: "kept", question: "Will it rain?" });
  });
});

describe("orders and offers", () => {
  it("lets the bot place offers on a funded copy before MarketOpened, while orders wait for open", () => {
    const copy = funded();
    expect(offerRefusal(copy, NOW)).toBeNull();
    expect(tradingRefusal(copy, NOW)).toBe("The market is not open yet");
    expect(thrown(() => assertOffersAccepted(copy, NOW))).toBeUndefined();
    expect(thrown(() => assertTradable(copy, NOW))?.code).toBe("market_not_open");
  });

  it("accepts both on an open funded market until its close time", () => {
    const open = openFunded();
    expect([offerRefusal(open, NOW), tradingRefusal(open, NOW)]).toEqual([null, null]);
    expect(thrown(() => assertTradable(open, NOW))).toBeUndefined();
  });

  it("refuses both at the close time and after it", () => {
    const open = openFunded();
    for (const at of [CLOSE, new Date(CLOSE.getTime() + 1)]) {
      expect(offerRefusal(open, at)).toBe("The market is past its close time");
      expect(tradingRefusal(open, at)).toBe("The market is past its close time");
    }
    expect(thrown(() => assertTradable(open, CLOSE))?.code).toBe("market_not_open");
    expect(offerRefusal(open, new Date(CLOSE.getTime() - 1))).toBeNull();
  });

  it("accepts neither on an open copy that was never funded", () => {
    const open = openUnfunded();
    expect(offerRefusal(open, NOW)).toBe("The market is not funded yet");
    expect(tradingRefusal(open, NOW)).toBe("The market is not funded yet");
  });

  it("refuses both once closed or resolved, and puts the market status in the details", () => {
    const closed = applyClosed(openFunded(), closedAt(2), NOW).state;
    const resolved = applyResolved(closed, resolvedAs(3), NOW).state;
    for (const copy of [closed, resolved]) {
      expect(offerRefusal(copy, NOW)).toBe(`The market is ${copy.status}`);
      expect(tradingRefusal(copy, NOW)).toBe(`The market is ${copy.status}`);
      const refusal = thrown(() => assertOffersAccepted(copy, NOW));
      expect(refusal?.code).toBe("market_not_open");
      expect(refusal?.details).toEqual({ marketStatus: copy.status });
    }
  });

  it("still takes offers on a funded copy without a close time", () => {
    expect(offerRefusal({ ...funded(), closeTime: null }, CLOSE)).toBeNull();
  });
});

describe("trades and settlement", () => {
  it("counts trades", () => {
    expect(withTrade(withTrade(openFunded(), NOW), NOW).tradeSequence).toBe(2);
  });

  it("is settled once, after it is resolved", () => {
    const open = openFunded();
    expect(needsSettlement(open)).toBe(false);
    expect(thrown(() => markSettled(open, NO_SUMMARY, NOW))?.code).toBe("invariant_violated");

    const resolved = applyResolved(open, resolvedAs(5), NOW).state;
    expect(needsSettlement(resolved)).toBe(true);
    const settled = markSettled(resolved, { payoutTotalMicro: 7, payoutCount: 1, botPayoutMicro: 3, returnedToCreatorMicro: 9 }, NOW);
    expect(settled).toMatchObject({ settledAt: NOW, payoutTotalMicro: 7, returnedMicro: 9 });
    expect(needsSettlement(settled)).toBe(false);
    expect(thrown(() => markSettled(settled, NO_SUMMARY, NOW))?.code).toBe("invariant_violated");
  });
});
