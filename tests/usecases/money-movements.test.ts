import { describe, expect, it } from "vitest";
import type { GrantCreditsInput } from "../../src/usecases/use-cases.js";
import { CREDIT, TENANT_A, TRADER, balanceOf, createCore, expectReplayEqual } from "./core.js";

const ledgerOf = (core: Awaited<ReturnType<typeof createCore>>) => core.store.snapshot().tenantData[TENANT_A]?.ledger ?? [];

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
