import { ConfigError, loadConfig } from "./config.js";
import { createLogger } from "./logger.js";
import { createShutdown, registerShutdownSignals } from "./shutdown.js";
import { buildPublicApp } from "./web/public-app.js";

// Composition root: configuration, then the web application, then the shutdown.

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }
  const logger = createLogger(config.logLevel);
  logger.info({ appEnv: config.appEnv }, "Starting trading");

  // True from the first SIGTERM on; the readiness probe reads it.
  let shuttingDown = false;

  const publicApp = buildPublicApp({
    logger,
    // Nothing to check yet.
    health: { ping: () => Promise.resolve(), isDraining: () => shuttingDown },
  });
  await publicApp.listen({ host: "0.0.0.0", port: config.port });
  logger.info({ port: config.port }, "Listening");

  const shutdown = createShutdown(
    {
      drain: () => {
        shuttingDown = true;
      },
      closeServer: () => publicApp.close(),
    },
    { logger, delayMs: config.shutdownDelayMs, exit: (code) => process.exit(code) },
  );
  registerShutdownSignals(shutdown);
}

main().catch((error: unknown) => {
  console.error("trading failed to start:", error instanceof Error ? error.message : error);
  process.exit(1);
});
