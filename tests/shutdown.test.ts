import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SHUTDOWN_TIMEOUT_MS, createShutdown, exitWhileStarting, registerShutdownSignals } from "../src/shutdown.js";
import type { ShutdownSteps } from "../src/shutdown.js";
import type { Logger } from "../src/usecases/ports.js";

const quietLogger: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const never = (): Promise<void> => new Promise<void>(() => undefined);

/** Steps that note their name in `order`; `closeServer` and `closeDatabase` can be replaced to make a close fail or hang. */
function stepsWithLog(closeServer?: () => Promise<void>, closeDatabase?: () => Promise<void>, stopRelay?: () => Promise<void>) {
  const order: string[] = [];
  const noting = (name: string) => (): Promise<void> => {
    order.push(name);
    return Promise.resolve();
  };
  const steps: ShutdownSteps = {
    stopConsumer: noting("stopConsumer"),
    stopRelay: stopRelay ?? noting("stopRelay"),
    closeEvents: noting("closeEvents"),
    sendTraces: noting("sendTraces"),
    drain: () => {
      order.push("drain");
    },
    closeServer:
      closeServer ??
      (() => {
        order.push("closeServer");
        return Promise.resolve();
      }),
    closeDatabase:
      closeDatabase ??
      (() => {
        order.push("closeDatabase");
        return Promise.resolve();
      }),
  };
  return { order, steps };
}

describe("shutdown sequence", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("serves for the whole delay after draining, then closes and exits cleanly", async () => {
    const { order, steps } = stepsWithLog();
    const exit = vi.fn();
    const running = createShutdown(steps, { logger: quietLogger, delayMs: 5000, exit })("SIGTERM");

    expect(order).toEqual(["drain"]);
    await vi.advanceTimersByTimeAsync(4999);
    expect(order).toEqual(["drain"]);
    expect(exit).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await running;
    expect(order).toEqual(["drain", "closeServer", "stopConsumer", "stopRelay", "closeEvents", "closeDatabase", "sendTraces"]);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("does not wait when the delay is 0", async () => {
    const { order, steps } = stepsWithLog();
    const exit = vi.fn();
    await createShutdown(steps, { logger: quietLogger, delayMs: 0, exit })("SIGINT");
    expect(order).toEqual(["drain", "closeServer", "stopConsumer", "stopRelay", "closeEvents", "closeDatabase", "sendTraces"]);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("acts on the first signal only", async () => {
    const { order, steps } = stepsWithLog();
    const exit = vi.fn();
    const shutdown = createShutdown(steps, { logger: quietLogger, delayMs: 0, exit });
    await Promise.all([shutdown("SIGTERM"), shutdown("SIGINT"), shutdown("SIGTERM")]);
    expect(order).toEqual(["drain", "closeServer", "stopConsumer", "stopRelay", "closeEvents", "closeDatabase", "sendTraces"]);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it("logs the failure and exits with 1 when the server does not close", async () => {
    const error = vi.fn();
    const { steps } = stepsWithLog(() => Promise.reject(new Error("stuck")));
    const exit = vi.fn();
    await createShutdown(steps, { logger: { ...quietLogger, error }, delayMs: 0, exit })("SIGTERM");
    expect(error).toHaveBeenCalledWith({ err: expect.objectContaining({ message: "stuck" }) }, "Shutdown failed");
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("exits with 1 when the database pool does not close", async () => {
    const { order, steps } = stepsWithLog(undefined, () => Promise.reject(new Error("pool stuck")));
    const exit = vi.fn();
    await createShutdown(steps, { logger: quietLogger, delayMs: 0, exit })("SIGTERM");
    expect(order).toEqual(["drain", "closeServer", "stopConsumer", "stopRelay", "closeEvents"]);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("keeps the broker and the database open when the relay does not stop, since it may be mid-publish", async () => {
    const { order, steps } = stepsWithLog(undefined, undefined, () => Promise.reject(new Error("relay stuck")));
    const exit = vi.fn();
    await createShutdown(steps, { logger: quietLogger, delayMs: 0, exit })("SIGTERM");
    expect(order).toEqual(["drain", "closeServer", "stopConsumer"]);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("leaves the database alone when the server does not close", async () => {
    const closeDatabase = vi.fn(() => Promise.resolve());
    const { steps } = stepsWithLog(() => Promise.reject(new Error("stuck")), closeDatabase);
    await createShutdown(steps, { logger: quietLogger, delayMs: 0, exit: vi.fn() })("SIGTERM");
    expect(closeDatabase).not.toHaveBeenCalled();
  });

  describe("watchdog", () => {
    it("exits with 1 once the delay plus the default timeout have passed", async () => {
      const { steps } = stepsWithLog(never);
      const exit = vi.fn();
      void createShutdown(steps, { logger: quietLogger, delayMs: 1000, exit })("SIGTERM");

      await vi.advanceTimersByTimeAsync(1000 + SHUTDOWN_TIMEOUT_MS - 1);
      expect(exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    });

    it("uses the timeout from the options instead of the default", async () => {
      const { steps } = stepsWithLog(never);
      const exit = vi.fn();
      void createShutdown(steps, { logger: quietLogger, delayMs: 0, timeoutMs: 50, exit })("SIGTERM");

      await vi.advanceTimersByTimeAsync(49);
      expect(exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    });

    it("is cancelled by a clean close, so it cannot exit a second time", async () => {
      const { steps } = stepsWithLog();
      const exit = vi.fn();
      await createShutdown(steps, { logger: quietLogger, delayMs: 0, exit })("SIGTERM");
      await vi.advanceTimersByTimeAsync(SHUTDOWN_TIMEOUT_MS * 2);
      expect(exit).toHaveBeenCalledExactlyOnceWith(0);
    });
  });
});

describe("registerShutdownSignals", () => {
  it("passes the signal name on and keeps listening, since a second signal would otherwise end the process by Node's default action", () => {
    const target = new EventEmitter();
    const shutdown = vi.fn(() => Promise.resolve());
    registerShutdownSignals(shutdown, target);

    target.emit("SIGTERM");
    expect(target.listenerCount("SIGTERM")).toBe(1);
    expect(target.listenerCount("SIGINT")).toBe(1);
    target.emit("SIGINT");
    target.emit("SIGTERM");

    expect(shutdown.mock.calls).toEqual([["SIGTERM"], ["SIGINT"], ["SIGTERM"]]);
  });
});

describe("exitWhileStarting", () => {
  it.each(["SIGTERM", "SIGINT"])("ends the process at once on %s", (signal) => {
    const target = new EventEmitter();
    const exit = vi.fn();
    exitWhileStarting({ logger: quietLogger, exit }, target);
    target.emit(signal);
    expect(exit.mock.calls).toEqual([[0]]);
  });

  it("leaves the signals to the shutdown once the service has started", () => {
    const target = new EventEmitter();
    const exit = vi.fn();
    const shutdown = vi.fn(() => Promise.resolve());
    const startIsOver = exitWhileStarting({ logger: quietLogger, exit }, target);
    registerShutdownSignals(shutdown, target);
    startIsOver();

    expect([target.listenerCount("SIGTERM"), target.listenerCount("SIGINT")]).toEqual([1, 1]);
    target.emit("SIGTERM");
    expect(shutdown.mock.calls).toEqual([["SIGTERM"]]);
    expect(exit).not.toHaveBeenCalled();
  });
});
