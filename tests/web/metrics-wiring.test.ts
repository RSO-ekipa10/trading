import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// No test starts src/main.ts, which listens on ports and ends the process, so what only it decides about the metrics
// is read from its text.

const main = readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8").replace(/\s+/g, " ");

describe("the metrics in src/main.ts", () => {
  it("name the tenant of the verified token and the running version, report the store's pool and reach both applications", () => {
    expect(main).toContain("createMetrics({ tenantOf: tenantOfRequest, version: config.version, pool: pool ?? undefined });");
    expect(main).toContain("buildPublicApp({ logger, metrics, ");
    expect(main).toContain("buildInternalApp({ logger, metrics, ");
  });

  it("count the orders and sales of the public API on the same registry", () => {
    expect(main).toMatch(/useCases: countTrades\( \{ [^}]*placeOrder: new PlaceOrder\(.*?sellShares: new SellShares\(.*?\}, metrics\.registry, \),/);
  });

  it("tell the age of the oldest event that waits in the store's outbox", () => {
    expect(main).toContain("registerOutboxAge(metrics.registry, { outbox: store.repositories.outbox, clock: systemClock });");
  });

  it("are served on METRICS_PORT before the public port listens, and closed after the APIs", () => {
    const listener = main.indexOf("startMetricsServer(metrics.registry, { port: config.metricsPort })");
    expect(listener).toBeGreaterThan(-1);
    expect(listener).toBeLessThan(main.indexOf("publicApp.listen("));
    expect(main.indexOf("await metricsServer.close();")).toBeGreaterThan(main.indexOf("internalApp.close()"));
  });
});
