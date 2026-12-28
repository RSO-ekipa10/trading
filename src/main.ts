import type { JWTVerifyGetKey } from "jose";
import { MemoryEventPublisher } from "./adapters/memory/memory-publisher.js";
import { MemoryStore } from "./adapters/memory/memory-store.js";
import { createMetrics, startMetricsServer } from "./adapters/metrics/metrics.js";
import { registerOutboxAge } from "./adapters/metrics/outbox-age.js";
import { countTrades } from "./adapters/metrics/trading-metrics.js";
import { MARKETS_CONSUMER, PAYMENTS_CONSUMER, TENANTS_CONSUMER, JetStreamConsumer } from "./adapters/nats/jetstream-consumer.js";
import type { ConsumerSpec, JetStreamConsumerOptions } from "./adapters/nats/jetstream-consumer.js";
import { handleMarketMessage, handlePaymentMessage, handleTenantMessage } from "./adapters/nats/message-handlers.js";
import { NatsEventPublisher } from "./adapters/nats/nats-event-publisher.js";
import { OutboxRelay } from "./adapters/outbox/relay.js";
import { MIGRATIONS_DIRS, runMigrations } from "./adapters/postgres/migrate.js";
import { MissingSchemas } from "./adapters/postgres/missing-schemas.js";
import { PostgresStore, createPool } from "./adapters/postgres/postgres-store.js";
import { SchemaRecheck } from "./adapters/postgres/schema-recheck.js";
import { databaseUnavailable } from "./adapters/postgres/unavailable.js";
import { streamMaxAgeMs } from "./adapters/retention.js";
import { RuntimeConfigWatcher, RuntimeSettingsHolder } from "./adapters/runtime-config.js";
import { randomIds, systemClock } from "./adapters/system.js";
import { traceDatabase } from "./adapters/tracing/database.js";
import { serveInTrace } from "./adapters/tracing/grpc-server.js";
import { startTracing } from "./adapters/tracing/tracing.js";
import { ConfigError, loadConfig, runtimeKeysInEnv, runtimeSettingsOf } from "./config.js";
import type { Config } from "./config.js";
import { createLogger } from "./logger.js";
import { migrateWhenReachable } from "./migration-retry.js";
import { createShutdown, exitWhileStarting, registerShutdownSignals } from "./shutdown.js";
import { DebitWithdrawal } from "./usecases/debit-withdrawal.js";
import { FundMarket } from "./usecases/fund-market.js";
import { GetBotBook } from "./usecases/get-bot-book.js";
import { GetPortfolio } from "./usecases/get-portfolio.js";
import { GetQuote } from "./usecases/get-quote.js";
import { GetSaleQuote } from "./usecases/get-sale-quote.js";
import { GrantCredits } from "./usecases/grant-credits.js";
import { ListOpenMarkets } from "./usecases/list-open-markets.js";
import { PlaceOrder } from "./usecases/place-order.js";
import { SellShares } from "./usecases/sell-shares.js";
import type { EventPublisher, Logger, ParkedEvent, Store } from "./usecases/ports.js";
import { ChangeTenantStatus } from "./usecases/change-tenant-status.js";
import { ProvisionTenant } from "./usecases/provision-tenant.js";
import { RecordMarketEvent } from "./usecases/record-market-event.js";
import { RecordPaymentEvent } from "./usecases/record-payment-event.js";
import { ReplaceBotOrders } from "./usecases/replace-bot-orders.js";
import { requestHash } from "./usecases/support.js";
import type { ChangeTenantStatusUseCase, ProvisionTenantUseCase, RecordMarketEventUseCase, RecordPaymentEventUseCase } from "./usecases/use-cases.js";
import { DebitsGrpcServer } from "./web/grpc/debits-server.js";
import { buildInternalApp } from "./web/internal-app.js";
import { refusedByPause } from "./web/problems.js";
import { buildPublicApp } from "./web/public-app.js";
import { tenantOfRequest } from "./web/auth.js";
import type { AuthOptions } from "./web/auth.js";
import type { ServiceAuthOptions } from "./web/service-auth.js";
import { signingKeys } from "./web/signing-keys.js";

// Composition root: the only place that knows the concrete store, clock and web applications.

/** The configuration, or the process ends with the list of problems. */
function readConfigOrExit(): Config {
  try {
    return loadConfig();
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    console.error(error.message);
    return process.exit(1);
  }
}

function publicAuthOptions({ auth }: Config, getKey: JWTVerifyGetKey): AuthOptions {
  return { issuer: auth.issuer, audience: auth.audience, getKey, rolesClaim: auth.rolesClaim, tenantClaim: auth.tenantClaim };
}

function internalAuthOptions({ auth, internalAuth }: Config, jwks: JWTVerifyGetKey): ServiceAuthOptions {
  return {
    jwks,
    issuer: auth.issuer,
    audience: internalAuth.audience,
    clientClaim: internalAuth.clientClaim,
    clients: {
      markets: internalAuth.marketsClientId,
      payments: internalAuth.paymentsClientId,
      "market-maker": internalAuth.marketMakerClientId,
    },
  };
}

/**
 * The watcher that feeds `rules` and the log level from the mounted runtime file, or null when none is configured. A
 * runtime key that the environment sets keeps its value (ADR-037).
 */
function watchRuntimeFile(config: Config, rules: RuntimeSettingsHolder, logger: Logger & { level: string }): RuntimeConfigWatcher | null {
  if (config.runtimeConfigFile === null) return null;
  return new RuntimeConfigWatcher({
    path: config.runtimeConfigFile,
    intervalMs: config.runtimeConfigPollMs,
    defaults: runtimeSettingsOf(config),
    envKeys: runtimeKeysInEnv(process.env),
    current: () => rules.settings(),
    logger,
    onChange: (settings) => {
      rules.replace(settings);
      logger.level = settings.logLevel;
    },
  });
}

/** The three durable consumers of the other services' streams; none without a broker. */
function natsConsumers(
  url: string | null,
  store: Store,
  useCases: { provisionTenant: ProvisionTenantUseCase; changeTenantStatus: ChangeTenantStatusUseCase; recordMarketEvent: RecordMarketEventUseCase; recordPaymentEvent: RecordPaymentEventUseCase },
  logger: Logger,
): JetStreamConsumer[] {
  if (url === null) return [];
  const park = (event: ParkedEvent): Promise<void> => store.repositories.parkedEvents.park(event);
  const consumer = (spec: ConsumerSpec, handle: JetStreamConsumerOptions["handle"]): JetStreamConsumer => new JetStreamConsumer({ url, spec, handle, park, logger });
  return [
    consumer(TENANTS_CONSUMER, (data, delivery) => handleTenantMessage(data, { provision: useCases.provisionTenant, changeStatus: useCases.changeTenantStatus }, logger, delivery)),
    consumer(MARKETS_CONSUMER, (data, delivery) => handleMarketMessage(data, useCases.recordMarketEvent, logger, delivery)),
    consumer(PAYMENTS_CONSUMER, (data, delivery) => handlePaymentMessage(data, useCases.recordPaymentEvent, logger, delivery)),
  ];
}

/** Test credits are seed data of a local run. Each entry is granted once, because its grant id comes from its content. */
async function grantSeedCredits(config: Config, store: Store, grantCredits: GrantCredits, logger: Logger): Promise<void> {
  for (const entry of config.seedCredits) {
    await store.ensureTenant(entry.tenantId, systemClock.now());
    const grantId = `seed-${requestHash(entry).slice(0, 32)}`;
    const outcome = await grantCredits.execute({ ...entry, grantId, reason: "SEED_CREDITS" });
    logger.info({ tenantId: entry.tenantId, userId: entry.userId, amount: entry.amount, outcome }, "Seed credits");
  }
}

async function main(): Promise<void> {
  const config = readConfigOrExit();
  const logger = createLogger(config.logLevel);
  const exit = (code: number): void => process.exit(code);
  const startIsOver = exitWhileStarting({ logger, exit });
  logger.info({ appEnv: config.appEnv }, "Starting trading");

  // One for both applications and everything behind them.
  const tracing = await startTracing({
    service: "trading",
    version: config.version,
    endpoint: config.tracesEndpoint,
    tenantOf: tenantOfRequest,
    refusedOnPurpose: refusedByPause,
    logger,
  });

  const rules = new RuntimeSettingsHolder(runtimeSettingsOf(config));
  const runtimeConfig = watchRuntimeFile(config, rules, logger);

  // loadConfig lets only a local run go without a database. Nothing delivers tenant events to such a run, so its memory
  // store registers a tenant on first use. The pool connects lazily: nothing touches the database before the migrations.
  const pool = config.databaseUrl === null ? null : createPool(config.databaseUrl, config.databasePoolMax, logger);
  if (pool !== null) traceDatabase(pool);
  let store: Store;
  if (pool === null) {
    logger.warn({}, "DATABASE_URL is not set: keeping all data in memory");
    store = new MemoryStore({ autoProvision: true, logger });
  } else {
    store = new PostgresStore(pool, logger);
  }
  const deps = { store, clock: systemClock, ids: randomIds, logger };

  // One max age for the stream and for the relay's purge of published rows, so the two always agree.
  const streamMaxAge = streamMaxAgeMs(config.streamMaxAgeDays);
  let publisher: EventPublisher;
  let nats: NatsEventPublisher | null = null;
  if (config.natsUrl === null) {
    logger.warn({}, "NATS_URL is not set: events are only logged");
    publisher = new MemoryEventPublisher(logger);
  } else {
    nats = new NatsEventPublisher(config.natsUrl, logger, streamMaxAge);
    publisher = nats;
    // A broker that is down at startup must not keep the service from serving; the events wait in the outbox.
    nats.ready().catch((error: unknown) => logger.warn({ err: error }, "NATS is not reachable yet; events wait in the outbox"));
  }

  // Set by the first SIGTERM; the readiness probe reports it.
  let draining = false;
  // The public port listens before the migrations run, so the probes can answer 503 meanwhile.
  let started = false;

  // Both HTTP ports and gRPC trust the same issuer and keys, so they share one key set and its cache.
  const getKey = signingKeys(new URL(config.auth.jwksUrl), {
    onStale: (error) => logger.warn({ err: error }, "The signing keys cannot be fetched; the last ones stay in use for up to an hour"),
  });

  // One registry for both applications; the service calls of the internal port have no tenant label.
  const metrics = createMetrics({ tenantOf: tenantOfRequest, version: config.version, pool: pool ?? undefined });
  registerOutboxAge(metrics.registry, { outbox: store.repositories.outbox, clock: systemClock });

  const events = { recordMarketEvent: new RecordMarketEvent(deps), recordPaymentEvent: new RecordPaymentEvent(deps), provisionTenant: new ProvisionTenant(deps), changeTenantStatus: new ChangeTenantStatus(deps) };
  const consumers = natsConsumers(config.natsUrl, store, events, logger);

  const publicApp = buildPublicApp({
    logger,
    metrics,
    tracing,
    isUnavailable: databaseUnavailable,
    health: { ping: () => store.ping(), isDraining: () => draining, isStarted: () => started, consumers: () => consumers },
    // Orders and sales are counted on the same registry as the requests.
    useCases: countTrades(
      { getQuote: new GetQuote(deps), placeOrder: new PlaceOrder({ ...deps, rules }), getSaleQuote: new GetSaleQuote(deps), sellShares: new SellShares({ ...deps, rules }), getPortfolio: new GetPortfolio(deps) },
      metrics.registry,
    ),
    auth: publicAuthOptions(config, getKey),
  });
  // Without a broker nothing consumes the events of the other services, so a local run takes them on the internal port.
  const local = config.isLocal && nats === null ? events : null;
  const relay = new OutboxRelay({ store, publisher, clock: systemClock, logger, pollMs: config.outboxPollMs, streamMaxAgeMs: streamMaxAge });
  // One object for POST /v1/internal/debits and for the gRPC call.
  const debitWithdrawal = new DebitWithdrawal(deps);
  const serviceAuth = internalAuthOptions(config, getKey);
  const grpcServer = new DebitsGrpcServer({ logger, debitWithdrawal, auth: serviceAuth, isUnavailable: databaseUnavailable, isDraining: () => draining, tracing: serveInTrace });
  const internalApp = buildInternalApp({
    logger,
    metrics,
    tracing,
    isUnavailable: databaseUnavailable,
    local,
    useCases: {
      fundMarket: new FundMarket(deps),
      debitWithdrawal,
      listOpenMarkets: new ListOpenMarkets(deps),
      getBotBook: new GetBotBook({ ...deps, rules }),
      replaceBotOrders: new ReplaceBotOrders({ ...deps, rules }),
    },
    auth: serviceAuth,
  });

  // The first read comes before the first request, so the startup rules are the file's.
  await runtimeConfig?.start();
  const metricsServer = await startMetricsServer(metrics.registry, { port: config.metricsPort });
  logger.info({ port: metricsServer.port }, "Serving GET /metrics");
  await publicApp.listen({ host: "0.0.0.0", port: config.port });
  logger.info({ port: config.port }, "Listening");
  // Callers of the internal port retry, and none of their requests can be served before the schema is there.
  let recheck: SchemaRecheck | null = null;
  if (pool !== null) {
    // Shared by all the runs, so that a lost schema is reported once and not at each of them.
    const missing = new MissingSchemas(logger);
    await migrateWhenReachable({ migrate: () => runMigrations(pool, logger, MIGRATIONS_DIRS, undefined, missing), logger });
    // On the service's own pool, because the database role has no connection to spare while two Pods run.
    recheck = new SchemaRecheck((signal) => runMigrations(pool, logger, MIGRATIONS_DIRS, signal, missing), logger);
    recheck.start();
  }
  await grantSeedCredits(config, store, new GrantCredits(deps), logger);
  await internalApp.listen({ host: "0.0.0.0", port: config.internalPort });
  await grpcServer.start("0.0.0.0", config.grpcPort);
  logger.info({ internalPort: config.internalPort, grpcPort: config.grpcPort }, "Listening on the internal ports");

  const shutdown = createShutdown(
    {
      drain: () => {
        draining = true;
        recheck?.cancel();
      },
      closeServer: async () => {
        await Promise.all([publicApp.close(), internalApp.close(), grpcServer.close()]);
        await runtimeConfig?.stop();
        // The metrics go last, so that the requests being finished can still be scraped.
        await metricsServer.close();
      },
      stopConsumer: async () => {
        await Promise.all(consumers.map((consumer) => consumer.stop()));
      },
      stopRelay: () => relay.stop(),
      closeEvents: async () => {
        await nats?.close();
      },
      closeDatabase: async () => {
        await recheck?.stop();
        await pool?.end();
      },
      sendTraces: () => tracing.stop(),
    },
    { exit, delayMs: config.shutdownDelayMs, logger },
  );
  registerShutdownSignals(shutdown);
  startIsOver();

  // Last, so that whatever the service takes on can be finished by the shutdown.
  started = true;
  relay.start();
  for (const consumer of consumers) consumer.start();
}

main().catch((error: unknown) => {
  const reason = error instanceof Error ? error.message : String(error);
  console.error(`trading failed to start: ${reason}`);
  process.exit(1);
});
