import { describe, expect, it } from "vitest";
import { ReplayLedger } from "../../src/usecases/replay-ledger.js";
import { CREDIT, MARKET_1, TENANT_A, TENANT_B, TRADER, createCore, grant } from "./core.js";
import type { Core } from "./core.js";

const META = { correlationId: "c", causationId: "k", actor: "test" };

async function tenantRepos(core: Core, tenantId = TENANT_A) {
  const tenant = await core.store.forTenant(tenantId);
  if (tenant === null) throw new Error("registered by createCore");
  return tenant.repositories;
}

describe("ReplayLedger", () => {
  it("reports nothing for a tenant whose projections follow the ledger, and counts what it read", async () => {
    const core = await createCore();
    await grant(core, TRADER, 10);
    await grant(core, TRADER, 5);
    await grant(core, "other", 7);

    const report = await core.useCases.replayLedger.execute({ tenantId: TENANT_A, rebuild: false });

    expect(report).toEqual({ tenantId: TENANT_A, events: 3, streams: 2, differences: [], rebuilt: false });
    expect((await core.useCases.replayLedger.execute({ tenantId: TENANT_B, rebuild: false })).events).toBe(0);
  });

  it("reads the ledger in batches", async () => {
    const core = await createCore();
    for (const user of ["a", "b", "c", "d", "e"]) await grant(core, user, 1);
    const small = new ReplayLedger(core.deps, 2);
    expect(await small.execute({ tenantId: TENANT_A, rebuild: false })).toMatchObject({ events: 5, streams: 5, differences: [] });
  });

  it("names a wrong balance, version and position, a missing account and an extra one, and keeps them with rebuild off", async () => {
    const core = await createCore();
    await grant(core, TRADER, 10);
    await grant(core, "gone", 3);
    const repos = await tenantRepos(core);
    const account = await repos.accounts.load(`account:${TRADER}`);
    await repos.accounts.save({ ...account!, balanceMicro: 1, version: 5, positions: { [MARKET_1]: { yesMicro: 4, noMicro: 0 } } }, core.clock.now());
    await repos.accounts.save({ ...account!, streamId: "account:ghost", ownerId: "ghost", balanceMicro: 9 }, core.clock.now());
    // Drop the stored row of one account, as if its projection was never written.
    const rows = await repos.accounts.all();
    await repos.accounts.clear();
    for (const row of rows) if (row.streamId !== "account:gone") await repos.accounts.save(row, core.clock.now());

    const report = await core.useCases.replayLedger.execute({ tenantId: TENANT_A, rebuild: false });

    expect(report.rebuilt).toBe(false);
    expect(report.differences.map((difference) => [difference.streamId, difference.what])).toEqual([
      ["account:ghost", "extra"],
      ["account:gone", "missing"],
      [`account:${TRADER}`, "balance"],
      [`account:${TRADER}`, "version"],
      [`account:${TRADER}`, "position"],
    ]);
    expect(report.differences.at(-1)).toMatchObject({ marketId: MARKET_1, expected: null, actual: { yesMicro: 4, noMicro: 0 } });
    expect((await repos.accounts.load(`account:${TRADER}`))?.balanceMicro).toBe(1);
  });

  it("rebuilds the projections from the ledger when asked, and still reports what it found", async () => {
    const core = await createCore();
    await grant(core, TRADER, 10);
    const repos = await tenantRepos(core);
    const account = await repos.accounts.load(`account:${TRADER}`);
    await repos.accounts.save({ ...account!, balanceMicro: 123 }, core.clock.now());

    const report = await core.useCases.replayLedger.execute({ tenantId: TENANT_A, rebuild: true });

    expect(report).toMatchObject({ rebuilt: true, differences: [{ what: "balance", expected: 10 * CREDIT, actual: 123 }] });
    expect((await repos.accounts.load(`account:${TRADER}`))?.balanceMicro).toBe(10 * CREDIT);
    expect((await core.useCases.replayLedger.execute({ tenantId: TENANT_A, rebuild: false })).differences).toEqual([]);
  });

  it("reports a stream that cannot be folded, compares the others and refuses to rebuild", async () => {
    const core = await createCore();
    await grant(core, TRADER, 10);
    const repos = await tenantRepos(core);
    // A withdrawal of more than the balance: the ledger holds an event no balance could have allowed.
    await repos.ledger.append({
      streamId: "account:broke",
      expectedVersion: 0,
      events: [{ type: "WithdrawalDebited", data: { withdrawalId: "w-1", amountMicro: 5 * CREDIT } }],
      meta: META,
      recordedAt: core.clock.now(),
    });
    await repos.accounts.save({ streamId: "account:broke", kind: "user", ownerId: "broke", marketId: null, balanceMicro: 3, positions: {}, version: 1 }, core.clock.now());
    const damaged = await repos.accounts.load(`account:${TRADER}`);
    await repos.accounts.save({ ...damaged!, balanceMicro: 2 }, core.clock.now());

    const report = await core.useCases.replayLedger.execute({ tenantId: TENANT_A, rebuild: true });

    expect(report.rebuilt).toBe(false);
    expect(report.differences).toEqual([
      { streamId: "account:broke", what: "unfoldable", expected: expect.stringContaining("balances and holdings never go below zero"), actual: { balanceMicro: 3, version: 1 } },
      { streamId: `account:${TRADER}`, what: "balance", expected: 10 * CREDIT, actual: 2 },
    ]);
    expect((await repos.accounts.load(`account:${TRADER}`))?.balanceMicro).toBe(2);
  });

  it("is not available for a tenant that is not registered", async () => {
    const core = await createCore({ provision: false });
    await expect(core.useCases.replayLedger.execute({ tenantId: TENANT_A, rebuild: false })).rejects.toMatchObject({ kind: "not_found" });
  });
});
