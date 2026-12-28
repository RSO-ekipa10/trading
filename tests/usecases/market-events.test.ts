import { describe, expect, it } from "vitest";
import { LedgerConflict } from "../../src/usecases/errors.js";
import { RecordMarketEvent } from "../../src/usecases/record-market-event.js";
import { MARKET_EVENTS_CONSUMER } from "../../src/usecases/support.js";
import { CREATOR, CREDIT, MARKET_1, MARKET_2, TENANT_A, TENANT_B, TRADER, accountsOf, balanceOf, createCore, expectReplayEqual, fundInput, grant, marketClosed, marketOpened, marketResolved, openMarket, order, putOffers, systemValue, trader, wrapRepositories } from "./core.js";
import type { Core } from "./core.js";
import { serviceCaller } from "../support/fakes.js";

const OTHER = "trader-2";

const stateOf = (core: Core, marketId = MARKET_1) => core.store.snapshot().tenantData[TENANT_A]?.marketStates.find((market) => market.marketId === marketId);
const ledgerOf = (core: Core) => core.store.snapshot().tenantData[TENANT_A]?.ledger ?? [];
const settledEvents = (core: Core) => core.store.snapshot().outbox.filter((row) => row.type === "si.chance.trading.MarketSettled.v1");
const noPositions = (core: Core) => accountsOf(core).every((account) => Object.keys(account.positions).length === 0);

/** Funds the market from a creator with `credits` and opens it. */
async function openedMarket(core: Core, credits = 1000, marketId = MARKET_1): Promise<void> {
  await grant(core, CREATOR, credits);
  await core.useCases.fundMarket.execute(fundInput(marketId, credits));
  await core.useCases.recordMarketEvent.execute(marketOpened(core, { marketId }));
}

/** An open market funded with 1000 credits, in which TRADER bought 50 YES shares for 20 credits and OTHER 50 NO shares for 30. */
async function tradedMarket(): Promise<Core> {
  const core = await createCore();
  await openMarket(core);
  await grant(core, TRADER, 100);
  await grant(core, OTHER, 100);
  await order(core, TRADER, { amount: 20 });
  await order(core, OTHER, { side: "NO", amount: 30 });
  return core;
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

  it("cancels the bot's offers when the market closes and keeps what the bot account holds", async () => {
    const core = await tradedMarket();
    expect(core.store.snapshot().tenantData[TENANT_A]?.botOrders).toHaveLength(1);

    expect(await core.useCases.recordMarketEvent.execute(marketClosed(core))).toBe("applied");

    expect(core.store.snapshot().tenantData[TENANT_A]?.botOrders).toEqual([]);
    expect(accountsOf(core).find((account) => account.streamId === `bot:${MARKET_1}`)).toMatchObject({ balanceMicro: 50 * CREDIT, positions: { [MARKET_1]: { yesMicro: 950 * CREDIT, noMicro: 950 * CREDIT } } });
    expect(stateOf(core)).toMatchObject({ status: "closed", settledAt: null });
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
    const core = await tradedMarket();
    await core.useCases.recordMarketEvent.execute(marketClosed(core));
    const worth = systemValue(core);
    expect(worth).toBe(1200 * CREDIT);

    expect(await core.useCases.recordMarketEvent.execute(marketResolved(core, "YES"))).toBe("settled");

    expect(balanceOf(core, TRADER)).toBe((100 - 20 + 50) * CREDIT);
    expect(balanceOf(core, OTHER)).toBe(70 * CREDIT);
    // The bot account sold 50 YES and 50 NO, keeps 950 of each and 50 credits: its winning shares pay 950.
    expect(balanceOf(core, CREATOR)).toBe(1000 * CREDIT);
    expect(systemValue(core)).toBe(worth);
    expect(noPositions(core)).toBe(true);
    expect(stateOf(core)).toMatchObject({ status: "resolved", outcome: "YES", payoutTotalMicro: 50 * CREDIT, returnedMicro: 1000 * CREDIT, settledAt: core.clock.now() });
    expect(settledEvents(core)).toHaveLength(1);
    expect(settledEvents(core)[0]?.payload.data).toEqual({
      marketId: MARKET_1,
      outcome: "YES",
      creatorId: CREATOR,
      payoutTotalMicro: 50 * CREDIT,
      payoutCount: 1,
      returnedToCreatorMicro: 1000 * CREDIT,
      settledAt: core.clock.now().toISOString(),
    });
    await expectReplayEqual(core);
  });

  it("settles NO the same way and pays the NO holders", async () => {
    const core = await tradedMarket();

    await core.useCases.recordMarketEvent.execute(marketResolved(core, "NO"));

    expect(balanceOf(core, TRADER)).toBe(80 * CREDIT);
    expect(balanceOf(core, OTHER)).toBe(120 * CREDIT);
    expect(balanceOf(core, CREATOR)).toBe(1000 * CREDIT);
    expect(settledEvents(core)[0]?.payload.data).toMatchObject({ outcome: "NO", payoutTotalMicro: 50 * CREDIT, payoutCount: 1 });
    await expectReplayEqual(core);
  });

  it("writes the ledger events on the right streams with the event's meta and a business key per market", async () => {
    const core = await tradedMarket();
    const resolved = marketResolved(core, "YES");

    await core.useCases.recordMarketEvent.execute(resolved);

    const written = ledgerOf(core).filter((event) => ["PositionSettled", "BotSettled", "BotHoldingsReturned", "HoldingsReturned"].includes(event.type));
    expect(written.map((event) => [event.type, event.streamId, event.businessKey]).sort()).toEqual(
      [
        ["BotHoldingsReturned", `bot:${MARKET_1}`, MARKET_1],
        ["BotSettled", `bot:${MARKET_1}`, MARKET_1],
        ["HoldingsReturned", `account:${CREATOR}`, MARKET_1],
        ["PositionSettled", `account:${TRADER}`, `${MARKET_1}/account:${TRADER}`],
        ["PositionSettled", `account:${OTHER}`, `${MARKET_1}/account:${OTHER}`],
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
    expect(core.logger.lines.find((line) => line.level === "error")).toMatchObject({ message: expect.stringContaining("contradicts"), fields: { storedOutcome: "YES", eventOutcome: "NO", storedVersion: 3, eventVersion: 4, needsPerson: true } });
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
    await openMarket(core);
    await grant(core, CREATOR, 100);
    await order(core, CREATOR, { amount: 20 });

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

  it("locks the market copy, then the bot account, then the holders and the creator", async () => {
    const core = await tradedMarket();
    const calls: string[] = [];
    const watched = wrapRepositories(core.store, (repositories) => ({
      ...repositories,
      marketStates: {
        ...repositories.marketStates,
        find: (marketId, mode) => {
          calls.push(`copy lock=${String(mode?.lock)}`);
          return repositories.marketStates.find(marketId, mode);
        },
      },
      accounts: {
        ...repositories.accounts,
        load: (streamId, mode) => {
          calls.push(`${streamId} lock=${String(mode?.lock)}`);
          return repositories.accounts.load(streamId, mode);
        },
        holdersOf: (marketId, include) => {
          calls.push(`holders lock=${String(include?.lock)} with ${(include?.alsoStreamIds ?? []).join(",")}`);
          return repositories.accounts.holdersOf(marketId, include);
        },
      },
    }));

    await new RecordMarketEvent({ ...core.deps, store: watched }).execute(marketResolved(core, "YES"));

    expect(calls).toEqual(["copy lock=true", `bot:${MARKET_1} lock=true`, `holders lock=true with account:${CREATOR}`]);
  });

  it("decides the settlement again after losing an append to a concurrent writer", async () => {
    const core = await tradedMarket();
    let lost = 1;
    const racing = wrapRepositories(core.store, (repositories) => ({
      ...repositories,
      ledger: {
        ...repositories.ledger,
        append: (batch) => {
          if (lost === 0) return repositories.ledger.append(batch);
          lost -= 1;
          return Promise.reject(new LedgerConflict("version", batch.streamId));
        },
      },
    }));

    expect(await new RecordMarketEvent({ ...core.deps, store: racing }).execute(marketResolved(core, "YES"))).toBe("settled");

    expect(balanceOf(core, CREATOR)).toBe(1000 * CREDIT);
    expect(settledEvents(core)).toHaveLength(1);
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

describe("RecordMarketEvent: INVALID resolution", () => {
  /** The traded market after TRADER also bought both sides again and OTHER the other one. */
  async function busyMarket(): Promise<Core> {
    const core = await tradedMarket();
    await order(core, TRADER, { side: "NO", amount: 30 });
    await order(core, TRADER, { amount: 25 });
    await order(core, OTHER, { amount: 7 });
    return core;
  }

  const debit = (core: Core, userId: string, amount: number) => {
    const withdrawalId = core.ids.newId();
    return core.useCases.debitWithdrawal.execute({ caller: serviceCaller("payments"), idempotencyKey: withdrawalId, withdrawalId, tenantId: TENANT_A, userId, amount });
  };

  it("gives every trader back what they paid and the creator the funding, and voids every share", async () => {
    const core = await busyMarket();
    await core.useCases.recordMarketEvent.execute(marketClosed(core));
    const worth = systemValue(core);
    const resolved = marketResolved(core, "INVALID");

    expect(await core.useCases.recordMarketEvent.execute(resolved)).toBe("settled");

    expect([balanceOf(core, TRADER), balanceOf(core, OTHER), balanceOf(core, CREATOR)]).toEqual([100 * CREDIT, 100 * CREDIT, 1000 * CREDIT]);
    expect(balanceOf(core, TRADER) + balanceOf(core, OTHER) + balanceOf(core, CREATOR)).toBe(worth);
    expect(systemValue(core)).toBe(worth);
    expect(noPositions(core)).toBe(true);
    expect(stateOf(core)).toMatchObject({ status: "resolved", outcome: "INVALID", payoutTotalMicro: 112 * CREDIT, returnedMicro: 1000 * CREDIT, settledAt: core.clock.now() });
    expect(settledEvents(core).map((row) => row.payload.data)).toEqual([
      {
        marketId: MARKET_1,
        outcome: "INVALID",
        creatorId: CREATOR,
        payoutTotalMicro: 112 * CREDIT,
        payoutCount: 2,
        returnedToCreatorMicro: 1000 * CREDIT,
        settledAt: core.clock.now().toISOString(),
      },
    ]);
    await expectReplayEqual(core);
  });

  it("refunds once: redelivered and later events change no balance, and no order is accepted", async () => {
    const core = await busyMarket();
    const resolved = marketResolved(core, "INVALID");
    await core.useCases.recordMarketEvent.execute(resolved);
    const accounts = accountsOf(core);

    expect(await core.useCases.recordMarketEvent.execute(resolved)).toBe("duplicate");
    expect(await core.useCases.recordMarketEvent.execute(marketResolved(core, "INVALID"))).toBe("stale");
    expect(await core.useCases.recordMarketEvent.execute(marketResolved(core, "YES", { version: 4 }))).toBe("stale");
    expect(await core.useCases.recordMarketEvent.execute(marketClosed(core))).toBe("stale");
    expect(await core.useCases.recordMarketEvent.execute(marketOpened(core))).toBe("stale");
    await expect(order(core, TRADER, { amount: 1 })).rejects.toMatchObject({ code: "market_not_open" });

    expect(accountsOf(core)).toEqual(accounts);
    expect(settledEvents(core)).toHaveLength(1);
  });

  it("changes nothing for a market already settled with a winner", async () => {
    const core = await busyMarket();
    await core.useCases.recordMarketEvent.execute(marketResolved(core, "YES"));
    const accounts = accountsOf(core);

    expect(await core.useCases.recordMarketEvent.execute(marketResolved(core, "INVALID", { version: 4 }))).toBe("stale");

    expect(accountsOf(core)).toEqual(accounts);
    expect(stateOf(core)).toMatchObject({ outcome: "YES" });
    expect(settledEvents(core)).toHaveLength(1);
  });

  it("returns the funding of a market nobody traded in, and moves nothing for one never funded", async () => {
    const core = await createCore();
    await openedMarket(core);
    await core.useCases.recordMarketEvent.execute(marketResolved(core, "INVALID"));
    await core.useCases.recordMarketEvent.execute(marketResolved(core, "INVALID", { marketId: MARKET_2 }));

    expect(balanceOf(core, CREATOR)).toBe(1000 * CREDIT);
    expect(noPositions(core)).toBe(true);
    expect(settledEvents(core).map((row) => row.payload.data)).toEqual([
      expect.objectContaining({ marketId: MARKET_1, payoutTotalMicro: 0, payoutCount: 0, returnedToCreatorMicro: 1000 * CREDIT }),
      expect.objectContaining({ marketId: MARKET_2, payoutTotalMicro: 0, payoutCount: 0, returnedToCreatorMicro: 0 }),
    ]);
    await expectReplayEqual(core);
  });

  it("shows each refund in the portfolio", async () => {
    const core = await busyMarket();
    await core.useCases.recordMarketEvent.execute(marketResolved(core, "INVALID"));

    const { payouts, positions } = await core.useCases.getPortfolio.execute({ actor: trader(TRADER) });

    expect(positions).toEqual([]);
    expect(payouts).toEqual([expect.objectContaining({ marketId: MARKET_1, kind: "refund", amountMicro: 75 * CREDIT, outcome: "INVALID" })]);
  });

  it("keeps a withdrawal debited while the market is being refunded", async () => {
    const core = await busyMarket();

    const [first, settled, second] = await Promise.all([debit(core, TRADER, 25), core.useCases.recordMarketEvent.execute(marketResolved(core, "INVALID")), debit(core, OTHER, 63)]);

    expect([first.kind, settled, second.kind]).toEqual(["debited", "settled", "debited"]);
    expect([balanceOf(core, TRADER), balanceOf(core, OTHER), balanceOf(core, CREATOR)]).toEqual([75 * CREDIT, 37 * CREDIT, 1000 * CREDIT]);
    await expectReplayEqual(core);
  });

  it("writes no refund at all when one of them fails, and all of them on the redelivery", async () => {
    const core = await busyMarket();
    let appended = 0;
    const flaky = new RecordMarketEvent({
      ...core.deps,
      store: wrapRepositories(core.store, (repositories) => ({
        ...repositories,
        ledger: { ...repositories.ledger, append: (batch) => (++appended === 3 ? Promise.reject(new Error("disk full")) : repositories.ledger.append(batch)) },
      })),
    });
    const resolved = marketResolved(core, "INVALID");
    const before = core.store.snapshot();

    await expect(flaky.execute(resolved)).rejects.toThrow("disk full");
    expect(core.store.snapshot()).toEqual(before);

    expect(await flaky.execute(resolved)).toBe("settled");
    expect(balanceOf(core, TRADER)).toBe(100 * CREDIT);
  });

  it("makes everyone whole after any history of buys and new offers", async () => {
    let seed = 7;
    const below = (limit: number) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % limit;
    };
    const users = [TRADER, OTHER, "trader-3", CREATOR];
    for (let history = 0; history < 25; history += 1) {
      const core = await createCore();
      await openMarket(core);
      for (const user of users) await grant(core, user, 500);
      for (let step = 0; step < 12; step += 1) {
        const yes = (1 + below(99)) * 10_000;
        const shares = (20 + below(100)) * CREDIT;
        if (below(3) === 0) await putOffers(core, MARKET_1, [{ side: "YES", priceMicro: yes, sharesMicro: shares }, { side: "NO", priceMicro: 1_000_000 - yes, sharesMicro: shares }]);
        // Some buys are refused (not enough offered); the others are what the history is made of.
        else await order(core, users[below(users.length)]!, { side: below(2) === 0 ? "YES" : "NO", amount: 1 + below(40) }).catch(() => undefined);
      }
      const worth = systemValue(core);

      await core.useCases.recordMarketEvent.execute(marketResolved(core, "INVALID"));

      expect(users.map((user) => balanceOf(core, user)), `history ${String(history)}`).toEqual([500, 500, 500, 1500].map((credits) => credits * CREDIT));
      expect(systemValue(core)).toBe(worth);
      expect(noPositions(core)).toBe(true);
      await expectReplayEqual(core);
    }
  });
});
