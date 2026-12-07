import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call, createHarness, expectPublicContract } from "../support/harness.js";
import type { Harness } from "../support/harness.js";

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.close();
});

describe("Cache-Control (INF-02)", () => {
  it("is left off the health probes, which carry no tenant data", async () => {
    for (const probe of ["startup", "ready", "live"]) {
      const answer = await call(h, "GET", `/health/${probe}`);
      expect(answer.headers["cache-control"], probe).toBeUndefined();
    }
  });

  it("is private, no-store on an unknown /v1/ path, and on the answer Fastify gives to a malformed URL", async () => {
    const unknown = await call(h, "GET", "/v1/unknown");
    expect(unknown.headers["cache-control"]).toBe("private, no-store");
    const malformed = await call(h, "GET", "/v1/%");
    expect(malformed.status).toBe(400);
    expect(malformed.headers["cache-control"]).toBe("private, no-store");
  });
});

describe("problem details (RFC 9457)", () => {
  it("answers an unknown path with a 404 problem, whatever the method", async () => {
    const unknown = await call(h, "GET", "/v1/unknown?x=1");
    expect(unknown.status).toBe(404);
    expect(unknown.headers["content-type"]).toContain("application/problem+json");
    expect(unknown.body).toMatchObject({
      type: "urn:chance:problem:not-found",
      title: "Not Found",
      status: 404,
      code: "not_found",
      instance: "/v1/unknown",
    });
    expect((await call(h, "PUT", "/health/live")).status).toBe(404);
  });

  it("answers a malformed URL with a 400 problem and a fixed detail", async () => {
    const answer = await call(h, "GET", "/v1/%");
    expect(answer.headers["content-type"]).toContain("application/problem+json");
    expect(answer.body).toMatchObject({ status: 400, code: "bad_request", detail: "The request URL is invalid" });
  });
});

describe("health", () => {
  it("answers the three probes without a token", async () => {
    for (const probe of ["startup", "ready", "live"]) {
      const answer = await call(h, "GET", `/health/${probe}`);
      expect(answer.status, probe).toBe(200);
      expect(answer.body).toEqual({ status: "up" });
      expectPublicContract(`/health/${probe}`, "GET", answer);
    }
  });

  it("is not ready when the storage does not answer, and still alive", async () => {
    const own = await createHarness();
    own.core.store.ping = () => Promise.reject(new Error("the storage is down"));
    const ready = await call(own, "GET", "/health/ready");
    expect(ready.status).toBe(503);
    expect(ready.body).toMatchObject({ code: "not_ready" });
    expectPublicContract("/health/ready", "GET", ready);
    expect(own.logLines.join("")).toContain("the storage is down");
    expect((await call(own, "GET", "/health/live")).status).toBe(200);
    await own.close();
  });

  it("is not ready, not a 500, when the storage check throws before it returns a promise", async () => {
    const own = await createHarness();
    own.core.store.ping = () => {
      throw new Error("the storage client is closed");
    };
    const ready = await call(own, "GET", "/health/ready");
    expect(ready.status).toBe(503);
    expect(ready.body).toMatchObject({ status: 503, code: "not_ready", detail: "The storage does not answer" });
    expectPublicContract("/health/ready", "GET", ready);
    await own.close();
  });

  it("turns not ready as soon as the process drains, while the other probes keep answering", async () => {
    const own = await createHarness();
    own.setDraining(true);
    const ready = await call(own, "GET", "/health/ready");
    expect(ready.status).toBe(503);
    expect(ready.body).toMatchObject({ code: "shutting_down" });
    expectPublicContract("/health/ready", "GET", ready);
    expect((await call(own, "GET", "/health/live")).status).toBe(200);
    expect((await call(own, "GET", "/health/startup")).status).toBe(200);
    await own.close();
  });

  it("does not ask the storage while draining", async () => {
    let asked = 0;
    const own = await createHarness();
    own.core.store.ping = () => {
      asked += 1;
      return Promise.resolve();
    };
    own.setDraining(true);
    await call(own, "GET", "/health/ready");
    expect(asked).toBe(0);
    await own.close();
  });
});
