import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CREDIT, TENANT_A, TENANT_B, TRADER, balanceOf, grant } from "../usecases/core.js";
import { callInternal, createHarness, expectInternalContract, sign, signService, signStranger } from "../support/harness.js";
import type { Harness } from "../support/harness.js";

const DEBITS = "/v1/internal/debits";
const WITHDRAWAL = "018f3c1e-7a00-7000-8000-0000000000d1";
const debitBody = (patch: Record<string, unknown> = {}) => ({ withdrawalId: WITHDRAWAL, tenantId: TENANT_A, userId: TRADER, amount: 40, ...patch });

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.close();
});
beforeEach(() => {
  h.failKeys(false);
});

describe("the internal port: who may call", () => {
  it("answers 401 with a challenge when there is no usable bearer token", async () => {
    const token = await signService("payments");
    const attempts: Array<[string, Record<string, string>]> = [
      ["no header", {}],
      ["another scheme", { authorization: `Basic ${token}` }],
      ["two tokens", { authorization: `Bearer ${token} ${token}` }],
      ["not a token", { authorization: "Bearer abc.def.ghi" }],
    ];
    for (const [label, headers] of attempts) {
      const answer = await callInternal(h, "POST", DEBITS, { body: debitBody(), headers });
      expect(answer.status, label).toBe(401);
      expect(answer.headers["www-authenticate"], label).toMatch(/^Bearer/);
      expect(answer.body).toMatchObject({ code: "unauthorized" });
      expectInternalContract(DEBITS, "POST", answer);
    }
  });

  it("refuses tokens that are expired, have no expiry or no subject, are signed by another key, or are meant for another audience or issuer", async () => {
    const bad = [
      await signService("payments", { expiresIn: -10 }),
      await signService("payments", { noExpiry: true }),
      await signService("payments", { sub: "" }),
      await signStranger({ azp: "payments" }),
      await signService("payments", { audience: "somebody-else" }),
      await signService("payments", { issuer: "http://localhost:8081/realms/other" }),
    ];
    for (const token of bad) expect((await callInternal(h, "POST", DEBITS, { token, body: debitBody() })).status).toBe(401);
  });

  it("answers 403 to another client and to a token that names none, before it looks at the body", async () => {
    for (const token of [await signService("markets"), await signService("market-maker"), await sign({ azp: "stranger" }), await sign()]) {
      const answer = await callInternal(h, "POST", DEBITS, { token, body: { nonsense: true } });
      expect(answer.status).toBe(403);
      expect(answer.body).toMatchObject({ code: "forbidden" });
      expectInternalContract(DEBITS, "POST", answer);
    }
  });

  it("answers 503 with Retry-After when the signing keys cannot be fetched, and recovers", async () => {
    const token = await signService("payments");
    h.failKeys(true);
    const down = await callInternal(h, "POST", DEBITS, { token, body: debitBody() });
    expect(down.status).toBe(503);
    expect(down.headers["retry-after"]).toBe("5");
    expect(down.body).toMatchObject({ code: "identity_provider_unavailable" });
    expectInternalContract(DEBITS, "POST", down);

    h.failKeys(false);
    const unaffordable = debitBody({ withdrawalId: "018f3c1e-7a00-7000-8000-0000000000d3", userId: "nobody" });
    expect((await callInternal(h, "POST", DEBITS, { token, body: unaffordable })).status).toBe(409);
  });

  it("carries a correlation id through, as sent or as made", async () => {
    const token = await signService("payments");
    const sent = await callInternal(h, "POST", DEBITS, { token, body: debitBody({ amount: 0 }), headers: { "x-correlation-id": "saga-42" } });
    expect(sent.headers["x-correlation-id"]).toBe("saga-42");
    const made = await callInternal(h, "POST", DEBITS, { token, body: debitBody({ amount: 0 }), headers: { "x-correlation-id": "has spaces!" } });
    expect(made.headers["x-correlation-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("POST /v1/internal/debits", () => {
  it("debits and answers 200, and answers a repeat the same way without debiting again", async () => {
    await grant(h.core, TRADER, 100);
    const token = await signService("payments");

    const first = await callInternal(h, "POST", DEBITS, { token, body: debitBody(), headers: { "idempotency-key": WITHDRAWAL } });
    const again = await callInternal(h, "POST", DEBITS, { token, body: debitBody() });

    for (const answer of [first, again]) {
      expect(answer.status).toBe(200);
      expect(answer.body).toEqual({ withdrawalId: WITHDRAWAL, status: "debited" });
      expectInternalContract(DEBITS, "POST", answer);
    }
    expect(balanceOf(h.core, TRADER)).toBe(60 * CREDIT);
  });

  it("answers 409 insufficient_credits for too few credits, every time", async () => {
    const token = await signService("payments");
    const body = debitBody({ withdrawalId: "018f3c1e-7a00-7000-8000-0000000000d2", amount: 5000 });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const answer = await callInternal(h, "POST", DEBITS, { token, body });
      expect(answer.status).toBe(409);
      expect(answer.body).toMatchObject({ code: "insufficient_credits", type: "urn:chance:problem:insufficient-credits" });
      expectInternalContract(DEBITS, "POST", answer);
    }
  });

  it("answers 422 when the withdrawal id comes back with other values or for another tenant", async () => {
    const token = await signService("payments");
    for (const patch of [{ amount: 41 }, { tenantId: TENANT_B }]) {
      const answer = await callInternal(h, "POST", DEBITS, { token, body: debitBody(patch) });
      expect(answer.status).toBe(422);
      expect(answer.body).toMatchObject({ code: "idempotency_key_reused" });
      expectInternalContract(DEBITS, "POST", answer);
    }
  });

  it("answers 400 with the wrong fields named, and for an Idempotency-Key that is not the withdrawal id", async () => {
    const token = await signService("payments");
    const invalid = await callInternal(h, "POST", DEBITS, { token, body: { withdrawalId: "x", tenantId: TENANT_A, amount: 0, extra: 1 } });
    expect(invalid.status).toBe(400);
    expect(invalid.body).toMatchObject({ code: "validation_failed" });
    expect((invalid.body?.["errors"] as Array<{ field: string }>).map((issue) => issue.field).sort()).toEqual(["amount", "extra", "userId", "withdrawalId"]);
    expectInternalContract(DEBITS, "POST", invalid);

    const header = await callInternal(h, "POST", DEBITS, { token, body: debitBody(), headers: { "idempotency-key": "018f3c1e-7a00-7000-8000-0000000000d9" } });
    expect(header.status).toBe(400);
    expect(header.body?.["errors"]).toEqual([expect.objectContaining({ field: "Idempotency-Key" })]);
  });
});
