import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { asTrader, call, callInternal, createHarness, signService } from "../support/harness.js";
import type { Harness } from "../support/harness.js";
import { TENANT_A } from "../support/fakes.js";
import { samplesOf } from "../support/metrics.js";

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterEach(() => h.close());

const counted = async () => (await samplesOf(h.registry, "http_requests_total")).map(({ labels, value }) => ({ ...labels, value }));

describe("the metrics of the two APIs", () => {
  it("count a request under the template of its route and the tenant of its verified token", async () => {
    await call(h, "GET", "/v1/trading/portfolio?limit=1", { user: asTrader() });

    expect(await counted()).toEqual([{ method: "GET", route: "/v1/trading/portfolio", status_code: "200", tenant: TENANT_A, value: 1 }]);
  });

  it("take no tenant from a request without a verified user token, a service's included", async () => {
    await call(h, "GET", "/v1/trading/portfolio", { headers: { "x-tenant-id": TENANT_A } });
    await call(h, "GET", "/v1/trading/portfolio", { headers: { authorization: "Bearer not-a-token" } });
    await callInternal(h, "GET", "/v1/internal/markets?status=open", { token: await signService("market-maker") });

    expect(await counted()).toEqual([
      { method: "GET", route: "/v1/trading/portfolio", status_code: "401", tenant: "none", value: 2 },
      { method: "GET", route: "/v1/internal/markets", status_code: "200", tenant: "none", value: 1 },
    ]);
  });

  it("count every path that no route matches as one, and no API serves the metrics", async () => {
    expect((await call(h, "GET", "/metrics")).status).toBe(404);
    expect((await callInternal(h, "GET", "/metrics")).status).toBe(404);

    expect(await counted()).toEqual([{ method: "GET", route: "unmatched", status_code: "404", tenant: "none", value: 2 }]);
  });

  it("time a request by route and status only, with no series for each tenant", async () => {
    await call(h, "GET", "/v1/trading/portfolio", { user: asTrader() });

    const series = await samplesOf(h.registry, "http_request_duration_seconds");

    expect(series).toHaveLength(14);
    for (const { labels } of series) {
      expect(Object.keys(labels).filter((name) => name !== "le").sort()).toEqual(["method", "route", "status_code"]);
    }
  });
});
