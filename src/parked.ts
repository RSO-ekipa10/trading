import { parseArgs } from "node:util";
import { handleMarketMessage, handlePaymentMessage, handleTenantMessage } from "./adapters/nats/message-handlers.js";
import { runMigrations } from "./adapters/postgres/migrate.js";
import { PostgresStore, createPool } from "./adapters/postgres/postgres-store.js";
import { randomIds, systemClock } from "./adapters/system.js";
import { createLogger } from "./logger.js";
import { reviewParked } from "./parked-run.js";
import { withSecretFiles } from "./secret-files.js";
import { ChangeTenantStatus } from "./usecases/change-tenant-status.js";
import { ProvisionTenant } from "./usecases/provision-tenant.js";
import { RecordMarketEvent } from "./usecases/record-market-event.js";
import { RecordPaymentEvent } from "./usecases/record-payment-event.js";
import { MARKET_EVENTS_CONSUMER, PAYMENT_EVENTS_CONSUMER, TENANT_CREATED_CONSUMER } from "./usecases/support.js";

// Command line: the events a consumer gave up on after PARK_AFTER_DELIVERIES deliveries (shared.parked_events).
//   npm run parked -- [--consumer <name>] [--retry]
// Without --retry it lists them. Exit codes: 0 done (nothing left parked after a retry), 1 something is still parked,
// 2 bad use.

const USAGE = `Usage: npm run parked -- [--consumer <${TENANT_CREATED_CONSUMER}|${MARKET_EVENTS_CONSUMER}|${PAYMENT_EVENTS_CONSUMER}>] [--retry]`;

async function main(): Promise<number> {
  let options;
  try {
    options = parseArgs({ options: { consumer: { type: "string" }, retry: { type: "boolean" } }, allowPositionals: false }).values;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(USAGE);
    return 2;
  }
  const url = withSecretFiles(process.env)["DATABASE_URL"];
  if (!url) {
    console.error("DATABASE_URL is not set");
    return 2;
  }

  // Only warnings are logged: the listing is the output.
  const logger = createLogger("warn");
  const pool = createPool(url, 2, logger);
  try {
    await runMigrations(pool, logger);
    const store = new PostgresStore(pool, logger);
    const deps = { store, clock: systemClock, ids: randomIds, logger };
    const handlers = {
      [TENANT_CREATED_CONSUMER]: (data: Uint8Array) => handleTenantMessage(data, { provision: new ProvisionTenant(deps), changeStatus: new ChangeTenantStatus(deps) }, logger),
      [MARKET_EVENTS_CONSUMER]: (data: Uint8Array) => handleMarketMessage(data, new RecordMarketEvent(deps), logger),
      [PAYMENT_EVENTS_CONSUMER]: (data: Uint8Array) => handlePaymentMessage(data, new RecordPaymentEvent(deps), logger),
    };
    return await reviewParked(store.repositories.parkedEvents, handlers, { consumer: options.consumer ?? null, retry: options.retry === true }, (line) => console.log(line));
  } finally {
    await pool.end();
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error("parked failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
