import { describe, expect, it } from "vitest";
import { LedgerConflict } from "../../src/usecases/errors.js";
import { DebitWithdrawal } from "../../src/usecases/debit-withdrawal.js";
import { PAYMENT_EVENTS_CONSUMER } from "../../src/usecases/support.js";
import type { DebitInput, GrantCreditsInput } from "../../src/usecases/use-cases.js";
import { serviceCaller } from "../support/fakes.js";
import { CREDIT, TENANT_A, TENANT_B, TRADER, balanceOf, createCore, depositSucceeded, expectReplayEqual, grant, systemValue, withdrawalFailed, wrapRepositories } from "./core.js";
import type { Core } from "./core.js";

const W1 = "018f3c1e-7a00-7000-8000-0000000000d1";
const W2 = "018f3c1e-7a00-7000-8000-0000000000d2";

const ledgerOf = (core: Core, tenantId = TENANT_A) => core.store.snapshot().tenantData[tenantId]?.ledger ?? [];
const outboxOf = (core: Core) => core.store.snapshot().outbox;

describe("GrantCredits", () => {
  const request = (patch: Partial<GrantCreditsInput> = {}): GrantCreditsInput => ({ tenantId: TENANT_A, userId: TRADER, amount: 250, grantId: "seed-1", reason: "demo", ...patch });

  it("credits a user once per grant id and tags the event as seed data", async () => {
    const core = await createCore();
    const { grantCredits } = core.useCases;

    expect(await grantCredits.execute(request())).toBe("granted");
    expect(await grantCredits.execute(request())).toBe("duplicate");
    expect(await grantCredits.execute(request({ grantId: "seed-2", amount: 50 }))).toBe("granted");

    expect(balanceOf(core, TRADER)).toBe(300 * CREDIT);
    expect(ledgerOf(core)[0]).toMatchObject({
      type: "CreditsGranted",
      businessKey: "seed-1",
      data: { grantId: "seed-1", amountMicro: 250 * CREDIT, reason: "demo" },
      meta: { actor: "seed" },
    });
    expect(ledgerOf(core)).toHaveLength(2);
    await expectReplayEqual(core);
  });

  it("refuses an unknown tenant and every invalid field, and writes nothing", async () => {
    const core = await createCore({ provision: false });
    const attempt = (patch: Partial<GrantCreditsInput>) => core.useCases.grantCredits.execute(request(patch));

    await expect(attempt({})).rejects.toMatchObject({ kind: "unavailable", code: "tenant_not_ready" });
    const invalid: Array<[Partial<GrantCreditsInput>, string]> = [
      [{ tenantId: "not-a-uuid" }, "tenantId"],
      [{ userId: "" }, "userId"],
      [{ amount: 0 }, "amount"],
      [{ amount: 1.5 }, "amount"],
      [{ grantId: "has space" }, "grantId"],
      [{ reason: "   " }, "reason"],
    ];
    for (const [patch, field] of invalid) await expect(attempt(patch)).rejects.toMatchObject({ kind: "validation", fields: [{ field }] });
    expect(core.store.snapshot().tenantData).toEqual({});
  });
});

describe("DebitWithdrawal", () => {
  const request = (patch: Partial<DebitInput> = {}): DebitInput => ({ caller: serviceCaller("payments"), idempotencyKey: undefined, withdrawalId: W1, tenantId: TENANT_A, userId: TRADER, amount: 40, ...patch });

  it("takes whole credits from the balance and records who asked", async () => {
    const core = await createCore();
    await grant(core, TRADER, 100);
    const before = systemValue(core);

    expect(await core.useCases.debitWithdrawal.execute(request())).toEqual({ kind: "debited", withdrawalId: W1 });

    expect(balanceOf(core, TRADER)).toBe(60 * CREDIT);
    expect(systemValue(core)).toBe(before - 40 * CREDIT);
    expect(ledgerOf(core).at(-1)).toMatchObject({
      type: "WithdrawalDebited",
      businessKey: W1,
      data: { withdrawalId: W1, amountMicro: 40 * CREDIT },
      meta: { actor: "client:payments", correlationId: "corr-payments", causationId: "req-payments" },
    });
    await expectReplayEqual(core);
  });

  it("answers a repeat from the stored result and debits once", async () => {
    const core = await createCore();
    await grant(core, TRADER, 100);
    await core.useCases.debitWithdrawal.execute(request());

    const again = await core.useCases.debitWithdrawal.execute(request({ idempotencyKey: W1.toUpperCase(), withdrawalId: W1.toUpperCase() }));

    expect(again).toEqual({ kind: "debited", withdrawalId: W1 });
    expect(balanceOf(core, TRADER)).toBe(60 * CREDIT);
    expect(ledgerOf(core).filter((event) => event.type === "WithdrawalDebited")).toHaveLength(1);
  });

  it("keeps a refusal for too few credits as final, even after a deposit", async () => {
    const core = await createCore();
    await grant(core, TRADER, 10);

    expect(await core.useCases.debitWithdrawal.execute(request())).toEqual({ kind: "insufficient_credits", withdrawalId: W1 });
    expect(balanceOf(core, TRADER)).toBe(10 * CREDIT);
    expect(ledgerOf(core)).toHaveLength(1);

    await grant(core, TRADER, 500);
    expect(await core.useCases.debitWithdrawal.execute(request())).toEqual({ kind: "insufficient_credits", withdrawalId: W1 });
    expect(balanceOf(core, TRADER)).toBe(510 * CREDIT);
    expect(await core.useCases.debitWithdrawal.execute(request({ withdrawalId: W2 }))).toEqual({ kind: "debited", withdrawalId: W2 });
  });

  it("treats a user without an account as a balance of zero, and creates no account", async () => {
    const core = await createCore();
    expect((await core.useCases.debitWithdrawal.execute(request({ userId: "nobody" }))).kind).toBe("insufficient_credits");
    expect(core.store.snapshot().tenantData[TENANT_A]?.accounts).toEqual([]);
  });

  it("refuses the same withdrawal with other values, or for another tenant, and leaves no trace", async () => {
    const core = await createCore();
    await grant(core, TRADER, 100);
    await grant(core, TRADER, 100, TENANT_B);
    await core.useCases.debitWithdrawal.execute(request());
    const before = core.store.snapshot();

    await expect(core.useCases.debitWithdrawal.execute(request({ amount: 41 }))).rejects.toMatchObject({ kind: "unprocessable", code: "idempotency_key_reused" });
    await expect(core.useCases.debitWithdrawal.execute(request({ userId: "someone-else" }))).rejects.toMatchObject({ code: "idempotency_key_reused" });
    await expect(core.useCases.debitWithdrawal.execute(request({ tenantId: TENANT_B }))).rejects.toMatchObject({ code: "idempotency_key_reused" });

    expect(core.store.snapshot()).toEqual(before);
  });

  it("checks the ids, the amount and the header before it touches anything", async () => {
    const core = await createCore({ provision: false });
    const invalid: Array<[Partial<DebitInput>, string]> = [
      [{ withdrawalId: "w-1" }, "withdrawalId"],
      [{ tenantId: "nope" }, "tenantId"],
      [{ userId: " " }, "userId"],
      [{ amount: 0 }, "amount"],
      [{ amount: 1_000_001 }, "amount"],
      [{ idempotencyKey: W2 }, "Idempotency-Key"],
    ];
    for (const [patch, field] of invalid) await expect(core.useCases.debitWithdrawal.execute(request(patch))).rejects.toMatchObject({ kind: "validation", fields: [{ field }] });
    expect(core.store.snapshot().tenants).toEqual([]);
  });

  it("provisions a tenant whose TenantCreated has not been seen", async () => {
    const core = await createCore({ provision: false });
    expect((await core.useCases.debitWithdrawal.execute(request())).kind).toBe("insufficient_credits");
    expect(core.store.snapshot().tenants).toEqual([TENANT_A]);
  });

  it("decides again when another writer wins the append, and debits once", async () => {
    const core = await createCore();
    await grant(core, TRADER, 100);
    let lost = 0;
    const racing = new DebitWithdrawal({
      ...core.deps,
      store: wrapRepositories(core.store, (repositories) => ({
        ...repositories,
        ledger: {
          ...repositories.ledger,
          append: (batch) => (lost++ < 2 ? Promise.reject(new LedgerConflict("version", batch.streamId)) : repositories.ledger.append(batch)),
        },
      })),
    });

    expect(await racing.execute(request())).toEqual({ kind: "debited", withdrawalId: W1 });

    expect(lost).toBe(3);
    expect(balanceOf(core, TRADER)).toBe(60 * CREDIT);
    expect(ledgerOf(core).filter((event) => event.type === "WithdrawalDebited")).toHaveLength(1);
  });

  it("answers 503 concurrent_update when every attempt loses", async () => {
    const core = await createCore();
    await grant(core, TRADER, 100);
    const racing = new DebitWithdrawal({
      ...core.deps,
      store: wrapRepositories(core.store, (repositories) => ({
        ...repositories,
        ledger: { ...repositories.ledger, append: (batch) => Promise.reject(new LedgerConflict("business_key", batch.streamId)) },
      })),
    });
    await expect(racing.execute(request())).rejects.toMatchObject({ kind: "unavailable", code: "concurrent_update" });
    expect(balanceOf(core, TRADER)).toBe(100 * CREDIT);
  });
});

describe("RecordPaymentEvent: deposits", () => {
  it("credits a deposit once, whether the event or only its deposit id comes again", async () => {
    const core = await createCore();
    const { recordPaymentEvent } = core.useCases;
    const notice = depositSucceeded(core, TRADER, 75, { depositId: "dep-1" });

    expect(await recordPaymentEvent.execute(notice)).toBe("credited");
    expect(await recordPaymentEvent.execute(notice)).toBe("duplicate");
    expect(await recordPaymentEvent.execute(depositSucceeded(core, TRADER, 75, { depositId: "dep-1" }))).toBe("duplicate");

    expect(balanceOf(core, TRADER)).toBe(75 * CREDIT);
    expect(ledgerOf(core)).toEqual([expect.objectContaining({ type: "DepositCredited", businessKey: "dep-1", meta: { correlationId: "corr-payments", causationId: notice.eventId, actor: "system" } })]);
    expect(core.store.snapshot().inbox.filter((row) => row.consumer === PAYMENT_EVENTS_CONSUMER)).toHaveLength(2);
    await expectReplayEqual(core);
  });

  it("adds to an existing balance and keeps users and tenants apart", async () => {
    const core = await createCore();
    await grant(core, TRADER, 10);
    await core.useCases.recordPaymentEvent.execute(depositSucceeded(core, TRADER, 5));
    await core.useCases.recordPaymentEvent.execute(depositSucceeded(core, "user-2", 7));
    await core.useCases.recordPaymentEvent.execute(depositSucceeded(core, TRADER, 9, { tenantId: TENANT_B }));

    expect([balanceOf(core, TRADER), balanceOf(core, "user-2"), balanceOf(core, TRADER, TENANT_B)]).toEqual([15 * CREDIT, 7 * CREDIT, 9 * CREDIT]);
  });

  it("provisions a tenant whose TenantCreated has not been seen", async () => {
    const core = await createCore({ provision: false });
    expect(await core.useCases.recordPaymentEvent.execute(depositSucceeded(core, TRADER, 3))).toBe("credited");
    expect(core.store.snapshot().tenants).toEqual([TENANT_A]);
  });
});

describe("RecordPaymentEvent: failed withdrawals", () => {
  async function debited(core: Core, credits = 40, userId = TRADER) {
    await grant(core, userId, 100);
    await core.useCases.debitWithdrawal.execute({ caller: serviceCaller("payments"), idempotencyKey: undefined, withdrawalId: W1, tenantId: TENANT_A, userId, amount: credits });
  }

  it("gives back exactly what was debited, once, and publishes WithdrawalRefunded", async () => {
    const core = await createCore();
    await debited(core);
    const notice = withdrawalFailed(core, W1, TRADER, 40);

    expect(await core.useCases.recordPaymentEvent.execute(notice)).toBe("refunded");

    expect(balanceOf(core, TRADER)).toBe(100 * CREDIT);
    expect(ledgerOf(core).at(-1)).toMatchObject({ type: "WithdrawalRefunded", businessKey: W1, data: { withdrawalId: W1, amountMicro: 40 * CREDIT } });
    expect(outboxOf(core)).toHaveLength(1);
    expect(outboxOf(core)[0]).toMatchObject({
      aggregateId: W1,
      subject: `chance.trading.WithdrawalRefunded.${TENANT_A}`,
      payload: { type: "si.chance.trading.WithdrawalRefunded.v1", causationid: notice.eventId, data: { withdrawalId: W1, userId: TRADER, amount: 40 } },
    });
    await expectReplayEqual(core);
  });

  it("refunds once: neither the same event nor another event for the withdrawal pays again", async () => {
    const core = await createCore();
    await debited(core);
    const notice = withdrawalFailed(core, W1, TRADER, 40);
    await core.useCases.recordPaymentEvent.execute(notice);

    expect(await core.useCases.recordPaymentEvent.execute(notice)).toBe("duplicate");
    expect(await core.useCases.recordPaymentEvent.execute(withdrawalFailed(core, W1, TRADER, 40))).toBe("duplicate");

    expect(balanceOf(core, TRADER)).toBe(100 * CREDIT);
    expect(outboxOf(core)).toHaveLength(1);
  });

  it("refunds the debited account and amount whatever the event names, and logs the difference", async () => {
    const core = await createCore();
    await debited(core);

    expect(await core.useCases.recordPaymentEvent.execute(withdrawalFailed(core, W1, "someone-else", 90))).toBe("refunded");

    expect(balanceOf(core, TRADER)).toBe(100 * CREDIT);
    expect(balanceOf(core, "someone-else")).toBe(0);
    const [line, ...more] = core.logger.lines.filter(({ level }) => level === "error");
    expect(line?.fields).toMatchObject({ withdrawalId: W1, sameUser: false, eventAmount: 90, debitedMicro: 40 * CREDIT, needsPerson: true });
    expect(JSON.stringify(line)).not.toMatch(new RegExp(`someone-else|${TRADER}`));
    expect(more).toEqual([]);
    expect(outboxOf(core)[0]?.payload.data).toMatchObject({ userId: TRADER, amount: 40 });
  });

  it("refunds a debit even when the balance has fallen to zero since", async () => {
    const core = await createCore();
    await debited(core, 100);
    expect(balanceOf(core, TRADER)).toBe(0);
    await core.useCases.recordPaymentEvent.execute(withdrawalFailed(core, W1, TRADER, 100));
    expect(balanceOf(core, TRADER)).toBe(100 * CREDIT);
  });

  it("asks for a person once and changes nothing for a withdrawal that was never debited", async () => {
    const core = await createCore();
    await grant(core, TRADER, 10);
    const before = ledgerOf(core).length;

    const notice = withdrawalFailed(core, W2, TRADER, 5);
    expect(await core.useCases.recordPaymentEvent.execute(notice)).toBe("no_debit");
    expect(await core.useCases.recordPaymentEvent.execute(notice)).toBe("duplicate");

    expect(ledgerOf(core)).toHaveLength(before);
    expect(outboxOf(core)).toEqual([]);
    const lines = core.logger.lines.filter(({ level }) => level === "error");
    expect(lines).toEqual([{ level: "error", message: expect.stringContaining("never debited"), fields: expect.objectContaining({ withdrawalId: W2, needsPerson: true }) }]);
    expect(JSON.stringify(lines)).not.toContain(TRADER);
  });

  it("fails on a debit that is not on a user stream, and rolls its inbox entry back", async () => {
    const core = await createCore();
    const tenant = await core.store.forTenant(TENANT_A);
    const botStream = `bot:${"018f3c1e-7a00-7000-8000-000000000101"}`;
    await tenant!.repositories.ledger.append({
      streamId: botStream,
      expectedVersion: 0,
      events: [{ type: "WithdrawalDebited", data: { withdrawalId: W1, amountMicro: CREDIT } }],
      meta: { correlationId: "c", causationId: "k", actor: "test" },
      recordedAt: core.clock.now(),
    });

    await expect(core.useCases.recordPaymentEvent.execute(withdrawalFailed(core, W1, TRADER, 1))).rejects.toThrow(/not on a user stream/);
    expect(core.store.snapshot().inbox).toEqual([]);
  });

  it("fails when the debited account has no projection", async () => {
    const core = await createCore();
    await debited(core);
    const tenant = await core.store.forTenant(TENANT_A);
    await tenant!.repositories.accounts.clear();
    await expect(core.useCases.recordPaymentEvent.execute(withdrawalFailed(core, W1, TRADER, 40))).rejects.toThrow(/no projection/);
  });
});
