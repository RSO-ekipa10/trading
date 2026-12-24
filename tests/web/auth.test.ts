import { errors } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MARKET_1, TENANT_A, TENANT_B } from "../support/fakes.js";
import { asPlatformAdmin, asTenantAdmin, asTrader, call, createHarness, expectPublicContract, newKey, sign, signStranger, withKey } from "../support/harness.js";
import type { Answer, Harness } from "../support/harness.js";
import { TENANT_ADMIN_GROUP, TRADER_GROUP } from "../support/tokens.js";
import type { TokenOptions } from "../support/tokens.js";

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
beforeEach(() => {
  h.failKeys(false);
});
afterAll(() => h.close());

const QUOTE = `/v1/trading/quote?marketId=${MARKET_1}&side=YES&amount=10`;
const ORDER = { marketId: MARKET_1, side: "YES", amount: 10 };
const PORTFOLIO = "/v1/trading/portfolio";

/** The three public operations, each with a request that is valid, so that only the caller can be at fault. */
const operations = [
  { name: "quote", path: "/v1/trading/quote", method: "GET", url: QUOTE, body: undefined },
  { name: "order", path: "/v1/trading/orders", method: "POST", url: "/v1/trading/orders", body: ORDER },
  { name: "portfolio", path: PORTFOLIO, method: "GET", url: PORTFOLIO, body: undefined },
] as const;

type Operation = (typeof operations)[number];

const callOperation = (operation: Operation, options: { user?: TokenOptions; headers?: Record<string, string> } = {}): Promise<Answer> =>
  call(h, operation.method, operation.url, {
    ...options,
    headers: { ...(operation.name === "order" ? withKey(newKey(h.core)) : {}), ...options.headers },
    ...(operation.body === undefined ? {} : { body: operation.body }),
  });

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const portfolioWith = (headers: Record<string, string>) => call(h, "GET", PORTFOLIO, { headers });

describe("a bearer token is required (401)", () => {
  it("is missing, of another scheme or malformed on every operation", async () => {
    const wrong: Array<Record<string, string>> = [{}, { authorization: "Basic abc" }, { authorization: "Bearer" }, { authorization: "Bearer not.a.jwt" }];
    for (const operation of operations) {
      for (const headers of wrong) {
        const answer = await callOperation(operation, { headers });
        expect(answer.status, `${operation.name} ${JSON.stringify(headers)}`).toBe(401);
        expect(answer.headers["content-type"]).toContain("application/problem+json");
        expect(answer.headers["www-authenticate"]).toContain("Bearer");
        expect(answer.body).toMatchObject({ status: 401, code: "unauthorized", type: "urn:chance:problem:unauthorized" });
        expectPublicContract(operation.path, operation.method, answer);
      }
    }
  });

  it("is wrong in its issuer, audience, signature or lifetime", async () => {
    const tokens = [
      await sign({ ...asTrader(), issuer: "http://localhost:8081/realms/elsewhere" }),
      await sign({ ...asTrader(), audience: "someone-else" }),
      await signStranger(asTrader()),
      await sign({ ...asTrader(), expiresIn: -60 }),
    ];
    for (const token of tokens) expect((await portfolioWith(bearer(token))).status).toBe(401);
  });

  it("has no exp claim, because such a token would never expire", async () => {
    const answer = await portfolioWith(bearer(await sign({ ...asTrader(), noExpiry: true })));
    expect(answer.status).toBe(401);
    expect(answer.headers["www-authenticate"]).toContain("Bearer");
    expect(answer.body).toMatchObject({ status: 401, code: "unauthorized" });
  });

  it("is not signed at all", async () => {
    const part = (json: string) => Buffer.from(json).toString("base64url");
    const unsigned = `${part('{"alg":"none"}')}.${part('{"sub":"x"}')}.`;
    expect((await portfolioWith(bearer(unsigned))).status).toBe(401);
  });

  it("names more than one organization, whatever groups it has in them", async () => {
    const tokens: TokenOptions[] = [
      { sub: "multi-1", memberships: { [TENANT_A]: [TRADER_GROUP], [TENANT_B]: [TRADER_GROUP] } },
      { sub: "multi-2", memberships: { [TENANT_A]: [TRADER_GROUP], [TENANT_B]: [] } },
      { sub: "multi-3", roles: ["trader"], organization: [TENANT_A, TENANT_B] },
    ];
    for (const user of tokens) {
      for (const operation of operations) {
        const answer = await callOperation(operation, { user });
        expect(answer.status, `${operation.name} ${user.sub}`).toBe(401);
        expect(answer.headers["www-authenticate"]).toContain("invalid_token");
      }
    }
  });

  it("is kept out of the logs", async () => {
    const token = await sign(asTrader("logged-trader"));
    await portfolioWith(bearer(token));
    expect(h.logLines.join("")).not.toContain(token);
  });
});

describe("the identity provider's keys cannot be fetched (503)", () => {
  it("answers 503 with Retry-After, not 401, on every operation, and recovers with the keys", async () => {
    h.failKeys(new Error("connect ECONNREFUSED"));
    for (const operation of operations) {
      const answer = await callOperation(operation, { user: asTrader() });
      expect(answer.status, operation.name).toBe(503);
      expect(answer.headers["retry-after"]).toBe("5");
      expect(answer.body).toMatchObject({ code: "identity_provider_unavailable", status: 503 });
      expectPublicContract(operation.path, operation.method, answer);
    }
    h.failKeys(false);
    expect((await call(h, "GET", PORTFOLIO, { user: asTrader() })).status).toBe(200);
  });

  it("is a 503 for a timeout, a broken key set or a network failure, and a 401 for a key that matches no token", async () => {
    for (const failure of [new errors.JWKSTimeout(), new errors.JWKSInvalid("not a key set"), new TypeError("fetch failed")]) {
      h.failKeys(failure);
      expect((await call(h, "GET", PORTFOLIO, { user: asTrader() })).status, failure.name).toBe(503);
    }
    h.failKeys(new errors.JWKSNoMatchingKey());
    expect((await call(h, "GET", PORTFOLIO, { user: asTrader() })).status).toBe(401);
  });
});

/** Every operation answers 403 to a caller with these claims. */
async function expectForbidden(user: TokenOptions): Promise<void> {
  for (const operation of operations) {
    const answer = await callOperation(operation, { user });
    expect(answer.status, `${operation.name} ${JSON.stringify(user)}`).toBe(403);
    expect(answer.body).toMatchObject({ status: 403, code: "forbidden", type: "urn:chance:problem:forbidden" });
    expectPublicContract(operation.path, operation.method, answer);
  }
}

describe("who may use trading (403)", () => {
  it("keeps a platform admin out, also when the token names an organization with a role", async () => {
    await expectForbidden(asPlatformAdmin());
    await expectForbidden({ sub: "platform-2", roles: ["platform-admin"], memberships: { [TENANT_A]: [TRADER_GROUP] } });
    await expectForbidden({ sub: "platform-3", roles: ["platform-admin"], memberships: { [TENANT_A]: [TENANT_ADMIN_GROUP] } });
  });

  it("keeps out a token without an organization, or with one that is no UUID", async () => {
    const users: TokenOptions[] = [
      { sub: "u" },
      { sub: "u", memberships: {} },
      { sub: "u", memberships: { acme: [TENANT_ADMIN_GROUP] } },
      { sub: "u", memberships: { acme: [TRADER_GROUP] } },
    ];
    for (const user of users) await expectForbidden(user);
  });

  it("is decided before the query or the body is looked at", async () => {
    const answers = [
      await call(h, "GET", "/v1/trading/quote?nonsense=1", { user: asPlatformAdmin() }),
      await call(h, "GET", `${PORTFOLIO}?limit=0`, { user: asPlatformAdmin() }),
      await call(h, "POST", "/v1/trading/orders", { user: asTenantAdmin(), body: { nonsense: true } }),
      await call(h, "POST", "/v1/trading/orders", { user: asPlatformAdmin(), body: { marketId: "not-a-uuid", side: "MAYBE", amount: "ten" } }),
    ];
    expect(answers.map((answer) => answer.status)).toEqual([403, 403, 403, 403]);
  });

  it("lets a tenant admin quote and read the portfolio, with the markets funded, but not order", async () => {
    const user = asTenantAdmin();
    expect((await call(h, "GET", QUOTE, { user })).status).not.toBe(403);
    const portfolio = await call(h, "GET", PORTFOLIO, { user });
    expect(portfolio.status).toBe(200);
    expect(portfolio.body?.["fundedMarkets"]).toEqual([]);

    const order = await call(h, "POST", "/v1/trading/orders", { user, headers: withKey(newKey(h.core)), body: ORDER });
    expect(order.status).toBe(403);
    expect(order.body).toMatchObject({ code: "forbidden", detail: "Only traders buy and sell shares" });
  });

  it("lets a trader quote, read the portfolio, without funded markets, and order", async () => {
    const user = asTrader();
    expect((await call(h, "GET", QUOTE, { user })).status).not.toBe(403);
    const portfolio = await call(h, "GET", PORTFOLIO, { user });
    expect(portfolio.status).toBe(200);
    expect(portfolio.body?.["fundedMarkets"]).toBeNull();
    expect((await call(h, "POST", "/v1/trading/orders", { user, headers: withKey(newKey(h.core)), body: ORDER })).status).not.toBe(403);
  });

  it("wants exactly one group in the organization, and one that gives a role", async () => {
    const groups: Array<[string, string[]]> = [
      ["both roles", [TRADER_GROUP, TENANT_ADMIN_GROUP]],
      ["both roles, the other way round", [TENANT_ADMIN_GROUP, TRADER_GROUP]],
      ["none", []],
      ["an unknown group", ["/viewer"]],
      ["a nested group", ["/trader/sub"]],
      ["a path without the slash", ["trader"]],
      ["another letter case", ["/Trader"]],
      ["an empty name", [""]],
      ["a role and an unknown group", [TRADER_GROUP, "/viewer"]],
      ["one role twice", [TRADER_GROUP, TRADER_GROUP]],
    ];
    for (const [name, list] of groups) await expectForbidden({ sub: `groups: ${name}`, memberships: { [TENANT_A]: list } });

    const both = await call(h, "GET", PORTFOLIO, { user: { sub: "both", memberships: { [TENANT_A]: [TRADER_GROUP, TENANT_ADMIN_GROUP] } } });
    expect(both.body).toMatchObject({ code: "forbidden", detail: expect.stringContaining("exactly one group") });
  });

  it("finds no group in an organization claim of the wrong shape", async () => {
    // The organization is named but its entry cannot hold a group: nothing, another key, or a groups member of the wrong type.
    const entries: unknown[] = [
      {},
      { id: "1" },
      "/trader",
      null,
      { group: [TRADER_GROUP], role: "trader", roles: ["trader"] },
      ...["/trader", { 0: "/trader" }, [42], [[TRADER_GROUP]], [{ path: TRADER_GROUP }]].map((groups) => ({ groups })),
    ];
    const claims = [[TENANT_A], TENANT_A, ...entries.map((entry) => ({ [TENANT_A]: entry }))];
    for (const organization of claims) await expectForbidden({ sub: "shape", organization });
  });

  it("no longer reads a realm role trader or tenant-admin as the role", async () => {
    const realmRoles = [["trader"], ["tenant-admin"], ["trader", "tenant-admin"]];
    for (const roles of realmRoles) {
      await expectForbidden({ sub: "old", roles, organization: [TENANT_A] });
      await expectForbidden({ sub: "old", roles, memberships: { [TENANT_A]: [] } });
    }
    await expectForbidden({ sub: "old", roles: ["trader"], organization: TENANT_A });
    await expectForbidden({ sub: "old", roles: ["trader"], organization: { [TENANT_A]: { id: "1" } } });
    await expectForbidden({ sub: "old", roles: ["trader"] });
  });

  it("takes the role from the group alone, whatever realm roles come with it", async () => {
    const order = (user: TokenOptions) => call(h, "POST", "/v1/trading/orders", { user, headers: withKey(newKey(h.core)), body: ORDER });

    const trader = await order({ sub: "mix-1", roles: ["tenant-admin"], memberships: { [TENANT_A]: [TRADER_GROUP] } });
    expect(trader.status).not.toBe(403);
    const admin = await order({ sub: "mix-2", roles: ["trader"], memberships: { [TENANT_A]: [TENANT_ADMIN_GROUP] } });
    expect(admin.status).toBe(403);
    expect(admin.body).toMatchObject({ detail: "Only traders buy and sell shares" });
    const others = await call(h, "GET", PORTFOLIO, { user: { sub: "mix-3", roles: ["offline_access", "uma_authorization"], memberships: { [TENANT_A]: [TRADER_GROUP] } } });
    expect(others.status).toBe(200);
  });

  it("takes the tenant from the token, and refuses one in the request", async () => {
    const header = await call(h, "GET", PORTFOLIO, { user: asTrader("owner-1"), headers: { "x-tenant-id": TENANT_B } });
    expect(header.status).toBe(200);
    expect((await call(h, "GET", `${PORTFOLIO}?tenantId=${TENANT_B}`, { user: asTrader() })).status).toBe(400);

    const order = await call(h, "POST", "/v1/trading/orders", { user: asTrader(), headers: withKey(newKey(h.core)), body: { ...ORDER, tenantId: TENANT_B } });
    expect(order.status).toBe(400);
    expect(order.body?.["errors"]).toEqual([expect.objectContaining({ field: "tenantId" })]);
  });
});
