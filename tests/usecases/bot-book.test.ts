import { describe, expect, it } from "vitest";
import { withTrade } from "../../src/domain/market-state.js";
import type { Offer } from "../../src/domain/order-book.js";
import { ValidationFailed } from "../../src/usecases/errors.js";
import { GetBotBook } from "../../src/usecases/get-bot-book.js";
import { ListOpenMarkets } from "../../src/usecases/list-open-markets.js";
import type { Store } from "../../src/usecases/ports.js";
import { ReplaceBotOrders } from "../../src/usecases/replace-bot-orders.js";
import { decodeMarketCursor, encodeMarketCursor } from "../../src/usecases/support.js";
import { RecordingLogger, serviceCaller } from "../support/fakes.js";
import type { Core } from "./core.js";
import { CREATOR, CREDIT, DEFAULT_OFFERS, MARKET_1, MARKET_2, TENANT_A, TENANT_B, createCore, fundInput, grant, marketClosed, marketOpened, marketResolved, openMarket, putOffers, wrapRepositories } from "./core.js";

const MARKET_3 = "018f3c1e-7a00-7000-8000-000000000103";
const MARKET_4 = "018f3c1e-7a00-7000-8000-000000000104";
const caller = serviceCaller("market-maker");

const bookOf = (core: Core, marketId = MARKET_1) => core.useCases.getBotBook.execute({ caller, marketId });
const replaceOffers = (core: Core, basedOnSequence: number, offers: unknown, marketId = MARKET_1) => core.useCases.replaceBotOrders.execute({ caller, marketId, basedOnSequence, offers });
const yesAt = (priceMicro: number, sharesMicro = CREDIT): Offer => ({ side: "YES", priceMicro, sharesMicro });
const noAt = (priceMicro: number, sharesMicro = CREDIT): Offer => ({ side: "NO", priceMicro, sharesMicro });

/** The market as the tests below open it: version 1, 400000 starting price, closing a day from now, funded with 1000. */
const openedMarket = (core: Core, marketId: string, tenantId = TENANT_A) => ({
  marketId,
  tenantId,
  status: "open",
  version: 1,
  closeTime: new Date(core.clock.now().getTime() + 24 * 3_600_000),
  startingPriceMicro: 400_000,
  fundingMicro: 1000 * CREDIT,
  tradeSequence: 0,
});

/** What a trade does to the market copy; orders have their own use case. */
async function recordTrade(core: Core, marketId = MARKET_1): Promise<void> {
  const tenant = await core.store.forTenant(TENANT_A);
  await tenant?.transaction(async ({ marketStates }) => {
    const market = await marketStates.find(marketId, { lock: true });
    if (market) await marketStates.update(withTrade(market, core.clock.now()));
  });
}

/** A store that has no tenant stores, with the real registry and directory. */
const withoutTenantStores = (core: Core): Store => ({ repositories: core.store.repositories, forTenant: () => Promise.resolve(null) }) as unknown as Store;

describe("ListOpenMarkets", () => {
  const list = (core: Core, { limit, cursor }: { limit?: number; cursor?: string | null } = {}) => core.useCases.listOpenMarkets.execute({ caller, limit, cursor: cursor ?? undefined });
  const marketIds = (page: { items: Array<{ marketId: string }> }) => page.items.map((item) => item.marketId);

  /** Markets 1 and 2 belong to tenant A, market 3 to tenant B; none has offers. */
  async function threeOpenMarkets() {
    const core = await createCore();
    await openMarket(core, { marketId: MARKET_1, offers: [] });
    await openMarket(core, { marketId: MARKET_2, offers: [], creatorId: "admin-2" });
    await openMarket(core, { marketId: MARKET_3, offers: [], tenantId: TENANT_B });
    return core;
  }

  it("lists the open markets of every tenant, by tenant id and then market id", async () => {
    const core = await threeOpenMarkets();

    const page = await list(core);

    expect(page.items).toEqual([openedMarket(core, MARKET_1), openedMarket(core, MARKET_2), openedMarket(core, MARKET_3, TENANT_B)]);
    expect(page.nextCursor).toBeNull();
  });

  it("leaves out markets that are only funded, closed or resolved", async () => {
    const core = await threeOpenMarkets();
    await grant(core, "admin-3", 100);
    await core.useCases.fundMarket.execute(fundInput(MARKET_4, 100, { creatorId: "admin-3" }));
    await core.useCases.recordMarketEvent.execute(marketClosed(core, { marketId: MARKET_1 }));
    await core.useCases.recordMarketEvent.execute(marketResolved(core, "YES", { marketId: MARKET_2 }));

    expect(marketIds(await list(core))).toEqual([MARKET_3]);
  });

  it("pages with a cursor that continues after the last market, from one tenant into the next", async () => {
    // Tenant B's market id sorts before both of tenant A's, so a cursor that ordered by market id alone would skip it.
    const core = await createCore();
    await openMarket(core, { marketId: MARKET_3, offers: [] });
    await openMarket(core, { marketId: MARKET_4, offers: [], creatorId: "admin-2" });
    await openMarket(core, { marketId: MARKET_1, offers: [], tenantId: TENANT_B });

    const first = await list(core, { limit: 2 });
    const second = await list(core, { limit: 2, cursor: first.nextCursor });
    expect([marketIds(first), marketIds(second)]).toEqual([[MARKET_3, MARKET_4], [MARKET_1]]);
    expect([first.nextCursor, second.nextCursor]).toEqual([encodeMarketCursor({ tenantId: TENANT_A, marketId: MARKET_4 }), null]);

    const single = await list(core, { limit: 1 });
    expect(marketIds(await list(core, { limit: 1, cursor: single.nextCursor }))).toEqual([MARKET_4]);
    expect((await list(core, { limit: 3 })).nextCursor).toBeNull();
  });

  it("is empty without markets, and refuses a limit out of range and a cursor that names nothing (400)", async () => {
    const core = await createCore();
    const notACursor = ["not-a-cursor", "[]", "null", '{"t":"x","m":"y"}'].map((text) => Buffer.from(text).toString("base64url"));

    expect(await list(core)).toEqual({ items: [], nextCursor: null });
    for (const limit of [0, 501, 1.5]) await expect(list(core, { limit })).rejects.toMatchObject({ kind: "validation", fields: [{ field: "limit" }] });
    for (const cursor of ["!!", ...notACursor]) await expect(list(core, { cursor })).rejects.toMatchObject({ kind: "validation", fields: [{ field: "cursor" }] });
  });

  it("goes on past a tenant of the registry that has no store", async () => {
    const core = await threeOpenMarkets();
    const store = { repositories: core.store.repositories, forTenant: (tenantId: string) => (tenantId === TENANT_B ? Promise.resolve(null) : core.store.forTenant(tenantId)) } as unknown as Store;

    expect(marketIds(await new ListOpenMarkets({ store, logger: core.logger }).execute({ caller }))).toEqual([MARKET_1, MARKET_2]);
  });

  describe("with a tenant whose schema cannot be read", () => {
    const broken = new Error('relation "market_state" does not exist');
    const listWithout = (core: Core, unreadable: string[], logger: RecordingLogger) => {
      const forTenant = (tenantId: string) => (unreadable.includes(tenantId) ? Promise.reject(broken) : core.store.forTenant(tenantId));
      return new ListOpenMarkets({ store: { repositories: core.store.repositories, forTenant } as unknown as Store, logger });
    };

    it("lists the markets of the others, page after page, and logs an error that names the tenant", async () => {
      const core = await createCore();
      await openMarket(core, { marketId: MARKET_1, offers: [] });
      await openMarket(core, { marketId: MARKET_2, offers: [], tenantId: TENANT_B });
      await openMarket(core, { marketId: MARKET_3, offers: [], tenantId: TENANT_B });
      const logger = new RecordingLogger();
      const useCase = listWithout(core, [TENANT_A], logger);

      const first = await useCase.execute({ caller, limit: 1 });
      const second = await useCase.execute({ caller, limit: 1, cursor: first.nextCursor ?? undefined });

      expect([marketIds(first), marketIds(second), second.nextCursor]).toEqual([[MARKET_2], [MARKET_3], null]);
      expect(logger.lines[0]).toMatchObject({ level: "error", fields: { tenantId: TENANT_A, err: broken } });
    });

    it("fails when no tenant can be read, rather than say that no market is open", async () => {
      const core = await threeOpenMarkets();
      await expect(listWithout(core, [TENANT_A, TENANT_B], new RecordingLogger()).execute({ caller })).rejects.toBe(broken);
    });
  });

  it("writes a cursor that reads back to the same position", () => {
    const position = { tenantId: TENANT_A, marketId: MARKET_1 };

    expect(decodeMarketCursor(encodeMarketCursor(position))).toEqual(position);
    expect(decodeMarketCursor(undefined)).toBeNull();
  });

  it("refuses a cursor with an upper-case id", () => {
    const upper = encodeMarketCursor({ tenantId: TENANT_A.toUpperCase(), marketId: MARKET_1.toUpperCase() });

    expect(() => decodeMarketCursor(upper)).toThrow(ValidationFailed);
  });
});

describe("GetBotBook", () => {
  it("shows the market, what the bot account holds, its offers and both sequences", async () => {
    const core = await createCore();
    await openMarket(core);

    expect(await bookOf(core)).toEqual({
      market: openedMarket(core, MARKET_1),
      holdings: { balanceMicro: 0, yesMicro: 1000 * CREDIT, noMicro: 1000 * CREDIT },
      offers: DEFAULT_OFFERS,
      tradeSequence: 0,
      offersPricedOnSequence: 0,
      maxOffersPerSide: core.rules.rules.maxOffersPerSide,
    });
  });

  it("tells the limit the rules have at that moment, not the one at start", async () => {
    const core = await createCore();
    await openMarket(core);

    core.rules.rules = { ...core.rules.rules, maxOffersPerSide: 4 };
    expect((await bookOf(core)).maxOffersPerSide).toBe(4);
    core.rules.rules = { ...core.rules.rules, maxOffersPerSide: 7 };
    expect((await bookOf(core)).maxOffersPerSide).toBe(7);
  });

  it("keeps the sequence the offers were priced on when a trade moves the market's own", async () => {
    const core = await createCore();
    await openMarket(core);

    await recordTrade(core);

    expect(await bookOf(core)).toMatchObject({ tradeSequence: 1, offersPricedOnSequence: 0, market: { tradeSequence: 1 } });
  });

  it("has no offers, no priced sequence and no holdings for a market that is opened but not funded", async () => {
    const core = await createCore();
    await core.useCases.recordMarketEvent.execute(marketOpened(core));

    expect(await bookOf(core)).toMatchObject({ holdings: { balanceMicro: 0, yesMicro: 0, noMicro: 0 }, offers: [], offersPricedOnSequence: null, market: { fundingMicro: null } });
  });

  it("answers not found for an unknown market, for a directory entry without a copy and for a tenant without a store", async () => {
    const core = await createCore();
    await openMarket(core);
    await core.store.repositories.marketDirectory.register(MARKET_3, TENANT_A, core.clock.now());

    await expect(bookOf(core, MARKET_2)).rejects.toMatchObject({ kind: "not_found" });
    await expect(bookOf(core, MARKET_3)).rejects.toMatchObject({ kind: "not_found" });
    await expect(new GetBotBook({ store: withoutTenantStores(core), rules: core.rules }).execute({ caller, marketId: MARKET_1 })).rejects.toMatchObject({ kind: "not_found" });
  });

  it("refuses a market id that is not a UUID", async () => {
    await expect(bookOf(await createCore(), "x")).rejects.toMatchObject({ kind: "validation", fields: [{ field: "marketId" }] });
  });
});

describe("ReplaceBotOrders", () => {
  it("swaps the whole book for the new one, sorted and priced on the market's sequence, and leaves the ledger alone", async () => {
    const core = await createCore();
    await openMarket(core);
    const ledgerBefore = core.store.snapshot().tenantData[TENANT_A]?.ledger;

    const book = await replaceOffers(core, 0, [noAt(700_000, 10 * CREDIT), yesAt(350_000, 20 * CREDIT), yesAt(300_000, 30 * CREDIT)]);

    expect(book.offers).toEqual([yesAt(300_000, 30 * CREDIT), yesAt(350_000, 20 * CREDIT), noAt(700_000, 10 * CREDIT)]);
    expect(book).toMatchObject({ tradeSequence: 0, offersPricedOnSequence: 0, holdings: { yesMicro: 1000 * CREDIT } });
    expect(core.store.snapshot().tenantData[TENANT_A]?.ledger).toEqual(ledgerBefore);
    expect(core.logger.messages("info")).toContain("Bot offers replaced");
  });

  it("takes an empty list as the cancellation of every offer", async () => {
    const core = await createCore();
    await openMarket(core);

    expect(await replaceOffers(core, 0, [])).toMatchObject({ offers: [], offersPricedOnSequence: null });
    expect(core.store.snapshot().tenantData[TENANT_A]?.botOrders).toEqual([]);
  });

  it("answers a book priced on an old sequence with the current one, which is the market's and not the offers'", async () => {
    const core = await createCore();
    await openMarket(core);
    await recordTrade(core);
    const { tradeSequence, offersPricedOnSequence } = await bookOf(core);

    await expect(replaceOffers(core, offersPricedOnSequence ?? -1, DEFAULT_OFFERS)).rejects.toMatchObject({ kind: "conflict", code: "stale_sequence", details: { tradeSequence: 1 } });
    await expect(replaceOffers(core, tradeSequence + 1, DEFAULT_OFFERS)).rejects.toMatchObject({ code: "stale_sequence", details: { tradeSequence: 1 } });

    expect(await replaceOffers(core, tradeSequence, DEFAULT_OFFERS)).toMatchObject({ offersPricedOnSequence: 1 });
  });

  it("applies the offers-per-side limit that the rules have at that moment", async () => {
    const core = await createCore();
    await openMarket(core);
    const three = [yesAt(300_000), yesAt(310_000), yesAt(320_000)];

    core.rules.rules = { ...core.rules.rules, maxOffersPerSide: 2 };
    await expect(replaceOffers(core, 0, three)).rejects.toMatchObject({ kind: "validation", fields: [{ field: "offers" }] });
    core.rules.rules = { ...core.rules.rules, maxOffersPerSide: 3 };
    expect((await replaceOffers(core, 0, three)).offers).toHaveLength(3);
  });

  it("answers the limit it checked the offers against, and the book that follows tells the same", async () => {
    const core = await createCore();
    await openMarket(core);
    core.rules.rules = { ...core.rules.rules, maxOffersPerSide: 2 };

    const book = await replaceOffers(core, 0, [yesAt(300_000), yesAt(310_000)]);

    expect(book.maxOffersPerSide).toBe(2);
    expect((await bookOf(core)).maxOffersPerSide).toBe(2);
  });

  it("measures the close time after it got the lock on the market row", async () => {
    const core = await createCore();
    await openMarket(core, { closeTime: new Date(core.clock.now().getTime() + 3_600_000) });
    const waiting = wrapRepositories(core.store, (repositories) => ({
      ...repositories,
      marketStates: {
        ...repositories.marketStates,
        find: (marketId, mode) => {
          // Waiting for the lock (an order, a settlement) takes longer than the market has left.
          if (mode?.lock === true) core.clock.advanceMs(2 * 3_600_000);
          return repositories.marketStates.find(marketId, mode);
        },
      },
    }));

    const late = new ReplaceBotOrders({ ...core.deps, store: waiting, rules: core.rules }).execute({ caller, marketId: MARKET_1, basedOnSequence: 0, offers: DEFAULT_OFFERS });

    await expect(late).rejects.toMatchObject({ code: "market_not_open", message: "The market is past its close time" });
  });

  it("takes offers on a funded copy, before MarketOpened has arrived", async () => {
    const core = await createCore();
    await grant(core, CREATOR, 1000);
    await core.useCases.fundMarket.execute(fundInput());

    expect(await putOffers(core, MARKET_1, DEFAULT_OFFERS)).toMatchObject({ market: { status: "funded" }, offersPricedOnSequence: 0 });
  });

  describe("on a market that takes no offers (409 market_not_open)", () => {
    it("names the unfunded one and the one past its close time", async () => {
      const unfunded = await createCore();
      await unfunded.useCases.recordMarketEvent.execute(marketOpened(unfunded));
      await expect(replaceOffers(unfunded, 0, [])).rejects.toMatchObject({ kind: "conflict", code: "market_not_open", message: "The market is not funded yet" });

      const expired = await createCore();
      await openMarket(expired, { closeTime: new Date(expired.clock.now().getTime() + 3_600_000) });
      expired.clock.advanceMs(3_600_000);
      await expect(replaceOffers(expired, 0, [])).rejects.toMatchObject({ code: "market_not_open", message: "The market is past its close time" });
    });

    it.each([
      ["closed", marketClosed],
      ["resolved", (core: Core) => marketResolved(core, "NO")],
    ])("names the %s one by its status", async (status, event) => {
      const core = await createCore();
      await openMarket(core);
      await core.useCases.recordMarketEvent.execute(event(core));

      await expect(replaceOffers(core, 0, DEFAULT_OFFERS)).rejects.toMatchObject({ code: "market_not_open", details: { marketStatus: status } });
    });
  });

  it("refuses offers the bot account cannot back, saying what it can deliver (409 insufficient_holdings)", async () => {
    const core = await createCore();
    await openMarket(core, { credits: 100, offers: [] });

    await expect(replaceOffers(core, 0, [yesAt(500_000, 100 * CREDIT + 1)])).rejects.toMatchObject({
      kind: "conflict",
      code: "insufficient_holdings",
      details: { side: "YES", offeredMicro: 100 * CREDIT + 1, availableMicro: 100 * CREDIT },
    });
    expect(await replaceOffers(core, 0, [yesAt(500_000, 100 * CREDIT)])).toMatchObject({ offers: [{ side: "YES" }] });
  });

  it.each<[string, unknown, Record<string, unknown>]>([
    ["offers that cross", [yesAt(400_000), noAt(590_000)], { code: "crossed_offers" }],
    ["a price off the grid", [yesAt(405_000)], { fields: [{ field: "offers[0].priceMicro" }] }],
    ["a price repeated on one side", [yesAt(400_000), yesAt(400_000)], { fields: [{ field: "offers[1]" }] }],
    ["offers that are no list", "nope", { fields: [{ field: "offers" }] }],
  ])("refuses %s (400)", async (_label, offers, expected) => {
    const core = await createCore();
    await openMarket(core);

    await expect(replaceOffers(core, 0, offers)).rejects.toMatchObject({ kind: "validation", ...expected });
  });

  it("refuses a sequence that is no whole number from zero, a market id that is no UUID and a market it does not know", async () => {
    const core = await createCore();
    await openMarket(core);

    for (const sequence of [-1, 1.5, Number.NaN]) await expect(replaceOffers(core, sequence, [])).rejects.toMatchObject({ kind: "validation", fields: [{ field: "basedOnSequence" }] });
    await expect(replaceOffers(core, 0, [], "x")).rejects.toMatchObject({ kind: "validation", fields: [{ field: "marketId" }] });
    await expect(replaceOffers(core, 0, [], MARKET_2)).rejects.toMatchObject({ kind: "not_found" });
  });

  it("says the market has no bot account when the funded copy has lost it", async () => {
    const core = await createCore();
    await openMarket(core);
    const tenant = await core.store.forTenant(TENANT_A);
    await tenant?.transaction(({ accounts }) => accounts.clear());

    await expect(replaceOffers(core, 0, [])).rejects.toMatchObject({ code: "market_not_open", message: "The market has no bot account yet" });
  });

  it("answers not found when the directory names a market whose copy is gone", async () => {
    const core = await createCore();
    await core.store.repositories.marketDirectory.register(MARKET_3, TENANT_A, core.clock.now());

    await expect(replaceOffers(core, 0, [], MARKET_3)).rejects.toMatchObject({ kind: "not_found" });
  });

  it("keeps the books of two tenants apart", async () => {
    const core = await createCore();
    await openMarket(core, { marketId: MARKET_1, offers: [] });
    await openMarket(core, { marketId: MARKET_3, tenantId: TENANT_B, offers: [] });

    expect(await replaceOffers(core, 0, DEFAULT_OFFERS, MARKET_3)).toMatchObject({ market: { tenantId: TENANT_B }, offers: DEFAULT_OFFERS });
    expect((await bookOf(core, MARKET_1)).offers).toEqual([]);
  });
});
