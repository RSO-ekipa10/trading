import { createRemoteJWKSet } from "jose";
import { MemoryStore } from "./adapters/memory/memory-store.js";
import { randomIds, systemClock } from "./adapters/system.js";
import { ConfigError, loadConfig } from "./config.js";
import { createLogger } from "./logger.js";
import { createShutdown, registerShutdownSignals } from "./shutdown.js";
import { DebitWithdrawal } from "./usecases/debit-withdrawal.js";
import { FundMarket } from "./usecases/fund-market.js";
import { GrantCredits } from "./usecases/grant-credits.js";
import { requestHash } from "./usecases/support.js";
import { buildInternalApp } from "./web/internal-app.js";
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

  // Everything is kept in memory until a database exists. A tenant is registered on first use, because no TenantCreated
  // event arrives to do it.
  logger.warn({}, "Keeping all data in memory");
  const store = new MemoryStore({ autoProvision: true, logger });

  const deps = { store, clock: systemClock, ids: randomIds, logger };

  const publicApp = buildPublicApp({
    logger,
    health: { ping: () => store.ping(), isDraining: () => shuttingDown },
  });

  const { auth, internalAuth } = config;
  const internalApp = buildInternalApp({
    logger,
    useCases: { fundMarket: new FundMarket(deps), debitWithdrawal: new DebitWithdrawal(deps) },
    auth: {
      jwks: createRemoteJWKSet(new URL(auth.jwksUrl), { timeoutDuration: 3000 }),
      issuer: auth.issuer,
      audience: internalAuth.audience,
      clientClaim: internalAuth.clientClaim,
      clients: { markets: internalAuth.marketsClientId, payments: internalAuth.paymentsClientId, "market-maker": internalAuth.marketMakerClientId },
    },
  });

  // Test credits are seed data of a local run. Each entry is granted once: its grant id comes from its content.
  const grantCredits = new GrantCredits(deps);
  for (const entry of config.seedCredits) {
    await store.ensureTenant(entry.tenantId, systemClock.now());
    const grantId = `seed-${requestHash(entry).slice(0, 32)}`;
    const outcome = await grantCredits.execute({ ...entry, grantId, reason: "SEED_CREDITS" });
    logger.info({ tenantId: entry.tenantId, userId: entry.userId, amount: entry.amount, outcome }, "Seed credits");
  }

  await publicApp.listen({ host: "0.0.0.0", port: config.port });
  await internalApp.listen({ host: "0.0.0.0", port: config.internalPort });
  logger.info({ port: config.port, internalPort: config.internalPort }, "Listening");

  const shutdown = createShutdown(
    {
      drain: () => {
        shuttingDown = true;
      },
      closeServer: async () => {
        await Promise.all([publicApp.close(), internalApp.close()]);
      },
    },
    { logger, delayMs: config.shutdownDelayMs, exit: (code) => process.exit(code) },
  );
  registerShutdownSignals(shutdown);
}

main().catch((error: unknown) => {
  console.error("trading failed to start:", error instanceof Error ? error.message : error);
  process.exit(1);
});
