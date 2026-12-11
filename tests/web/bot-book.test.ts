import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withTrade } from "../../src/domain/market-state.js";
import { CREDIT, DEFAULT_OFFERS, MARKET_1, MARKET_2, TENANT_A, TENANT_B, marketClosed, openMarket } from "../usecases/core.js";
import { callInternal, createHarness, expectInternalContract, signService } from "../support/harness.js";
import type { Harness } from "../support/harness.js";

const MARKET_3 = "018f3c1e-7a00-7000-8000-000000000103";
const BOOK = (marketId: string) => `/v1/internal/markets/${marketId}/bot-book`;
const ORDERS = (marketId: string) => `/v1/internal/markets/${marketId}/bot-orders`;
const BOOK_PATH = "/v1/internal/markets/{marketId}/bot-book";
const ORDERS_PATH = "/v1/internal/markets/{marketId}/bot-orders";
const LIST_PATH = "/v1/internal/markets";

let h: Harness;
let token: string;
beforeAll(async () => {
  h = await createHarness();
  token = await signService("market-maker");
});
afterAll(async () => {
  await h.close();
});

const getAs = (url: string) => callInternal(h, "GET", url, { token });
const putOffers = (marketId: string, body: unknown) => callInternal(h, "PUT", ORDERS(marketId), { token, body });
const jsonOffer = (side: string, priceMicro: number, sharesMicro = CREDIT) => ({ side, priceMicro, sharesMicro });

describe("GET /v1/internal/markets", () => {
  it("lists open markets with their times as ISO strings, and pages through them", async () => {
    await openMarket(h.core, { marketId: MARKET_1, offers: [] });
    await openMarket(h.core, { marketId: MARKET_2, offers: [], creatorId: "admin-2" });
    await openMarket(h.core, { marketId: MARKET_3, offers: [], tenantId: TENANT_B });

    const all = await getAs("/v1/internal/markets?status=open");
    expect(all.status).toBe(200);
    expect(all.body?.["nextCursor"]).toBeNull();
    expect(all.body?.["items"][0]).toEqual({
      marketId: MARKET_1,
      tenantId: TENANT_A,
      status: "open",
      version: 1,
      closeTime: new Date(h.core.clock.now().getTime() + 24 * 3_600_000).toISOString(),
      startingPriceMicro: 400_000,
      fundingMicro: 1000 * CREDIT,
      tradeSequence: 0,
    });
    expectInternalContract(LIST_PATH, "GET", all);

    const first = await getAs("/v1/internal/markets?status=open&limit=2");
    expect(first.body?.["items"].map((market: { marketId: string }) => market.marketId)).toEqual([MARKET_1, MARKET_2]);
    expectInternalContract(LIST_PATH, "GET", first);
    const second = await getAs(`/v1/internal/markets?status=open&limit=2&cursor=${first.body?.["nextCursor"]}`);
    expect(second.body?.["items"].map((market: { marketId: string }) => market.marketId)).toEqual([MARKET_3]);
    expect(second.body?.["nextCursor"]).toBeNull();
  });

  it("answers 400 for a status other than open, a missing status, other query members, a limit out of range and a bad cursor", async () => {
    for (const query of ["status=closed", "", "status=open&x=1", "status=open&limit=0", "status=open&limit=501", "status=open&limit=ten", "status=open&cursor=", "status=open&cursor=nonsense"]) {
      const answer = await getAs(`/v1/internal/markets?${query}`);
      expect(answer.status, query).toBe(400);
      expect(answer.body, query).toMatchObject({ code: "validation_failed" });
      expectInternalContract(LIST_PATH, "GET", answer);
    }
  });
});

describe("GET bot-book", () => {
  it("answers the bot's book with the offers and both sequences, for the market id in any case", async () => {
    const answer = await getAs(BOOK(MARKET_1.toUpperCase()));

    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({
      market: expect.objectContaining({ marketId: MARKET_1, tenantId: TENANT_A, status: "open", tradeSequence: 0 }),
      holdings: { balanceMicro: 0, yesMicro: 1000 * CREDIT, noMicro: 1000 * CREDIT },
      offers: [],
      tradeSequence: 0,
      offersPricedOnSequence: null,
      maxOffersPerSide: h.core.rules.rules.maxOffersPerSide,
    });
    expectInternalContract(BOOK_PATH, "GET", answer);
  });

  it("answers 404 for an unknown market and 400 for an id that is not a UUID", async () => {
    const unknown = await getAs(BOOK("018f3c1e-7a00-7000-8000-0000000009ff"));
    expect(unknown.status).toBe(404);
    expect(unknown.body).toMatchObject({ code: "not_found" });
    expectInternalContract(BOOK_PATH, "GET", unknown);

    const malformed = await getAs(BOOK("not-a-uuid"));
    expect(malformed.status).toBe(400);
    expectInternalContract(BOOK_PATH, "GET", malformed);
  });
});

describe("PUT bot-orders", () => {
  it("replaces the book and answers it, written in the order of the contract", async () => {
    const answer = await putOffers(MARKET_1, { basedOnSequence: 0, offers: [jsonOffer("NO", 600_000), ...DEFAULT_OFFERS.slice(0, 2)] });

    expect(answer.status).toBe(200);
    expect(answer.body?.["offers"]).toEqual([
      { side: "YES", priceMicro: 400_000, sharesMicro: 100 * CREDIT },
      { side: "YES", priceMicro: 450_000, sharesMicro: 200 * CREDIT },
      { side: "NO", priceMicro: 600_000, sharesMicro: CREDIT },
    ]);
    expect(answer.body).toMatchObject({ tradeSequence: 0, offersPricedOnSequence: 0, maxOffersPerSide: h.core.rules.rules.maxOffersPerSide });
    expect(Object.keys(answer.body ?? {})).toEqual(["market", "holdings", "offers", "tradeSequence", "offersPricedOnSequence", "maxOffersPerSide"]);
    expectInternalContract(ORDERS_PATH, "PUT", answer);
    expect((await getAs(BOOK(MARKET_1))).body?.["offers"]).toHaveLength(3);
  });

  it("answers 409 stale_sequence with the current sequence once a trade has happened", async () => {
    const tenant = await h.core.store.forTenant(TENANT_A);
    await tenant?.transaction(async ({ marketStates }) => {
      const market = await marketStates.find(MARKET_1, { lock: true });
      if (market) await marketStates.update(withTrade(market, h.core.clock.now()));
    });

    const stale = await putOffers(MARKET_1, { basedOnSequence: 0, offers: [] });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: "stale_sequence", tradeSequence: 1 });
    expectInternalContract(ORDERS_PATH, "PUT", stale);

    expect((await putOffers(MARKET_1, { basedOnSequence: 1, offers: [] })).status).toBe(200);
  });

  it("answers 409 market_not_open for a closed market, with its status", async () => {
    await h.core.useCases.recordMarketEvent.execute(marketClosed(h.core, { marketId: MARKET_2 }));

    const answer = await putOffers(MARKET_2, { basedOnSequence: 0, offers: [] });
    expect(answer.status).toBe(409);
    expect(answer.body).toMatchObject({ code: "market_not_open", status: 409, marketStatus: "closed" });
    expectInternalContract(ORDERS_PATH, "PUT", answer);
  });

  it("answers 409 insufficient_holdings with the sides and amounts", async () => {
    const answer = await putOffers(MARKET_3, { basedOnSequence: 0, offers: [jsonOffer("YES", 500_000, 1000 * CREDIT + 1)] });

    expect(answer.status).toBe(409);
    expect(answer.body).toMatchObject({ code: "insufficient_holdings", side: "YES", offeredMicro: 1000 * CREDIT + 1, availableMicro: 1000 * CREDIT });
    expectInternalContract(ORDERS_PATH, "PUT", answer);
  });

  it("answers 400 for crossed offers with their own code, and for offers the domain refuses", async () => {
    const crossed = await putOffers(MARKET_3, { basedOnSequence: 0, offers: [jsonOffer("YES", 400_000), jsonOffer("NO", 590_000)] });
    expect(crossed.status).toBe(400);
    expect(crossed.body).toMatchObject({ code: "crossed_offers", errors: [{ field: "offers" }] });
    expectInternalContract(ORDERS_PATH, "PUT", crossed);

    const repeated = await putOffers(MARKET_3, { basedOnSequence: 0, offers: [jsonOffer("YES", 400_000), jsonOffer("YES", 400_000)] });
    expect(repeated.status).toBe(400);
    expect(repeated.body).toMatchObject({ code: "validation_failed", errors: [{ field: "offers[1]" }] });

    h.core.rules.rules = { ...h.core.rules.rules, maxOffersPerSide: 1 };
    const tooMany = await putOffers(MARKET_3, { basedOnSequence: 0, offers: [jsonOffer("YES", 300_000), jsonOffer("YES", 310_000)] });
    expect(tooMany.status).toBe(400);
    expect(tooMany.body).toMatchObject({ errors: [{ field: "offers" }] });
  });

  it("answers 400 for a body that does not have the shape of the contract, naming the fields", async () => {
    const bodies: Array<[string, unknown, string[]]> = [
      ["no sequence", { offers: [] }, ["basedOnSequence"]],
      ["a negative sequence", { basedOnSequence: -1, offers: [] }, ["basedOnSequence"]],
      ["a sequence as text", { basedOnSequence: "0", offers: [] }, ["basedOnSequence"]],
      ["offers that are not a list", { basedOnSequence: 0, offers: "x" }, ["offers"]],
      ["an extra member", { basedOnSequence: 0, offers: [], note: "hi" }, ["note"]],
      ["an offer off the grid", { basedOnSequence: 0, offers: [jsonOffer("YES", 405_000)] }, ["offers.0.priceMicro"]],
      ["an offer of no shares", { basedOnSequence: 0, offers: [jsonOffer("YES", 400_000, 0)] }, ["offers.0.sharesMicro"]],
      ["an unknown side", { basedOnSequence: 0, offers: [jsonOffer("MAYBE", 400_000)] }, ["offers.0.side"]],
      ["more than 100 offers", { basedOnSequence: 0, offers: Array.from({ length: 101 }, () => jsonOffer("YES", 400_000)) }, ["offers"]],
    ];
    for (const [label, body, fields] of bodies) {
      const answer = await putOffers(MARKET_3, body);
      expect(answer.status, label).toBe(400);
      expect((answer.body?.["errors"] as Array<{ field: string }>).map((issue) => issue.field), label).toEqual(fields);
      expectInternalContract(ORDERS_PATH, "PUT", answer);
    }
  });

  it("answers 404 for an unknown market", async () => {
    const answer = await putOffers("018f3c1e-7a00-7000-8000-0000000009ff", { basedOnSequence: 0, offers: [] });
    expect(answer.status).toBe(404);
    expectInternalContract(ORDERS_PATH, "PUT", answer);
  });
});
