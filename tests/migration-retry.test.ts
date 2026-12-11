import { afterEach, describe, expect, it, vi } from "vitest";
import { MIGRATION_ATTEMPTS, MIGRATION_PAUSE_MS, migrateWhenReachable } from "../src/migration-retry.js";

function setup(failures: number) {
  const warnings: object[] = [];
  const pauses: number[] = [];
  let calls = 0;
  return {
    warnings,
    pauses,
    calls: () => calls,
    options: {
      migrate: () => {
        calls += 1;
        return calls <= failures ? Promise.reject(new Error(`down ${calls}`)) : Promise.resolve();
      },
      logger: { info: () => undefined, warn: (fields: object) => void warnings.push(fields), error: () => undefined },
      sleep: (ms: number) => {
        pauses.push(ms);
        return Promise.resolve();
      },
    },
  };
}

describe("migrating while the database comes up", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs once and does not wait when the database is there", async () => {
    const run = setup(0);
    await migrateWhenReachable(run.options);
    expect(run.calls()).toBe(1);
    expect(run.pauses).toEqual([]);
  });

  it("tries again after each failure, with a pause, and returns on the first success", async () => {
    const run = setup(3);
    await migrateWhenReachable(run.options);
    expect(run.calls()).toBe(4);
    expect(run.pauses).toEqual([MIGRATION_PAUSE_MS, MIGRATION_PAUSE_MS, MIGRATION_PAUSE_MS]);
    expect(run.warnings).toHaveLength(3);
    expect(run.warnings[0]).toMatchObject({ attempt: 1 });
  });

  it("gives up with the error of the last attempt, without a pause after it", async () => {
    const run = setup(Number.POSITIVE_INFINITY);
    await expect(migrateWhenReachable({ ...run.options, attempts: 4, pauseMs: 10 })).rejects.toThrow("down 4");
    expect(run.calls()).toBe(4);
    expect(run.pauses).toEqual([10, 10, 10]);
  });

  it("waits for a database that needs the whole of its attempts, which the startup probe has to outlast", async () => {
    const run = setup(MIGRATION_ATTEMPTS - 1);
    await migrateWhenReachable(run.options);
    expect(run.calls()).toBe(MIGRATION_ATTEMPTS);
  });

  it("really waits between the attempts when no pause function is given", async () => {
    vi.useFakeTimers();
    const run = setup(1);
    const done = migrateWhenReachable({ migrate: run.options.migrate, logger: run.options.logger });
    await vi.advanceTimersByTimeAsync(MIGRATION_PAUSE_MS - 1);
    expect(run.calls()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(run.calls()).toBe(2);
  });
});
