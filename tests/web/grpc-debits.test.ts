import { status } from "@grpc/grpc-js";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { MigrationLockTimeout } from "../../src/adapters/postgres/migrate.js";
import { databaseUnavailable } from "../../src/adapters/postgres/unavailable.js";
import { ConcurrentUpdate } from "../../src/usecases/errors.js";
import type { DebitInput, DebitWithdrawalUseCase } from "../../src/usecases/use-cases.js";
import { DebitsGrpcServer } from "../../src/web/grpc/debits-server.js";
import type { CallTracing } from "../../src/web/grpc/debits-server.js";
import type { ServiceAuthOptions } from "../../src/web/service-auth.js";
import { TENANT_A, TENANT_B, TRADER } from "../support/fakes.js";
import { debitClient } from "../support/grpc-client.js";
import type { DebitFields, DebitOptions } from "../support/grpc-client.js";
import { asTrader, call, callInternal, createHarness, loseNextCommit, sign, signService, signStranger } from "../support/harness.js";
import type { Harness } from "../support/harness.js";
import { CREDIT, grant } from "../usecases/core.js";

let h: Harness;
let server: DebitsGrpcServer;
let client: ReturnType<typeof debitClient>;
let port: number;
/** What a single test started besides the shared server. */
const cleanups: Array<() => unknown> = [];

beforeAll(async () => {
  h = await createHarness();
  server = new DebitsGrpcServer({ logger: h.logger, debitWithdrawal: h.core.useCases.debitWithdrawal, auth: h.serviceAuth, isUnavailable: databaseUnavailable, isDraining });
  port = await server.start("127.0.0.1", 0);
  client = debitClient(port);
  await grant(h.core, TRADER, 100);
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
afterAll(async () => {
  client.close();
  await server.close();
  await h.close();
});

const isDraining = (): boolean => false;
const withdrawal = (n: number): string => `018f3c1e-7a00-7000-8000-${String(n).padStart(12, "0")}`;
const request = (n: number, amount = 10, overrides: DebitFields = {}): DebitFields => ({
  withdrawal_id: withdrawal(n),
  tenant_id: TENANT_A,
  user_id: TRADER,
  amount,
  ...overrides,
});

/** A call with the token of payments, unless the options name another one or none. */
const debit = async (fields: DebitFields, options: DebitOptions = {}) =>
  client.debit(fields, { token: await signService("payments"), ...options });

const balance = async (): Promise<number> => (await call(h, "GET", "/v1/trading/portfolio", { user: asTrader() })).body?.["balanceMicro"] as number;

/** A server of its own over another use case or other token settings. */
async function serve(debitWithdrawal: DebitWithdrawalUseCase, auth: ServiceAuthOptions = h.serviceAuth, tracing?: CallTracing) {
  const own = new DebitsGrpcServer({ logger: h.logger, debitWithdrawal, auth, isUnavailable: databaseUnavailable, isDraining, ...(tracing && { tracing }) });
  const ownPort = await own.start("127.0.0.1", 0);
  const ownClient = debitClient(ownPort);
  cleanups.push(
    () => own.close(100),
    () => ownClient.close(),
  );
  return { server: own, client: ownClient };
}

/** A promise the test settles itself, to hold a call where it is. */
function gate() {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => (open = resolve));
  cleanups.push(() => open());
  return { opened, open: () => open() };
}

const debited = (seen: DebitInput[] = [], wait?: Promise<void>): DebitWithdrawalUseCase => ({
  execute: async (input) => {
    seen.push(input);
    await wait;
    return { kind: "debited", withdrawalId: input.withdrawalId };
  },
});

describe("Debits.DebitCredits", () => {
  it("debits once and answers the repeat, in any letter case, with the same reply", async () => {
    const before = await balance();
    const first = await debit(request(1, 40));
    expect(first.code).toBe(status.OK);
    expect(first.reply).toEqual({ withdrawal_id: withdrawal(1), status: "DEBIT_STATUS_DEBITED", amount: 40 });
    expect(await balance()).toBe(before - 40 * CREDIT);

    const again = await debit(request(1, 40, { withdrawal_id: withdrawal(1).toUpperCase() }));
    expect(again.code).toBe(status.OK);
    expect(again.reply).toEqual(first.reply);
    expect(await balance()).toBe(before - 40 * CREDIT);
  });

  it("keeps a refusal for too few credits, also after the user has been topped up", async () => {
    const before = await balance();
    const refused = await debit(request(2, 1000));
    expect(refused.code).toBe(status.FAILED_PRECONDITION);
    expect(refused.trailer("chance-problem-code")).toBe("insufficient_credits");
    expect(refused.trailer("x-correlation-id")).toBeDefined();
    expect(refused.reply).toBeUndefined();

    await grant(h.core, TRADER, 2000);
    const again = await debit(request(2, 1000));
    expect(again.code).toBe(status.FAILED_PRECONDITION);
    expect(await balance()).toBe(before + 2000 * CREDIT);
  });

  it.each([
    ["amount", { amount: 11 }],
    ["user", { user_id: "someone-else" }],
    ["tenant", { tenant_id: TENANT_B }],
  ])("answers ALREADY_EXISTS for a withdrawal id that comes back with another %s", async (_name, change) => {
    expect((await debit(request(3))).code).toBe(status.OK);
    const before = await balance();

    const answer = await debit(request(3, 10, change));
    expect(answer.code).toBe(status.ALREADY_EXISTS);
    expect(answer.trailer("chance-problem-code")).toBe("idempotency_key_reused");
    expect(await balance()).toBe(before);
  });

  it.each([
    ["withdrawal_id", { withdrawal_id: "w-1" }],
    ["tenant_id", { tenant_id: "" }],
    ["user_id", { user_id: " padded " }],
    ["user_id", { user_id: "x".repeat(256) }],
    ["amount", { amount: undefined }],
    ["amount", { amount: -5 }],
    ["amount", { amount: 1_000_001 }],
  ])("answers INVALID_ARGUMENT and names %s as the proto does (%j)", async (field, change) => {
    const answer = await debit(request(4, 10, change));
    expect(answer.code).toBe(status.INVALID_ARGUMENT);
    expect(answer.trailer("chance-problem-code")).toBe("validation_failed");
    expect(answer.details).toMatch(new RegExp(`^${field} must be`));
  });

  it("refuses a message above 16 KiB before it reaches the service", async () => {
    const seen: DebitInput[] = [];
    const own = await serve(debited(seen));
    const answer = await own.client.debit(request(5, 10, { user_id: "x".repeat(17 * 1024) }), { token: await signService("payments") });
    expect(answer.code).toBe(status.RESOURCE_EXHAUSTED);
    expect(seen).toEqual([]);
  });
});

describe("who may call", () => {
  it.each([
    ["no token", () => Promise.resolve(undefined)],
    ["something that is no token", () => Promise.resolve("nonsense")],
    ["an expired token", () => signService("payments", { expiresIn: -60 })],
    ["a token for another audience", () => signService("payments", { audience: "another" })],
    ["a key that is not the issuer's", () => signStranger({ azp: "payments" })],
  ])("answers UNAUTHENTICATED for %s", async (_name, token) => {
    const before = await balance();
    const answer = await client.debit(request(6), { token: await token() });
    expect(answer.code).toBe(status.UNAUTHENTICATED);
    expect(answer.trailer("chance-problem-code")).toBe("unauthorized");
    expect(await balance()).toBe(before);
  });

  it.each([
    ["markets", () => signService("markets")],
    ["the market maker", () => signService("market-maker")],
    ["a user", () => sign(asTrader())],
  ])("answers PERMISSION_DENIED to %s, before it looks at the fields", async (_name, token) => {
    const answer = await client.debit(request(7, 0, { withdrawal_id: "w-1" }), { token: await token() });
    expect(answer.code).toBe(status.PERMISSION_DENIED);
    expect(answer.trailer("chance-problem-code")).toBe("forbidden");
  });

  it("answers UNAVAILABLE with retry-after while the signing keys cannot be fetched", async () => {
    const token = await signService("payments");
    h.failKeys(true);
    cleanups.push(() => h.failKeys(false));

    const answer = await client.debit(request(8), { token });
    expect(answer.code).toBe(status.UNAVAILABLE);
    expect(answer.trailer("chance-problem-code")).toBe("identity_provider_unavailable");
    expect(answer.trailer("retry-after")).toBe("5");
  });
});

describe("what the use case gets and gives", () => {
  it("passes on the caller and the fields, with x-correlation-id as REST reads it", async () => {
    const seen: DebitInput[] = [];
    const own = await serve(debited(seen));
    const token = await signService("payments");

    const kept = await own.client.debit(request(9, 7), { token, metadata: { "x-correlation-id": "corr-42" } });
    expect(kept.trailer("x-correlation-id")).toBe("corr-42");
    const replaced = await own.client.debit(request(9, 7), { token, metadata: { "x-correlation-id": "not an id !" } });
    expect(replaced.trailer("x-correlation-id")).toMatch(/^[0-9a-f-]{36}$/);

    expect(seen[0]).toEqual({
      caller: { client: "payments", correlationId: "corr-42", causationId: expect.stringMatching(/^[0-9a-f-]{36}$/) },
      idempotencyKey: undefined,
      withdrawalId: withdrawal(9),
      tenantId: TENANT_A,
      userId: TRADER,
      amount: 7,
    });
    expect(seen[1]?.caller.correlationId).toBe(replaced.trailer("x-correlation-id"));
  });

  it("says when to retry after a transient failure, and nothing about the cause of any other", async () => {
    const own = await serve({
      execute: (input) => Promise.reject(input.amount === 1 ? new ConcurrentUpdate() : new Error("relation ledger_events is gone")),
    });
    const token = await signService("payments");

    const transient = await own.client.debit(request(10, 1), { token });
    expect([transient.code, transient.trailer("chance-problem-code"), transient.trailer("retry-after")]).toEqual([status.UNAVAILABLE, "concurrent_update", "1"]);

    const broken = await own.client.debit(request(10, 2), { token });
    expect([broken.code, broken.trailer("chance-problem-code"), broken.trailer("retry-after")]).toEqual([status.INTERNAL, "internal_error", undefined]);
    expect(broken.details).not.toContain("ledger_events");
    expect(h.logLines.join("")).toContain("relation ledger_events is gone");
  });
});

describe("a debit whose commit got no answer", () => {
  it("is UNAVAILABLE and never a refusal; the repeat tells what happened and debits nothing twice", async () => {
    const before = await balance();
    loseNextCommit(h.core);

    const lost = await debit(request(30, 5));
    expect([lost.code, lost.trailer("chance-problem-code"), lost.trailer("retry-after")]).toEqual([status.UNAVAILABLE, "database_unavailable", "5"]);
    expect(lost.details).toBe("The service's database is out of reach or too busy; try again shortly");
    expect(h.logLines.at(-1)).toContain("Connection terminated unexpectedly");

    const repeated = await debit(request(30, 5));
    expect(repeated.code).toBe(status.OK);
    expect(await balance()).toBe(before - 5 * CREDIT);
  });

  it.each([
    ["a schema that did not get a lock in time", new MigrationLockTimeout("nothing of it was kept")],
    ["a deadlock", Object.assign(new Error("deadlock detected"), { code: "40P01" })],
  ])("is answered the same way after %s", async (_case, failure) => {
    const ensureTenant = vi.spyOn(h.core.store, "ensureTenant").mockRejectedValueOnce(failure);
    cleanups.push(() => ensureTenant.mockRestore());

    const answer = await debit(request(32, 5));
    expect([answer.code, answer.trailer("chance-problem-code"), answer.trailer("retry-after")]).toEqual([status.UNAVAILABLE, "database_unavailable", "5"]);
  });

  it("keeps a refusal for the repeat as well", async () => {
    loseNextCommit(h.core);

    expect((await debit(request(31, 1_000_000))).trailer("chance-problem-code")).toBe("database_unavailable");
    expect((await debit(request(31, 1_000_000))).trailer("chance-problem-code")).toBe("insufficient_credits");
  });
});

describe("a call that is over", () => {
  /** A server whose token check waits, so that the call can end before the debit would start. */
  async function slowKeys(seen: DebitInput[], tracing?: CallTracing) {
    const keys = gate();
    const own = await serve(debited(seen), {
      ...h.serviceAuth,
      jwks: async (header, token) => {
        await keys.opened;
        return h.serviceAuth.jwks(header, token);
      },
    }, tracing);
    return { ...own, release: keys.open };
  }
  const notStarted = () => h.logLines.filter((line) => line.includes("The call ended before the debit started")).length;

  it.each([
    ["cancelled", status.CANCELLED],
    ["past its deadline", status.DEADLINE_EXCEEDED],
  ])("starts no debit once it is %s, and tells the trace so", async (_name, code) => {
    const seen: DebitInput[] = [];
    const traced: status[] = [];
    const own = await slowKeys(seen, (_call, run) => run((answered) => void traced.push(answered)));
    const before = notStarted();
    const running = own.client.start(request(11), { token: await signService("payments"), deadlineMs: code === status.CANCELLED ? 5000 : 300 });
    if (code === status.CANCELLED) setTimeout(running.cancel, 100);
    expect((await running.outcome).code).toBe(code);

    // The server shares this process's event loop: give it time to see the end of the call.
    await new Promise((resolve) => setTimeout(resolve, 100));
    own.release();
    await vi.waitFor(() => expect(notStarted()).toBe(before + 1));
    expect(seen).toEqual([]);
    expect(traced).toEqual([code]);
  });

  it("finishes a debit that had begun, and the repeat returns it", async () => {
    const hold = gate();
    const own = await serve({
      execute: async (input) => {
        await hold.opened;
        return h.core.useCases.debitWithdrawal.execute(input);
      },
    });
    const before = await balance();

    const late = await own.client.debit(request(12, 3), { token: await signService("payments"), deadlineMs: 300 });
    expect(late.code).toBe(status.DEADLINE_EXCEEDED);
    hold.open();
    await vi.waitFor(async () => expect(await balance()).toBe(before - 3 * CREDIT));

    expect((await debit(request(12, 3))).code).toBe(status.OK);
    expect(await balance()).toBe(before - 3 * CREDIT);
  });
});

describe("one debit over two transports", () => {
  const overRest = async (n: number, amount: number) =>
    callInternal(h, "POST", "/v1/internal/debits", {
      token: await signService("payments"),
      body: { withdrawalId: withdrawal(n), tenantId: TENANT_A, userId: TRADER, amount },
    });

  it("answers the repeat of either with the stored result and debits once", async () => {
    const before = await balance();
    expect((await overRest(20, 10)).status).toBe(200);
    expect((await debit(request(20))).code).toBe(status.OK);
    expect((await debit(request(21))).code).toBe(status.OK);
    expect((await overRest(21, 10)).body).toEqual({ withdrawalId: withdrawal(21), status: "debited" });
    expect(await balance()).toBe(before - 20 * CREDIT);
  });

  it("keeps a refusal and a taken id across them", async () => {
    expect((await overRest(22, 900_000)).status).toBe(409);
    expect((await debit(request(22, 900_000))).code).toBe(status.FAILED_PRECONDITION);
    expect((await debit(request(23, 900_000))).code).toBe(status.FAILED_PRECONDITION);
    expect((await overRest(23, 900_000)).status).toBe(409);

    expect((await debit(request(22, 10))).code).toBe(status.ALREADY_EXISTS);
    expect((await overRest(23, 10)).status).toBe(422);
  });
});

describe("start and close", () => {
  it("does not start on a taken port", async () => {
    const second = new DebitsGrpcServer({ logger: h.logger, debitWithdrawal: debited(), auth: h.serviceAuth, isUnavailable: databaseUnavailable, isDraining });
    cleanups.push(() => second.close(100));
    await expect(second.start("127.0.0.1", port)).rejects.toThrow();
  });

  it("lets a call in flight finish and takes no new one", async () => {
    const hold = gate();
    const seen: DebitInput[] = [];
    const own = await serve(debited(seen, hold.opened));
    const token = await signService("payments");
    const inFlight = own.client.debit(request(30), { token });
    await vi.waitFor(() => expect(seen).toHaveLength(1));

    let closed = false;
    const closing = own.server.close(5000).then(() => (closed = true));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(closed).toBe(false);
    // On the connection that is already open. This answer is the library's own, so it has none of trading's metadata.
    const refused = await own.client.debit(request(31), { token, deadlineMs: 1000 });
    expect([refused.code, refused.trailer("chance-problem-code"), refused.trailer("x-correlation-id")]).toEqual([status.UNAVAILABLE, undefined, undefined]);

    hold.open();
    expect((await inFlight).code).toBe(status.OK);
    await closing;
    expect(seen).toHaveLength(1);
  });

  it("cuts the connections when a call outlasts the grace period", async () => {
    const seen: DebitInput[] = [];
    const own = await serve(debited(seen, gate().opened));
    const stuck = own.client.debit(request(32), { token: await signService("payments"), deadlineMs: 10_000 });
    await vi.waitFor(() => expect(seen).toHaveLength(1));

    await own.server.close(100);
    expect((await stuck).code).not.toBe(status.OK);
  });
});
