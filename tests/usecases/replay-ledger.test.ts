import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import type { AccountState, LedgerEvent } from "../../src/domain/ledger.js";
import { ReplayLedger } from "../../src/usecases/replay-ledger.js";
import { CREDIT, MARKET_1, TENANT_A, TENANT_B, TRADER, accountsOf, createCore, grant, marketResolved, openMarket, order, wrapRepositories } from "./core.js";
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

  it("lets go of the events of a batch before it reads on, however long the ledger is", async () => {
    const core = await createCore();
    for (let n = 0; n < 12; n += 1) await grant(core, TRADER, 1);
    setFlagsFromString("--expose-gc");
    const collectGarbage = runInNewContext("gc") as () => void;
    const read: WeakRef<object>[] = [];
    const held: number[] = [];
    const watched = wrapRepositories(core.store, (repositories) => ({
      ...repositories,
      ledger: {
        ...repositories.ledger,
        readAll: async (after, limit) => {
          // A WeakRef holds its target until the current task has ended.
          await new Promise((resolve) => setImmediate(resolve));
          collectGarbage();
          held.push(read.filter((event) => event.deref() !== undefined).length);
          const batch = structuredClone(await repositories.ledger.readAll(after, limit));
          read.push(...batch.map((event) => new WeakRef(event)));
          return batch;
        },
      },
    }));

    const report = await new ReplayLedger({ ...core.deps, store: watched }, 2).execute({ tenantId: TENANT_A, rebuild: false });

    expect(report).toMatchObject({ events: 12, streams: 1, differences: [] });
    expect(held).toHaveLength(7);
    // The batch just folded may still be in a register of the loop; none before it is.
    expect(Math.max(...held)).toBeLessThanOrEqual(2);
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

  it("names a stored projection whose owner differs from the replayed one, and rebuilds it", async () => {
    const core = await createCore();
    await grant(core, TRADER, 10);
    const repos = await tenantRepos(core);
    const account = await repos.accounts.load(`account:${TRADER}`);
    await repos.accounts.save({ ...account!, ownerId: "someone-else" }, core.clock.now());

    const report = await core.useCases.replayLedger.execute({ tenantId: TENANT_A, rebuild: true });

    expect(report.differences).toEqual([{ streamId: `account:${TRADER}`, what: "owner", expected: TRADER, actual: "someone-else" }]);
    expect((await repos.accounts.load(`account:${TRADER}`))?.ownerId).toBe(TRADER);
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

  it("stops a stream at its first event that breaks a rule, also when valid ones follow in later batches", async () => {
    const core = await createCore();
    await grant(core, TRADER, 10);
    const { ledger } = await tenantRepos(core);
    const events: LedgerEvent[] = [
      { type: "CreditsGranted", data: { grantId: "g-1", amountMicro: 1, reason: "test" } },
      { type: "WithdrawalDebited", data: { withdrawalId: "w-1", amountMicro: 5 } },
      { type: "CreditsGranted", data: { grantId: "g-2", amountMicro: 9, reason: "test" } },
    ];
    await ledger.append({ streamId: "account:broke", expectedVersion: 0, events, meta: META, recordedAt: core.clock.now() });

    const report = await new ReplayLedger(core.deps, 1).execute({ tenantId: TENANT_A, rebuild: true });

    expect(report).toEqual({ tenantId: TENANT_A, events: 4, streams: 2, rebuilt: false, differences: [{ streamId: "account:broke", what: "unfoldable", expected: expect.any(String), actual: null }] });
  });

  it("is not available for a tenant that is not registered", async () => {
    const core = await createCore({ provision: false });
    await expect(core.useCases.replayLedger.execute({ tenantId: TENANT_A, rebuild: false })).rejects.toMatchObject({ kind: "not_found" });
  });
});

describe("ReplayLedger over trades", () => {
  const OTHER = "trader-2";
  const WITHDRAWAL = "018f3c1e-7a00-7000-8000-0000000000d1";

  /** A funded market, two traders who bought from the bot on different sides, and a withdrawal by one of them. */
  async function tradedLedger(): Promise<Core> {
    const core = await createCore();
    await openMarket(core);
    await grant(core, TRADER, 200);
    await grant(core, OTHER, 100);
    await order(core, TRADER, { amount: 40 });
    await order(core, OTHER, { side: "NO", amount: 30 });
    const caller = { client: "payments" as const, correlationId: "c", causationId: "r" };
    await core.useCases.debitWithdrawal.execute({ caller, idempotencyKey: undefined, withdrawalId: WITHDRAWAL, tenantId: TENANT_A, userId: OTHER, amount: 10 });
    return core;
  }

  const rewriteAccount = async (core: Core, streamId: string, change: (account: AccountState) => AccountState) => {
    const tenant = await core.store.forTenant(TENANT_A);
    await tenant?.transaction(async ({ accounts }) => {
      const account = await accounts.load(streamId);
      if (account === null) throw new Error(`no account ${streamId}`);
      await accounts.save(change(account), core.clock.now());
    });
  };

  it("finds the projections of buyers and of the bot account equal to the ledger, also after the settlement", async () => {
    const core = await tradedLedger();
    const ledger = core.store.snapshot().tenantData[TENANT_A]?.ledger ?? [];
    const replay = (batchSize?: number) => new ReplayLedger(core.deps, batchSize).execute({ tenantId: TENANT_A, rebuild: false });

    expect(await replay()).toEqual({ tenantId: TENANT_A, events: ledger.length, streams: 4, differences: [], rebuilt: false });

    await core.useCases.recordMarketEvent.execute(marketResolved(core, "YES"));
    const settled = await replay(3);
    expect(settled.differences).toEqual([]);
    expect(settled.events).toBeGreaterThan(ledger.length);
  });

  it("names what drifted on a trader and on the bot account, in stream order", async () => {
    const core = await tradedLedger();
    await rewriteAccount(core, `account:${TRADER}`, (account) => ({ ...account, balanceMicro: account.balanceMicro + 1 }));
    await rewriteAccount(core, `bot:${MARKET_1}`, (account) => ({ ...account, positions: { [MARKET_1]: { yesMicro: 1, noMicro: 1 } } }));

    const { differences } = await core.useCases.replayLedger.execute({ tenantId: TENANT_A, rebuild: false });

    expect(differences).toEqual([
      { streamId: `account:${TRADER}`, what: "balance", expected: 160 * CREDIT, actual: 160 * CREDIT + 1 },
      { streamId: `bot:${MARKET_1}`, what: "position", marketId: MARKET_1, expected: { yesMicro: 900 * CREDIT, noMicro: 950 * CREDIT }, actual: { yesMicro: 1, noMicro: 1 } },
    ]);
  });

  it("rebuilds exactly the accounts the orders left behind", async () => {
    const core = await tradedLedger();
    const byStream = (accounts: AccountState[]) => [...accounts].sort((a, b) => (a.streamId < b.streamId ? -1 : 1));
    const intact = byStream(accountsOf(core));
    await rewriteAccount(core, `account:${OTHER}`, (account) => ({ ...account, balanceMicro: 0, version: 99 }));

    const report = await core.useCases.replayLedger.execute({ tenantId: TENANT_A, rebuild: true });

    expect(report.differences.map((difference) => difference.what)).toEqual(["balance", "version"]);
    expect(byStream(accountsOf(core))).toEqual(intact);
  });

  it("takes the replay lock before it reads anything", async () => {
    const core = await tradedLedger();
    const calls: string[] = [];
    const watched = wrapRepositories(core.store, (repositories) => ({
      ...repositories,
      ledger: {
        ...repositories.ledger,
        lockForReplay: () => {
          calls.push("lock");
          return repositories.ledger.lockForReplay();
        },
        readAll: (after, limit) => {
          calls.push("read");
          return repositories.ledger.readAll(after, limit);
        },
      },
      accounts: {
        ...repositories.accounts,
        all: () => {
          calls.push("accounts");
          return repositories.accounts.all();
        },
      },
    }));

    await new ReplayLedger({ ...core.deps, store: watched }).execute({ tenantId: TENANT_A, rebuild: false });

    expect(calls[0]).toBe("lock");
    expect(calls.at(-1)).toBe("accounts");
  });
});
