import { describe, expect, it } from "vitest";
import { ConcurrentUpdate, LedgerConflict, ValidationFailed } from "../../src/usecases/errors.js";
import { CONFLICT_ATTEMPTS, handledOnce, pageSize, requestHash, stableStringify, withConflictRetry } from "../../src/usecases/support.js";
import { RecordingLogger } from "../support/fakes.js";

describe("withConflictRetry", () => {
  const lost = () => new LedgerConflict("version", "account:a");

  it("returns the result of the first attempt that does not lose its append", async () => {
    let calls = 0;
    const result = await withConflictRetry(() => {
      calls += 1;
      return calls < 3 ? Promise.reject(lost()) : Promise.resolve("done");
    });
    expect([result, calls]).toEqual(["done", 3]);
  });

  it("answers ConcurrentUpdate once the attempts are used up", async () => {
    let calls = 0;
    const run = withConflictRetry(() => {
      calls += 1;
      return Promise.reject(lost());
    });
    await expect(run).rejects.toBeInstanceOf(ConcurrentUpdate);
    expect(calls).toBe(CONFLICT_ATTEMPTS);
    await expect(withConflictRetry(() => Promise.reject(lost()), 1)).rejects.toBeInstanceOf(ConcurrentUpdate);
  });

  it("does not retry any other error", async () => {
    let calls = 0;
    const run = withConflictRetry(() => {
      calls += 1;
      return Promise.reject(new Error("disk full"));
    });
    await expect(run).rejects.toThrow("disk full");
    expect(calls).toBe(1);
  });
});

describe("request fingerprints", () => {
  it("writes objects with sorted keys and without undefined members, at every depth", () => {
    expect(stableStringify({ b: 1, a: [1, { d: 2, c: undefined, a: null }] })).toBe('{"a":[1,{"a":null,"d":2}],"b":1}');
    expect(stableStringify("x")).toBe('"x"');
    expect(stableStringify(undefined)).toBe("null");
  });

  it("is the same for requests that differ only in key order, and different for any other change", () => {
    expect(requestHash({ marketId: "m", amount: 5 })).toBe(requestHash({ amount: 5, marketId: "m" }));
    expect(requestHash({ amount: 5 })).not.toBe(requestHash({ amount: 6 }));
    expect(requestHash({ amount: 5 })).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("pageSize", () => {
  it("takes the size asked for, or the fallback when none was", () => {
    expect(pageSize(25, 100, 500)).toBe(25);
    expect(pageSize(undefined, 100, 500)).toBe(100);
    expect([pageSize(1, 100, 500), pageSize(500, 100, 500)]).toEqual([1, 500]);
  });

  it.each([0, -1, 501, 2.5, Number.NaN])("refuses %s and names the limit", (limit) => {
    const refuse = () => pageSize(limit, 100, 500);
    expect(refuse).toThrow(ValidationFailed);
    expect(refuse).toThrow(expect.objectContaining({ fields: [{ field: "limit", message: "limit must be an integer from 1 to 500" }] }));
  });
});

describe("handledOnce", () => {
  const forPerson = { fields: { withdrawalId: "w-1" }, message: "Somebody has to look" };

  it("writes the line for a person once, however often the transaction is decided again", async () => {
    const logger = new RecordingLogger();
    let tries = 0;
    const result = await handledOnce(logger, () => {
      tries += 1;
      return tries < 3 ? Promise.reject(new LedgerConflict("version", "stream")) : Promise.resolve({ result: "done", forPerson });
    });

    expect([result, tries]).toEqual(["done", 3]);
    expect(logger.lines).toEqual([{ level: "error", fields: { withdrawalId: "w-1", needsPerson: true }, message: "Somebody has to look" }]);
  });

  it("writes none when the transaction is rolled back or nothing needs a person", async () => {
    const logger = new RecordingLogger();
    await expect(handledOnce(logger, () => Promise.reject(new Error("rolled back")))).rejects.toThrow("rolled back");
    expect(await handledOnce(logger, () => Promise.resolve({ result: "done" }))).toBe("done");
    expect(logger.lines).toEqual([]);
  });
});
