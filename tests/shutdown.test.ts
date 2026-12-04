import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SHUTDOWN_TIMEOUT_MS, createShutdown, registerShutdownSignals } from "../src/shutdown.js";
import type { ShutdownSteps } from "../src/shutdown.js";
import type { Logger } from "../src/usecases/ports.js";

const silent: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

function recordingSteps(overrides: Partial<ShutdownSteps> = {}) {
  const calls: string[] = [];
  const steps: ShutdownSteps = {
    drain: () => {
      calls.push("drain");
    },
    closeServer: () => {
      calls.push("closeServer");
      return Promise.resolve();
    },
    ...overrides,
  };
  return { calls, steps };
}

describe("createShutdown", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("drains first, waits the delay, then closes the server and exits with 0", async () => {
    const { calls, steps } = recordingSteps();
    const exit = vi.fn();
    const done = createShutdown(steps, { logger: silent, delayMs: 5000, exit })("SIGTERM");
    expect(calls).toEqual(["drain"]);
    await vi.advanceTimersByTimeAsync(4999);
    expect(calls).toEqual(["drain"]);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(calls).toEqual(["drain", "closeServer"]);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("closes at once when there is no delay", async () => {
    const { calls, steps } = recordingSteps();
    const exit = vi.fn();
    await createShutdown(steps, { logger: silent, delayMs: 0, exit })("SIGINT");
    expect(calls).toEqual(["drain", "closeServer"]);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("ignores a second signal", async () => {
    const { calls, steps } = recordingSteps();
    const exit = vi.fn();
    const shutdown = createShutdown(steps, { logger: silent, delayMs: 0, exit });
    await Promise.all([shutdown("SIGTERM"), shutdown("SIGINT")]);
    expect(calls.filter((call) => call === "drain")).toHaveLength(1);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it("exits with 1 when closing the server fails", async () => {
    const { steps } = recordingSteps({ closeServer: () => Promise.reject(new Error("stuck")) });
    const exit = vi.fn();
    await createShutdown(steps, { logger: silent, delayMs: 0, exit })("SIGTERM");
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("exits with 1 when closing takes longer than the delay plus the timeout", async () => {
    const { steps } = recordingSteps({ closeServer: () => new Promise<void>(() => undefined) });
    const exit = vi.fn();
    void createShutdown(steps, { logger: silent, delayMs: 1000, exit })("SIGTERM");
    await vi.advanceTimersByTimeAsync(1000 + SHUTDOWN_TIMEOUT_MS - 1);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("takes the timeout from its options", async () => {
    const { steps } = recordingSteps({ closeServer: () => new Promise<void>(() => undefined) });
    const exit = vi.fn();
    void createShutdown(steps, { logger: silent, delayMs: 0, timeoutMs: 50, exit })("SIGTERM");
    await vi.advanceTimersByTimeAsync(50);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });
});

describe("registerShutdownSignals", () => {
  it("keeps its listeners after the first signal, so a second one never reaches Node's default action, which ends the process", () => {
    const target = new EventEmitter();
    const shutdown = vi.fn(() => Promise.resolve());
    registerShutdownSignals(shutdown, target);

    target.emit("SIGTERM");
    expect(target.listenerCount("SIGTERM")).toBe(1);
    expect(target.listenerCount("SIGINT")).toBe(1);
    target.emit("SIGTERM");
    target.emit("SIGINT");

    expect(shutdown.mock.calls).toEqual([["SIGTERM"], ["SIGTERM"], ["SIGINT"]]);
  });
});
