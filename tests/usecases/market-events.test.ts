import { describe, expect, it } from "vitest";
import { evolveAll } from "../../src/domain/ledger.js";
import type { LedgerEvent } from "../../src/domain/ledger.js";
import { RecordMarketEvent } from "../../src/usecases/record-market-event.js";
import { MARKET_EVENTS_CONSUMER } from "../../src/usecases/support.js";
import { CREATOR, CREDIT, MARKET_1, MARKET_2, TENANT_A, TENANT_B, TRADER, balanceOf, createCore, expectReplayEqual, fundInput, grant, marketClosed, marketOpened, marketResolved, systemValue, wrapRepositories } from "./core.js";
import type { Core } from "./core.js";

const stateOf = (core: Core, marketId = MARKET_1) => core.store.snapshot().tenantData[TENANT_A]?.marketStates.find((market) => market.marketId === marketId);
const ledgerOf = (core: Core) => core.store.snapshot().tenantData[TENANT_A]?.ledger ?? [];
const settledEvents = (core: Core) => core.store.snapshot().outbox.filter((row) => row.type === "si.chance.trading.MarketSettled.v1");
const noPositions = (core: Core) => core.store.snapshot().tenantData[TENANT_A]?.accounts.every((account) => Object.keys(account.positions).length === 0 || account.kind === "bot");

/** Funds the market from a creator with `credits` and opens it. */
async function openedMarket(core: Core, credits = 1000, marketId = MARKET_1): Promise<void> {
  await grant(core, CREATOR, credits);
  await core.useCases.fundMarket.execute(fundInput(marketId, credits));
  await core.useCases.recordMarketEvent.execute(marketOpened(core, { marketId }));
}

/** A trader buys `shares` YES for `cost`: both ledger streams and both projections, as a buy would write them. */
async function tradeYes(core: Core, userId: string, shares: number, cost: number, tradeId: string, marketId = MARKET_1): Promise<void> {
  const tenant = await core.store.forTenant(TENANT_A);
  const { ledger, accounts } = tenant!.repositories;
  const now = core.clock.now();
  const meta = { correlationId: "c", causationId: "k", actor: userId };
  const trader = await accounts.load(`account:${userId}`);
  const bot = await accounts.load(`bot:${marketId}`);
  const buy: LedgerEvent = { type: "SharesBought", data: { tradeId, marketId, side: "YES", sharesMicro: shares, costMicro: cost, tradeSequence: 1, fills: [] } };
  const sale: LedgerEvent = { type: "BotSharesSold", data: { tradeId, side: "YES", sharesMicro: shares, costMicro: cost, pairsCreatedMicro: 0, tradeSequence: 1 } };
  await ledger.append({ streamId: `account:${userId}`, expectedVersion: trader!.version, events: [buy], meta, recordedAt: now });
  await ledger.append({ streamId: `bot:${marketId}`, expectedVersion: bot!.version, events: [sale], meta, recordedAt: now });
  await accounts.save(evolveAll(trader!, [buy]), now);
  await accounts.save(evolveAll(bot!, [sale]), now);
}

describe("RecordMarketEvent: the market copy", () => {
  it("opens the copy, registers the market's tenant and answers duplicate for the same event", async () => {
    const core = await createCore();
    const opened = marketOpened(core, { question: "Is it open?" });

    expect(await core.useCases.recordMarketEvent.execute(opened)).toBe("applied");
    expect(await core.useCases.recordMarketEvent.execute(opened)).toBe("duplicate");

    expect(stateOf(core)).toMatchObject({ status: "open", version: 1, question: "Is it open?", creatorId: CREATOR, fundingMicro: null, startingPriceMicro: 400_000 });
    expect(core.store.snapshot().directory).toEqual({ [MARKET_1]: TENANT_A });
    expect(core.store.snapshot().inbox).toEqual([expect.objectContaining({ consumer: MARKET_EVENTS_CONSUMER, eventId: opened.eventId })]);
  });

  it("moves the status only for a higher version: a repeat under another event id is stale", async () => {
    const core = await createCore();
    await core.useCases.recordMarketEvent.execute(marketOpened(core));
    expect(await core.useCases.recordMarketEvent.execute(marketClosed(core))).toBe("applied");
    expect(await core.useCases.recordMarketEvent.execute(marketOpened(core))).toBe("stale");
    expect(await core.useCases.recordMarketEvent.execute(marketClosed(core))).toBe("stale");
    expect(stateOf(core)).toMatchObject({ status: "closed", version: 2 });
  });

  it("folds MarketClosed before MarketOpened: the late event only fills in what the copy lacks", async () => {
    const core = await createCore();
    expect(await core.useCases.recordMarketEvent.execute(marketClosed(core))).toBe("applied");
    expect(await core.useCases.recordMarketEvent.execute(marketOpened(core, { question: "Late question" }))).toBe("filled");
    expect(stateOf(core)).toMatchObject({ status: "closed", version: 2, question: "Late question", creatorId: CREATOR });
  });

  it("folds MarketResolved before MarketClosed and MarketOpened, and the resolved copy stays final", async () => {
    const core = await createCore();
    await core.useCases.recordMarketEvent.execute(marketResolved(core, "NO"));
    expect(await core.useCases.recordMarketEvent.execute(marketClosed(core))).toBe("stale");
    expect(await core.useCases.recordMarketEvent.execute(marketOpened(core))).toBe("filled");
    expect(stateOf(core)).toMatchObject({ status: "resolved", outcome: "NO", version: 3, question: expect.any(String) });
  });

  it("keeps the market's holdings when it closes", async () => {
    const core = await createCore();
    await openedMarket(core);
    await core.useCases.recordMarketEvent.execute(marketClosed(core));
    expect(core.store.snapshot().tenantData[TENANT_A]?.accounts.find((account) => account.streamId === `bot:${MARKET_1}`)?.positions[MARKET_1]).toEqual({ yesMicro: 1000 * CREDIT, noMicro: 1000 * CREDIT });
  });

  it("provisions a tenant that was never announced", async () => {
    const core = await createCore({ provision: false });
    await core.useCases.recordMarketEvent.execute(marketOpened(core));
    expect(core.store.snapshot().tenants).toEqual([TENANT_A]);
  });

  it("refuses an event for a market that belongs to another tenant, and records nothing", async () => {
    const core = await createCore();
    await core.useCases.recordMarketEvent.execute(marketOpened(core));
    const intruder = marketOpened(core, { tenantId: TENANT_B, version: 2 });

    await expect(core.useCases.recordMarketEvent.execute(intruder)).rejects.toThrow(/another tenant/);

    expect(core.store.snapshot().tenantData[TENANT_B]?.marketStates).toEqual([]);
    expect(core.store.snapshot().inbox.filter((row) => row.eventId === intruder.eventId)).toEqual([]);
  });

  it("applies the event to the copy a concurrent writer created between the read and the insert", async () => {
    const core = await createCore();
    let raced = false;
    const racing = new RecordMarketEvent({
      ...core.deps,
      store: wrapRepositories(core.store, (repositories) => ({
        ...repositories,
        marketStates: {
          ...repositories.marketStates,
          insert: async (market) => {
            if (!raced) {
              raced = true;
              await repositories.marketStates.insert({ ...market, status: "closed", version: 2, closedAt: core.clock.now(), question: null, closeTime: null, startingPriceMicro: null, openedAt: null });
            }
            return repositories.marketStates.insert(market);
          },
        },
      })),
    });

    expect(await racing.execute(marketOpened(core))).toBe("filled");
    expect(stateOf(core)).toMatchObject({ status: "closed", version: 2, question: expect.any(String) });
  });

  it("changes nothing when the concurrent copy is already at a later version", async () => {
    const core = await createCore();
    const racing = new RecordMarketEvent({
      ...core.deps,
      store: wrapRepositories(core.store, (repositories) => ({
        ...repositories,
        marketStates: {
          ...repositories.marketStates,
          insert: async (market) => {
            await repositories.marketStates.insert({ ...market, status: "closed", version: 5, question: "Already here" });
            return repositories.marketStates.insert(market);
          },
        },
      })),
    });
    expect(await racing.execute(marketOpened(core))).toBe("stale");
    expect(stateOf(core)).toMatchObject({ version: 5, question: "Already here" });
  });

  it("fails when the row that made the insert answer false cannot be read again", async () => {
    const core = await createCore();
    const broken = new RecordMarketEvent({
      ...core.deps,
      store: wrapRepositories(core.store, (repositories) => ({ ...repositories, marketStates: { ...repositories.marketStates, insert: () => Promise.resolve(false) } })),
    });
    await expect(broken.execute(marketOpened(core))).rejects.toThrow(/vanished/);
  });
});

describe("RecordMarketEvent: settlement", () => {
  it("pays the winners, gives the bot's holdings back to the creator and keeps every credit", async () => {
    const core = await createCore();
    await openedMarket(core);
    await grant(core, TRADER, 300);
    await tradeYes(core, TRADER, 200 * CREDIT, 80 * CREDIT, "trade-1");
    await grant(core, "loser", 100);
    await core.useCases.recordMarketEvent.execute(marketClosed(core));
    const worth = systemValue(core);

    expect(await core.useCases.recordMarketEvent.execute(marketResolved(core, "YES"))).toBe("settled");

    expect(balanceOf(core, TRADER)).toBe((300 - 80 + 200) * CREDIT);
    expect(balanceOf(core, "loser")).toBe(100 * CREDIT);
    // The bot account sold 200 YES, keeps 800 YES and 1000 NO, and received 80: the 800 winning shares pay 800.
    expect(balanceOf(core, CREATOR)).toBe(880 * CREDIT);
    expect(systemValue(core)).toBe(worth);
    expect(noPositions(core)).toBe(true);
    expect(stateOf(core)).toMatchObject({ status: "resolved", outcome: "YES", payoutTotalMicro: 200 * CREDIT, returnedMicro: 880 * CREDIT, settledAt: core.clock.now() });
    expect(settledEvents(core)).toHaveLength(1);
    expect(settledEvents(core)[0]?.payload.data).toEqual({
      marketId: MARKET_1,
      outcome: "YES",
      creatorId: CREATOR,
      payoutTotalMicro: 200 * CREDIT,
      payoutCount: 1,
      returnedToCreatorMicro: 880 * CREDIT,
      settledAt: core.clock.now().toISOString(),
    });
    await expectReplayEqual(core);
  });

  it("settles NO the same way and pays the NO holders", async () => {
    const core = await createCore();
    await openedMarket(core);
    await grant(core, TRADER, 300);
    await tradeYes(core, TRADER, 200 * CREDIT, 80 * CREDIT, "trade-1");

    await core.useCases.recordMarketEvent.execute(marketResolved(core, "NO"));

    expect(balanceOf(core, TRADER)).toBe(220 * CREDIT);
    expect(balanceOf(core, CREATOR)).toBe((1000 + 80) * CREDIT);
    expect(settledEvents(core)[0]?.payload.data).toMatchObject({ outcome: "NO", payoutTotalMicro: 0, payoutCount: 0 });
    await expectReplayEqual(core);
  });

  it("writes the ledger events on the right streams with the event's meta and a business key per market", async () => {
    const core = await createCore();
    await openedMarket(core);
    await grant(core, TRADER, 300);
    await tradeYes(core, TRADER, 200 * CREDIT, 80 * CREDIT, "trade-1");
    const resolved = marketResolved(core, "YES");

    await core.useCases.recordMarketEvent.execute(resolved);

    const written = ledgerOf(core).filter((event) => ["PositionSettled", "BotSettled", "BotHoldingsReturned", "HoldingsReturned"].includes(event.type));
    expect(written.map((event) => [event.type, event.streamId, event.businessKey]).sort()).toEqual(
      [
        ["BotHoldingsReturned", `bot:${MARKET_1}`, MARKET_1],
        ["BotSettled", `bot:${MARKET_1}`, MARKET_1],
        ["HoldingsReturned", `account:${CREATOR}`, MARKET_1],
        ["PositionSettled", `account:${TRADER}`, `${MARKET_1}/account:${TRADER}`],
      ].sort(),
    );
    for (const event of written) expect(event.meta).toEqual({ correlationId: "corr-markets", causationId: resolved.eventId, actor: "system" });
  });

  it("settles once: a redelivered event, a repeated version and a later version change no balance", async () => {
    const core = await createCore();
    await openedMarket(core);
    const resolved = marketResolved(core, "YES");
    await core.useCases.recordMarketEvent.execute(resolved);
    const balance = balanceOf(core, CREATOR);

    expect(await core.useCases.recordMarketEvent.execute(resolved)).toBe("duplicate");
    expect(await core.useCases.recordMarketEvent.execute(marketResolved(core, "YES"))).toBe("stale");
    expect(await core.useCases.recordMarketEvent.execute(marketResolved(core, "YES", { version: 4 }))).toBe("stale");

    expect(balanceOf(core, CREATOR)).toBe(balance);
    expect(settledEvents(core)).toHaveLength(1);
  });

  it("logs a MarketResolved that contradicts the stored outcome and changes nothing", async () => {
    const core = await createCore();
    await openedMarket(core);
    await core.useCases.recordMarketEvent.execute(marketResolved(core, "YES"));

    expect(await core.useCases.recordMarketEvent.execute(marketResolved(core, "NO", { version: 4 }))).toBe("stale");

    expect(stateOf(core)).toMatchObject({ outcome: "YES", version: 3 });
    expect(core.logger.lines.find((line) => line.level === "error")).toMatchObject({ message: expect.stringContaining("contradicts"), fields: { storedOutcome: "YES", eventOutcome: "NO", storedVersion: 3, eventVersion: 4 } });
  });

  it("is stopped by the ledger's own keys even when the copy forgot that it settled", async () => {
    const core = await createCore();
    await openedMarket(core);
    await core.useCases.recordMarketEvent.execute(marketResolved(core, "YES"));
    const tenant = await core.store.forTenant(TENANT_A);
    const copy = stateOf(core)!;
    await tenant!.repositories.marketStates.update({ ...copy, settledAt: null, payoutTotalMicro: null, returnedMicro: null });

    await expect(core.useCases.recordMarketEvent.execute(marketResolved(core, "YES", { version: 4 }))).rejects.toMatchObject({ kind: "unavailable", code: "concurrent_update" });
    expect(balanceOf(core, CREATOR)).toBe(1000 * CREDIT);
  });

  it("returns the whole funding when nobody traded, and publishes zero payouts", async () => {
    const core = await createCore();
    await openedMarket(core);
    await core.useCases.recordMarketEvent.execute(marketResolved(core, "NO"));

    expect(balanceOf(core, CREATOR)).toBe(1000 * CREDIT);
    expect(settledEvents(core)[0]?.payload.data).toMatchObject({ payoutTotalMicro: 0, payoutCount: 0, returnedToCreatorMicro: 1000 * CREDIT });
    expect(noPositions(core)).toBe(true);
    await expectReplayEqual(core);
  });

  it("settles a market trading never saw funded: no ledger event, MarketSettled with zeros", async () => {
    const core = await createCore();
    expect(await core.useCases.recordMarketEvent.execute(marketResolved(core, "YES", { marketId: MARKET_2 }))).toBe("settled");
    expect(ledgerOf(core)).toEqual([]);
    expect(settledEvents(core)[0]?.payload.data).toMatchObject({ marketId: MARKET_2, payoutTotalMicro: 0, returnedToCreatorMicro: 0, creatorId: CREATOR });
  });

  it("settles a creator who also holds a position in one step: the payout and the return together", async () => {
    const core = await createCore();
    await openedMarket(core);
    await grant(core, CREATOR, 100);
    await tradeYes(core, CREATOR, 50 * CREDIT, 20 * CREDIT, "trade-c");

    await core.useCases.recordMarketEvent.execute(marketResolved(core, "YES"));

    // 100 + 0 from the grants less 20 paid, 50 won, then 950 YES of the bot plus its 20 returned.
    expect(balanceOf(core, CREATOR)).toBe((100 - 20 + 50 + 950 + 20) * CREDIT);
    expect(ledgerOf(core).filter((event) => event.streamId === `account:${CREATOR}` && ["PositionSettled", "HoldingsReturned"].includes(event.type))).toHaveLength(2);
    await expectReplayEqual(core);
  });

  it("settles all or nothing: a failure part-way rolls everything back, and the redelivery settles", async () => {
    const core = await createCore();
    await openedMarket(core);
    let appended = 0;
    const flaky = new RecordMarketEvent({
      ...core.deps,
      store: wrapRepositories(core.store, (repositories) => ({
        ...repositories,
        ledger: { ...repositories.ledger, append: (batch) => (++appended === 2 ? Promise.reject(new Error("disk full")) : repositories.ledger.append(batch)) },
      })),
    });
    const resolved = marketResolved(core, "YES");
    const before = core.store.snapshot();

    await expect(flaky.execute(resolved)).rejects.toThrow("disk full");

    expect(core.store.snapshot()).toEqual(before);
    expect(await flaky.execute(resolved)).toBe("settled");
    expect(balanceOf(core, CREATOR)).toBe(1000 * CREDIT);
  });

  it("fails on a resolved market that has no creator to return the holdings to", async () => {
    const core = await createCore();
    const tenant = await core.store.forTenant(TENANT_A);
    await core.useCases.recordMarketEvent.execute(marketResolved(core, "YES", { marketId: MARKET_2 }));
    const copy = stateOf(core, MARKET_2)!;
    const noCreator = new RecordMarketEvent({
      ...core.deps,
      store: wrapRepositories(core.store, (repositories) => ({
        ...repositories,
        marketStates: { ...repositories.marketStates, find: async (marketId, mode) => (await repositories.marketStates.find(marketId, mode)) && { ...copy, settledAt: null, creatorId: null } },
      })),
    });
    await tenant!.repositories.accounts.clear();
    await expect(noCreator.execute(marketResolved(core, "YES", { marketId: MARKET_2, version: 4 }))).rejects.toThrow(/no creator/);
  });
});

describe("MarketSettled in the outbox", () => {
  it("is addressed to the market's subject and carries the event ids that caused it", async () => {
    const core = await createCore();
    await openedMarket(core);
    const resolved = marketResolved(core, "YES");
    await core.useCases.recordMarketEvent.execute(resolved);
    expect(settledEvents(core)[0]).toMatchObject({
      aggregateId: MARKET_1,
      subject: `chance.trading.MarketSettled.${TENANT_A}`,
      payload: { subject: `market/${MARKET_1}`, correlationid: "corr-markets", causationid: resolved.eventId },
    });
  });
});
