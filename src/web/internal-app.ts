import type { FastifyInstance } from "fastify";
import type { Logger as PinoLogger } from "pino";
import type { InternalUseCases } from "../usecases/use-cases.js";
import { createBaseApp } from "./context.js";
import { registerInternalRoutes } from "./routes/internal.js";
import { authenticateService, requireClient } from "./service-auth.js";
import type { ServiceAuthOptions } from "./service-auth.js";

/** What the internal application is built from. */
export interface InternalWebDeps {
  useCases: InternalUseCases;
  auth: ServiceAuthOptions;
  logger: PinoLogger;
}

/** Bodies are small JSON documents. */
const MAX_BODY_BYTES = 64 * 1024;

/**
 * The internal port (8081, or 8091 in a local run) serves markets and payments. The gateway does not route to it, and
 * it has no health routes: the probes ask the public port.
 */
export function buildInternalApp(deps: InternalWebDeps): FastifyInstance {
  const app = createBaseApp({ logger: deps.logger, bodyLimit: MAX_BODY_BYTES });
  const guards = { authenticate: authenticateService(deps.auth), requireClient };
  registerInternalRoutes(app, deps.useCases, guards);
  return app;
}
