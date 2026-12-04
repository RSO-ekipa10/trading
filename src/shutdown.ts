import type { Logger } from "./usecases/ports.js";

/** The longest the close may take, counted after the drain delay. */
export const SHUTDOWN_TIMEOUT_MS = 10_000;

/** What a shutdown does, step by step; the composition root passes the real ones, the tests pass fakes. */
export interface ShutdownSteps {
  /** Readiness answers 503 from now on. The service keeps serving requests. */
  drain(): void;
  /** Stops accepting requests and finishes the ones in flight. */
  closeServer(): Promise<void>;
}

export interface ShutdownOptions {
  logger: Logger;
  /** How long the service keeps working after readiness turned 503, so the load balancer can stop sending requests. */
  delayMs: number;
  /** The hard limit for the steps after the delay; when it passes the process exits with 1. Default SHUTDOWN_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Ends the process; process.exit in the real one. */
  exit: (code: number) => void;
}

/**
 * Calls `shutdown` on SIGTERM and SIGINT. The listeners stay registered (`on`, not `once`): with none left, a second
 * signal would end the process at once through Node's default action, in the middle of the close.
 */
export function registerShutdownSignals(
  shutdown: (signal: string) => Promise<void>,
  target: { on(signal: "SIGTERM" | "SIGINT", listener: () => void): unknown } = process,
): void {
  target.on("SIGTERM", () => void shutdown("SIGTERM"));
  target.on("SIGINT", () => void shutdown("SIGINT"));
}

/**
 * The graceful shutdown. Drain first: readiness answers 503 and the service keeps working for `delayMs`, because
 * requests that arrive while the server closes would fail with 502 if the load balancer still sent them. Then the
 * steps run in order. A timer started with the drain ends the process with 1 when everything takes longer than
 * `delayMs` plus `timeoutMs`; it does not keep the process alive. A failing step ends the process with 1 and the
 * steps after it do not run. A second signal changes nothing.
 */
export function createShutdown(steps: ShutdownSteps, options: ShutdownOptions): (signal: string) => Promise<void> {
  const { logger, delayMs, exit } = options;
  const timeoutMs = options.timeoutMs ?? SHUTDOWN_TIMEOUT_MS;
  let started = false;

  return async (signal) => {
    if (started) return;
    started = true;
    steps.drain();
    logger.info({ signal, delayMs }, "Shutting down: the readiness probe now answers 503");
    const hardExit = setTimeout(() => {
      logger.error({}, "Shutdown took too long; exiting");
      exit(1);
    }, delayMs + timeoutMs);
    hardExit.unref();
    try {
      if (delayMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      await steps.closeServer();
      logger.info({}, "Stopped");
      clearTimeout(hardExit);
      exit(0);
    } catch (error) {
      logger.error({ err: error }, "Shutdown failed");
      clearTimeout(hardExit);
      exit(1);
    }
  };
}
