import type { FastifyInstance } from "fastify";
import type { Logger as PinoLogger } from "pino";
import type { TradingUseCases } from "../usecases/use-cases.js";
import { createBaseApp } from "./context.js";
import type { RequestMetrics, RequestTracing } from "./context.js";
import { authenticate } from "./auth.js";
import type { AuthOptions } from "./auth.js";
import type { UnavailableCheck } from "./problems.js";
import { registerTradingRoutes } from "./routes/trading.js";
import { registerHealthRoutes } from "./routes/health.js";
import type { HealthChecks } from "./routes/health.js";

export interface PublicWebDeps {
  logger: PinoLogger;
  auth: AuthOptions;
  useCases: TradingUseCases;
  health: HealthChecks;
  /** Which errors of the use cases mean that the database cannot be used right now. */
  isUnavailable: UnavailableCheck;
  /** Records the request metrics; without it none are recorded. */
  metrics?: RequestMetrics;
  /** Traces the requests; without it none are traced. */
  tracing?: RequestTracing | undefined;
}

/** Public bodies are small; 16 KiB is plenty. */
const MAX_BODY_BYTES = 16 * 1024;

/** The public application (port 8080, gateway prefix /v1/trading). It is not started here: tests use app.inject. */
export function buildPublicApp({ health, useCases, auth, logger, metrics, tracing, isUnavailable }: PublicWebDeps): FastifyInstance {
  const app = createBaseApp({ logger, bodyLimit: MAX_BODY_BYTES, isUnavailable, metrics, tracing });
  registerHealthRoutes(app, health);
  registerTradingRoutes(app, useCases, authenticate(auth));
  return app;
}
