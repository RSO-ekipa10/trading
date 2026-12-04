import { describe, expect, it } from "vitest";
import { DomainError } from "../../src/domain/errors.js";
import {
  applyClosed,
  applyOpened,
  applyResolved,
  assertOffersAccepted,
  assertTradable,
  newFundedMarket,
  offerRefusal,
  tradingRefusal,
} from "../../src/domain/market-state.js";
import type { MarketState } from "../../src/domain/market-state.js";
import { CREATOR, MARKET_1 } from "../support/fakes.js";

const NOW = new Date("2026-11-01T10:00:00.000Z");
const CLOSE = new Date("2026-11-02T10:00:00.000Z");
const opened = { marketId: MARKET_1, version: 1, question: "Will it rain?", closeTime: CLOSE, startingPriceMicro: 500_000, creatorId: CREATOR, openedAt: NOW };

function funded(): MarketState {
  return newFundedMarket(MARKET_1, CREATOR, 1_000_000, NOW);
}

function codeOf(work: () => void): string | null {
  try {
    work();
    return null;
  } catch (error) {
    return error instanceof DomainError ? error.code : "other";
  }
}

describe("orders and offers on the market copy", () => {
  it("lets the bot place offers on a funded copy before MarketOpened, while orders wait for open", () => {
    const state = funded();
    expect(offerRefusal(state, NOW)).toBeNull();
    expect(tradingRefusal(state, NOW)).toBe("The market is not open yet");
    expect(codeOf(() => assertOffersAccepted(state, NOW))).toBeNull();
    expect(codeOf(() => assertTradable(state, NOW))).toBe("market_not_open");
  });

  it("accepts both once the funded market is open and before its close time", () => {
    const open = applyOpened(funded(), opened, NOW).state;
    expect(open.status).toBe("open");
    expect(offerRefusal(open, NOW)).toBeNull();
    expect(tradingRefusal(open, NOW)).toBeNull();
    expect(offerRefusal(open, CLOSE)).toBe("The market is past its close time");
    expect(tradingRefusal(open, CLOSE)).toBe("The market is past its close time");
  });

  it("refuses offers and orders on an open copy that was never funded", () => {
    const open = applyOpened(null, opened, NOW).state;
    expect(offerRefusal(open, NOW)).toBe("The market is not funded yet");
    expect(tradingRefusal(open, NOW)).toBe("The market is not funded yet");
  });

  it("refuses offers and orders once the market is closed or resolved, with the status in the details", () => {
    const open = applyOpened(funded(), opened, NOW).state;
    const closed = applyClosed(open, { marketId: MARKET_1, version: 2, closedAt: NOW }, NOW).state;
    const resolved = applyResolved(closed, { marketId: MARKET_1, version: 3, outcome: "YES", resolvedAt: NOW, creatorId: CREATOR }, NOW).state;
    for (const state of [closed, resolved]) {
      expect(offerRefusal(state, NOW)).toBe(`The market is ${state.status}`);
      expect(codeOf(() => assertOffersAccepted(state, NOW))).toBe("market_not_open");
    }
    let refusal: unknown;
    try {
      assertOffersAccepted(closed, NOW);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(DomainError);
    expect((refusal as DomainError).details).toEqual({ status: "closed" });
  });
});
