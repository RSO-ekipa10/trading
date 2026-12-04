import type { FastifyInstance } from "fastify";
import type { Logger as PinoLogger } from "pino";
import { createBaseApp } from "./context.js";
import { registerHealthRoutes } from "./routes/health.js";
import type { HealthChecks } from "./routes/health.js";

export interface PublicWebDeps {
  logger: PinoLogger;
  health: HealthChecks;
}

/** Bodies of the public API are small; 16 KiB is generous. */
const PUBLIC_BODY_LIMIT = 16 * 1024;

/** The public application (port 8080, gateway prefix /v1/trading), not started: tests call it with app.inject. */
export function buildPublicApp(deps: PublicWebDeps): FastifyInstance {
  const app = createBaseApp({ logger: deps.logger, bodyLimit: PUBLIC_BODY_LIMIT });
  registerHealthRoutes(app, deps.health);
  return app;
}
