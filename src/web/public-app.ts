import type { FastifyInstance } from "fastify";
import type { Logger as PinoLogger } from "pino";
import { createBaseApp } from "./context.js";
import { registerHealthRoutes } from "./routes/health.js";
import type { HealthChecks } from "./routes/health.js";

export interface PublicWebDeps {
  health: HealthChecks;
  logger: PinoLogger;
}

/** Public bodies are small; 16 KiB is plenty. */
const MAX_BODY_BYTES = 16 * 1024;

/** The public application (port 8080, gateway prefix /v1/trading). It is not started here: tests use app.inject. */
export function buildPublicApp({ health, logger }: PublicWebDeps): FastifyInstance {
  const app = createBaseApp({ logger, bodyLimit: MAX_BODY_BYTES });
  registerHealthRoutes(app, health);
  return app;
}
