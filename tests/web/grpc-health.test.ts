import { status } from "@grpc/grpc-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DebitsGrpcServer } from "../../src/web/grpc/debits-server.js";
import { healthClient } from "../support/grpc-client.js";
import { createHarness } from "../support/harness.js";
import type { Harness } from "../support/harness.js";

let h: Harness;
let server: DebitsGrpcServer;
let client: ReturnType<typeof healthClient>;
let draining = false;

beforeAll(async () => {
  h = await createHarness();
  server = new DebitsGrpcServer({ logger: h.logger, debitWithdrawal: h.core.useCases.debitWithdrawal, auth: h.serviceAuth, isUnavailable: () => false, isDraining: () => draining });
  client = healthClient(await server.start("127.0.0.1", 0));
});
afterAll(async () => {
  client.close();
  await server.close();
  await h.close();
});

describe("grpc.health.v1.Health", () => {
  it.each(["", "chance.trading.v1.Debits"])("answers SERVING after the start and NOT_SERVING once the drain begins (%j), without a token", async (service) => {
    draining = false;
    expect(await client.check(service)).toEqual({ code: status.OK, status: "SERVING" });
    draining = true;
    expect(await client.check(service)).toEqual({ code: status.OK, status: "NOT_SERVING" });
  });

  it("answers NOT_FOUND for a service it does not have", async () => {
    expect((await client.check("chance.trading.v1.Orders")).code).toBe(status.NOT_FOUND);
  });

  it("answers UNIMPLEMENTED to Watch", async () => {
    expect(await client.watch()).toBe(status.UNIMPLEMENTED);
  });
});
