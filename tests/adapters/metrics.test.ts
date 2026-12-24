import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import type { Registry } from "prom-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMetrics, startMetricsServer } from "../../src/adapters/metrics/metrics.js";
import type { MetricsOptions } from "../../src/adapters/metrics/metrics.js";
import { samplesOf } from "../support/metrics.js";

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function listening(registry: Registry): Promise<string> {
  const server = await startMetricsServer(registry, { port: 0, host: "127.0.0.1" });
  closers.push(() => server.close());
  return `http://127.0.0.1:${server.port}`;
}

/** The counted requests of an application that answers one GET, with `tenantOf` naming the tenant. */
async function countedWith(tenantOf: MetricsOptions["tenantOf"]) {
  const metrics = createMetrics({ tenantOf });
  const app = Fastify({ logger: false });
  closers.push(() => app.close());
  metrics.attach(app);
  app.get("/v1/things/:id", () => ({ ok: true }));
  await app.inject("/v1/things/41");
  return samplesOf(metrics.registry, "http_requests_total");
}

describe("the request metrics", () => {
  it("count a request as of no tenant when the tenant cannot be told", async () => {
    const thrown = () => {
      throw new Error("no token was read");
    };
    for (const tenantOf of [thrown, () => "", () => null, () => undefined]) {
      expect(await countedWith(tenantOf)).toEqual([{ labels: { method: "GET", route: "/v1/things/:id", status_code: "200", tenant: "none" }, value: 1 }]);
    }
  });
});

describe("the database pool gauges", () => {
  it("show the pool as it is at the moment of the scrape", async () => {
    const pool = { totalCount: 3, idleCount: 2, waitingCount: 0 };
    const { registry } = createMetrics({ tenantOf: () => null, pool });
    Object.assign(pool, { totalCount: 5, idleCount: 0, waitingCount: 4 });

    expect(await samplesOf(registry, "db_pool_connections")).toEqual([
      { labels: { state: "total" }, value: 5 },
      { labels: { state: "idle" }, value: 0 },
    ]);
    expect(await samplesOf(registry, "db_pool_waiting_clients")).toEqual([{ labels: {}, value: 4 }]);
  });

  it("are left out without a database", () => {
    const { registry } = createMetrics({ tenantOf: () => null });

    expect(registry.getSingleMetric("db_pool_connections")).toBeUndefined();
    expect(registry.getSingleMetric("db_pool_waiting_clients")).toBeUndefined();
  });
});

describe("the metrics listener", () => {
  it("serves the registry at GET /metrics, with a query string and the process metrics", async () => {
    const { registry } = createMetrics({ tenantOf: () => null });
    const base = await listening(registry);

    const response = await fetch(`${base}/metrics?format=text`);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(registry.contentType);
    expect(await response.text()).toContain("# TYPE process_cpu_seconds_total counter");
  });

  it("answers nothing but GET on that path", async () => {
    const base = await listening(createMetrics({ tenantOf: () => null }).registry);

    expect((await fetch(`${base}/v1/trading/portfolio`)).status).toBe(404);
    const posted = await fetch(`${base}/metrics`, { method: "POST" });
    expect([posted.status, posted.headers.get("allow")]).toEqual([405, "GET"]);
  });

  it("answers 500 without the reason when the metrics cannot be collected", async () => {
    const { registry } = createMetrics({ tenantOf: () => null });
    vi.spyOn(registry, "metrics").mockRejectedValue(new Error("secret reason"));

    const response = await fetch(`${await listening(registry)}/metrics`);

    expect(response.status).toBe(500);
    expect(await response.text()).toBe("The metrics could not be collected\n");
  });

  it("fails to start on a port that is taken", async () => {
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise((resolve) => taken.close(resolve)));
    const { port } = taken.address() as AddressInfo;

    await expect(startMetricsServer(createMetrics({ tenantOf: () => null }).registry, { port, host: "127.0.0.1" })).rejects.toThrow("EADDRINUSE");
  });
});
