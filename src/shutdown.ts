import type { Logger } from "./usecases/ports.js";

/** Longest the steps may take once the drain delay has passed. */
export const SHUTDOWN_TIMEOUT_MS = 10_000;

/** What a shutdown does; main.ts supplies the real steps and the tests supply fakes. */
export type ShutdownSteps = {
  /** From now on readiness answers 503; requests are still served. */
  drain: () => void;
  /** Stops accepting connections and lets the requests in flight finish. */
  closeServer: () => Promise<void>;
  /** Stops the three consumers: the message in hand is finished and acknowledged, the rest stay on their streams. */
  stopConsumer: () => Promise<void>;
  /** Lets the outbox relay finish the batch it is publishing and stops it; after the server, whose requests write the outbox. */
  stopRelay: () => Promise<void>;
  /** Flushes and closes the connection to the broker, if there is one; after the relay, which publishes through it. */
  closeEvents: () => Promise<void>;
  /** Ends the database pool, if there is one; after the server and the relay, whose work in flight still uses it. */
  closeDatabase: () => Promise<void>;
  /** Sends the last traces; after everything else, which still adds to them. */
  sendTraces: () => Promise<void>;
};

/** Takes the name of the signal that asked for the shutdown. */
export type ShutdownHandler = (signal: string) => Promise<void>;

export type ShutdownOptions = {
  logger: Logger;
  /** How long to keep serving after readiness turned 503, so the load balancer has time to stop sending requests. */
  delayMs: number;
  /** Hard limit for the steps after the delay, then the process exits with 1. Default SHUTDOWN_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Ends the process; process.exit when it runs for real. */
  exit: (code: number) => void;
};

const SIGNALS = ["SIGTERM", "SIGINT"] as const;
type Signal = (typeof SIGNALS)[number];
type SignalTarget = { on(signal: Signal, listener: () => void): unknown };

/**
 * Runs `shutdown` on SIGTERM and SIGINT. The listeners are permanent (`on`, not `once`): once none is left, Node's
 * default action ends the process on the next signal, in the middle of the close.
 */
export function registerShutdownSignals(shutdown: ShutdownHandler, target: SignalTarget = process): void {
  for (const signal of SIGNALS) {
    target.on(signal, () => void shutdown(signal));
  }
}

/**
 * Until there is a shutdown to run: a signal ends the process at once. Node is process 1 in the container, and the
 * kernel drops a signal that process 1 has no listener for, so a stop during a long wait for the database would last
 * until the SIGKILL. Returns what takes the listeners away again.
 */
export function exitWhileStarting(
  { logger, exit }: Pick<ShutdownOptions, "logger" | "exit">,
  target: SignalTarget & { off(signal: Signal, listener: () => void): unknown } = process,
): () => void {
  const listeners = SIGNALS.map((signal) => ({
    signal,
    listener: (): void => {
      logger.info({ signal }, "Stopped before the start was over");
      exit(0);
    },
  }));
  for (const { signal, listener } of listeners) target.on(signal, listener);
  return () => {
    for (const { signal, listener } of listeners) target.off(signal, listener);
  };
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Builds the graceful shutdown. It drains first: requests that reach the server while it closes would fail with 502 if
 * the load balancer still sent them, so readiness turns 503 and the service keeps working for `delayMs`. Then the
 * server closes. A watchdog started with the drain ends the process with 1 once `delayMs` plus `timeoutMs` have passed;
 * it never keeps the process alive. A failing close also ends with 1. Only the first signal does anything.
 */
export function createShutdown(
  steps: ShutdownSteps,
  { logger, delayMs, timeoutMs = SHUTDOWN_TIMEOUT_MS, exit }: ShutdownOptions,
): ShutdownHandler {
  let begun = false;

  return async (signal) => {
    if (begun) return;
    begun = true;

    steps.drain();
    logger.info({ signal, delayMs }, "Shutting down: the readiness probe now answers 503");
    const watchdog = setTimeout(() => {
      logger.error({}, "Shutdown took too long; exiting");
      exit(1);
    }, delayMs + timeoutMs);
    watchdog.unref();

    let exitCode = 0;
    try {
      if (delayMs > 0) await pause(delayMs);
      await steps.closeServer();
      await steps.stopConsumer();
      await steps.stopRelay();
      await steps.closeEvents();
      await steps.closeDatabase();
      await steps.sendTraces();
      logger.info({}, "Stopped");
    } catch (error) {
      logger.error({ err: error }, "Shutdown failed");
      exitCode = 1;
    } finally {
      clearTimeout(watchdog);
    }
    exit(exitCode);
  };
}
