import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { asTrader, call, callInternal, createHarness, sign } from "../support/harness.js";
import type { Harness } from "../support/harness.js";
import { samplesOf } from "../support/metrics.js";

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterEach(() => h.close());

describe("an answer given before any route matches", () => {
  // Only the internal port has routes with a path parameter.
  it.each([
    [400, "a broken percent-encoding", () => call(h, "GET", "/v1/trading/%zz", { user: asTrader() })],
    [414, "a path parameter that is too long", async () => callInternal(h, "GET", `/v1/internal/markets/${"a".repeat(513)}/bot-book`, { token: await sign(asTrader()) })],
  ])("is counted and timed as unmatched and of no tenant: %i for %s", async (status, _what, send) => {
    // The token names a tenant, but nothing has checked it when the answer is given.
    expect((await send()).status).toBe(status);

    const labels = { method: "GET", route: "unmatched", status_code: String(status) };
    expect(await samplesOf(h.registry, "http_requests_total")).toEqual([{ labels: { ...labels, tenant: "none" }, value: 1 }]);
    const series = await samplesOf(h.registry, "http_request_duration_seconds");
    expect(series).toContainEqual(expect.objectContaining({ labels: { ...labels, le: "+Inf" }, value: 1 }));
  });
});
