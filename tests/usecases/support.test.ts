import { describe, expect, it } from "vitest";
import { ConcurrentUpdate, LedgerConflict } from "../../src/usecases/errors.js";
import { CONFLICT_ATTEMPTS, withConflictRetry } from "../../src/usecases/support.js";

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
