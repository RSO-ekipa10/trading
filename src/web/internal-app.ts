import type { FastifyInstance } from "fastify";
import type { Logger as PinoLogger } from "pino";
import type { InternalUseCases } from "../usecases/use-cases.js";
import { createBaseApp } from "./context.js";
import type { RequestMetrics, RequestTracing } from "./context.js";
import type { UnavailableCheck } from "./problems.js";
import { registerInternalRoutes } from "./routes/internal.js";
import { registerLocalEventRoutes } from "./routes/local-events.js";
import type { LocalEventUseCases } from "./routes/local-events.js";
import { authenticateService, requireClient } from "./service-auth.js";
import type { ServiceAuthOptions } from "./service-auth.js";

/** What the internal application is built from. */
export interface InternalWebDeps {
  useCases: InternalUseCases;
  auth: ServiceAuthOptions;
  logger: PinoLogger;
  /** Which errors of the use cases mean that the database cannot be used right now. */
  isUnavailable: UnavailableCheck;
  /** Set for a run without a broker: the consumers' use cases behind POST /v1/internal/local/events. */
  local?: LocalEventUseCases | null;
  /** Records the request metrics; without it none are recorded. */
  metrics?: RequestMetrics;
  /** Traces the requests; without it none are traced. */
  tracing?: RequestTracing | undefined;
}

/** Bodies are small JSON documents. */
const MAX_BODY_BYTES = 64 * 1024;

/**
 * The internal port (8081, or 8091 in a local run) serves markets and payments. The gateway does not route to it, and
 * it has no health routes: the probes ask the public port.
 */
export function buildInternalApp(deps: InternalWebDeps): FastifyInstance {
  const app = createBaseApp({ logger: deps.logger, bodyLimit: MAX_BODY_BYTES, isUnavailable: deps.isUnavailable, metrics: deps.metrics, tracing: deps.tracing });
  const guards = { authenticate: authenticateService(deps.auth), requireClient };
  registerInternalRoutes(app, deps.useCases, guards);
  if (deps.local) registerLocalEventRoutes(app, deps.local, guards.authenticate);
  return app;
}
