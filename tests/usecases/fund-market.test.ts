import { describe, expect, it } from "vitest";
import { FundMarket } from "../../src/usecases/fund-market.js";
import type { Core } from "./core.js";
import { CREATOR, CREDIT, MARKET_1, MARKET_2, TENANT_A, TENANT_B, balanceOf, createCore, expectReplayEqual, fundInput, grant, marketClosed, marketOpened, marketResolved, systemValue, wrapRepositories } from "./core.js";

const snapshotOf = (core: Core, tenantId = TENANT_A) => core.store.snapshot().tenantData[tenantId];
const botOf = (core: Core, marketId = MARKET_1) => snapshotOf(core)?.accounts.find((account) => account.streamId === `bot:${marketId}`);

async function funded(core: Core, credits = 1000) {
  await grant(core, CREATOR, credits);
  return core.useCases.fundMarket.execute(fundInput(MARKET_1, credits));
}

describe("FundMarket", () => {
  it("turns the creator's credits into pairs in the bot account and puts MarketFunded in the outbox", async () => {
    const core = await createCore();
    await grant(core, CREATOR, 1500);
    const worth = systemValue(core);

    const { funding, created } = await core.useCases.fundMarket.execute(fundInput(MARKET_1, 1000));

    expect(created).toBe(true);
    expect(funding).toEqual({ marketId: MARKET_1, amount: 1000, fundedAt: core.clock.now() });
    expect(balanceOf(core, CREATOR)).toBe(500 * CREDIT);
    expect(botOf(core)).toMatchObject({ ownerId: CREATOR, balanceMicro: 0, positions: { [MARKET_1]: { yesMicro: 1000 * CREDIT, noMicro: 1000 * CREDIT } } });
    expect(systemValue(core)).toBe(worth);
    expect(snapshotOf(core)?.marketStates).toEqual([expect.objectContaining({ marketId: MARKET_1, status: "funded", creatorId: CREATOR, fundingMicro: 1000 * CREDIT })]);
    expect(core.store.snapshot().directory).toEqual({ [MARKET_1]: TENANT_A });

    const ledger = snapshotOf(core)?.ledger ?? [];
    expect(ledger.map((event) => [event.type, event.streamId])).toEqual([["CreditsGranted", `account:${CREATOR}`], ["BotFunded", `bot:${MARKET_1}`], ["MarketFundingPaid", `account:${CREATOR}`]]);
    expect(ledger.at(-1)?.meta).toEqual({ correlationId: "corr-markets", causationId: "req-markets", actor: "client:markets" });
    const outbox = core.store.snapshot().outbox;
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({
      aggregateId: MARKET_1,
      subject: `chance.trading.MarketFunded.${TENANT_A}`,
      payload: { type: "si.chance.trading.MarketFunded.v1", correlationid: "corr-markets", data: { marketId: MARKET_1, creatorId: CREATOR, amount: 1000, fundedAt: core.clock.now().toISOString() } },
    });
    await expectReplayEqual(core);
  });

  it("answers a repeat of the call from the stored funding and changes nothing", async () => {
    const core = await createCore();
    const first = await funded(core);
    core.clock.advanceMs(60_000);
    const before = core.store.snapshot();

    const again = await core.useCases.fundMarket.execute(fundInput());

    expect(again.created).toBe(false);
    expect(again.funding).toEqual(first.funding);
    expect(again.funding.fundedAt).toBeInstanceOf(Date);
    expect(core.store.snapshot()).toEqual(before);
  });

  it("refuses the key with other values, another creator or another tenant, and leaves no trace", async () => {
    const core = await createCore();
    await funded(core);
    const before = core.store.snapshot();
    for (const other of [fundInput(MARKET_1, 999), fundInput(MARKET_1, 1000, { creatorId: "someone" }), fundInput(MARKET_1, 1000, { tenantId: TENANT_B })]) {
      await expect(core.useCases.fundMarket.execute(other)).rejects.toMatchObject({ kind: "unprocessable", code: "idempotency_key_reused" });
    }
    expect(core.store.snapshot().tenantData[TENANT_A]).toEqual(before.tenantData[TENANT_A]);
    expect(core.store.snapshot().directory).toEqual(before.directory);
  });

  it("answers insufficient credits, stores nothing under the key, and funds when the same call comes with credits", async () => {
    const core = await createCore();
    await grant(core, CREATOR, 400);
    await expect(core.useCases.fundMarket.execute(fundInput(MARKET_1, 1000))).rejects.toMatchObject({ kind: "conflict", code: "insufficient_credits", details: { withdrawableCredits: 400 } });
    expect(snapshotOf(core)?.marketStates).toEqual([]);
    expect(snapshotOf(core)?.idempotency).toEqual([]);
    expect(core.store.snapshot().outbox).toEqual([]);
    expect(core.store.snapshot().directory).toEqual({});

    await grant(core, CREATOR, 600);
    expect((await core.useCases.fundMarket.execute(fundInput(MARKET_1, 1000))).created).toBe(true);
  });

  it("treats a creator without an account as having no credits", async () => {
    const core = await createCore();
    await expect(core.useCases.fundMarket.execute(fundInput())).rejects.toMatchObject({ code: "insufficient_credits" });
    expect(snapshotOf(core)?.accounts).toEqual([]);
  });

  it("funds the copy that MarketOpened made, whichever of the two arrives first", async () => {
    const core = await createCore();
    await grant(core, CREATOR, 2000);
    await core.useCases.fundMarket.execute(fundInput(MARKET_1, 1000));
    await core.useCases.recordMarketEvent.execute(marketOpened(core));
    expect(snapshotOf(core)?.marketStates[0]).toMatchObject({ status: "open", version: 1, fundingMicro: 1000 * CREDIT, question: expect.any(String) });

    await core.useCases.recordMarketEvent.execute(marketOpened(core, { marketId: MARKET_2 }));
    await core.useCases.fundMarket.execute(fundInput(MARKET_2, 1000));
    expect(snapshotOf(core)?.marketStates.find((market) => market.marketId === MARKET_2)).toMatchObject({ status: "open", version: 1, fundingMicro: 1000 * CREDIT, fundedAt: core.clock.now() });
    await expectReplayEqual(core);
  });

  it("refuses to fund a market that MarketOpened gave to another creator", async () => {
    const core = await createCore();
    await grant(core, "intruder", 1000);
    await core.useCases.recordMarketEvent.execute(marketOpened(core));
    await expect(core.useCases.fundMarket.execute(fundInput(MARKET_1, 1000, { creatorId: "intruder" }))).rejects.toMatchObject({ code: "idempotency_key_reused" });
    expect(balanceOf(core, "intruder")).toBe(1000 * CREDIT);
  });

  it("refuses a market that is closed or resolved, and leaves nothing behind", async () => {
    const core = await createCore();
    await grant(core, CREATOR, 1000);
    await core.useCases.recordMarketEvent.execute(marketOpened(core));
    await core.useCases.recordMarketEvent.execute(marketClosed(core));
    await expect(core.useCases.fundMarket.execute(fundInput())).rejects.toMatchObject({ kind: "conflict", code: "market_closed" });
    await core.useCases.recordMarketEvent.execute(marketResolved(core, "YES"));
    await expect(core.useCases.fundMarket.execute(fundInput())).rejects.toMatchObject({ code: "market_closed" });
    expect(balanceOf(core, CREATOR)).toBe(1000 * CREDIT);
    expect(botOf(core)).toBeUndefined();
  });

  it("decides again on the locked copy when a MarketOpened created it between the read and the insert", async () => {
    const core = await createCore();
    await grant(core, CREATOR, 1000);
    let interleaved = false;
    const racing = new FundMarket({
      ...core.deps,
      store: wrapRepositories(core.store, (repositories) => ({
        ...repositories,
        marketStates: {
          ...repositories.marketStates,
          insert: async (market) => {
            if (!interleaved) {
              interleaved = true;
              const opened = marketOpened(core);
              if (opened.kind === "market_opened") await repositories.marketStates.insert({ ...market, version: 1, status: "open", question: opened.facts.question, fundingMicro: null, fundedAt: null });
            }
            return repositories.marketStates.insert(market);
          },
        },
      })),
    });

    expect((await racing.execute(fundInput())).created).toBe(true);

    expect(interleaved).toBe(true);
    expect(snapshotOf(core)?.marketStates[0]).toMatchObject({ status: "open", version: 1, fundingMicro: 1000 * CREDIT });
  });

  it("fails when the row that made the insert answer false cannot be read again", async () => {
    const core = await createCore();
    await grant(core, CREATOR, 1000);
    const broken = new FundMarket({
      ...core.deps,
      store: wrapRepositories(core.store, (repositories) => ({ ...repositories, marketStates: { ...repositories.marketStates, insert: () => Promise.resolve(false) } })),
    });
    await expect(broken.execute(fundInput())).rejects.toThrow(/vanished/);
  });

  it("provisions a tenant that was never announced", async () => {
    const core = await createCore({ provision: false });
    await expect(core.useCases.fundMarket.execute(fundInput())).rejects.toMatchObject({ code: "insufficient_credits" });
    expect(core.store.snapshot().tenants).toEqual([TENANT_A]);
  });

  it("checks the key and every field before it touches any data", async () => {
    const core = await createCore({ provision: false });
    const invalid: Array<[ReturnType<typeof fundInput>, string]> = [
      [fundInput(MARKET_1, 1000, { idempotencyKey: undefined }), "Idempotency-Key"],
      [fundInput(MARKET_1, 1000, { idempotencyKey: MARKET_2 }), "Idempotency-Key"],
      [fundInput("not-a-uuid", 1000, { idempotencyKey: "not-a-uuid" }), "marketId"],
      [fundInput(MARKET_1, 1000, { tenantId: "nope" }), "tenantId"],
      [fundInput(MARKET_1, 1000, { creatorId: "" }), "creatorId"],
      [fundInput(MARKET_1, 0), "amount"],
    ];
    for (const [input, field] of invalid) await expect(core.useCases.fundMarket.execute(input)).rejects.toMatchObject({ kind: "validation", fields: [{ field }] });
    expect(core.store.snapshot().tenants).toEqual([]);
  });

  it("takes the market id in upper case, as the key and the body, and answers with the normalised id", async () => {
    const core = await createCore();
    await grant(core, CREATOR, 1000);
    const upper = MARKET_1.toUpperCase();
    const { funding } = await core.useCases.fundMarket.execute({ ...fundInput(upper, 1000), idempotencyKey: upper });
    expect(funding.marketId).toBe(MARKET_1);
    expect(snapshotOf(core)?.idempotency.map((row) => row.key)).toEqual([MARKET_1]);
  });
});
