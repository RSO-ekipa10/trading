import { parseArgs } from "node:util";
import { runMigrations } from "./adapters/postgres/migrate.js";
import { PostgresStore, createPool } from "./adapters/postgres/postgres-store.js";
import { randomIds, systemClock } from "./adapters/system.js";
import { DomainError } from "./domain/errors.js";
import { parseTenantId } from "./domain/tenant.js";
import { parseCreditAmountText } from "./domain/units.js";
import { parseUserId } from "./domain/ledger.js";
import { createLogger } from "./logger.js";
import { withSecretFiles } from "./secret-files.js";
import { UseCaseError } from "./usecases/errors.js";
import { GrantCredits } from "./usecases/grant-credits.js";

// Command line: gives test credits to one user of a tenant in the database.
//   npm run seed:credits -- --tenant <id> --user <id> --amount <credits> [--grant-id <id>]
// The grant id is the business key: the same id again changes nothing, so pass one to make a rerun safe. Without it
// every run grants again. Exit codes: 0 done, 1 failed, 2 bad use.

const USAGE = "Usage: npm run seed:credits -- --tenant <tenant id> --user <user id> --amount <credits> [--grant-id <id>]";

async function main(): Promise<number> {
  let options;
  try {
    options = parseArgs({
      options: { tenant: { type: "string" }, user: { type: "string" }, amount: { type: "string" }, "grant-id": { type: "string" } },
      allowPositionals: false,
    }).values;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(USAGE);
    return 2;
  }
  const { tenant, user, amount } = options;
  if (tenant === undefined || user === undefined || amount === undefined) {
    console.error(USAGE);
    return 2;
  }
  // Refuse bad input before the database is touched: ensureTenant below creates a schema.
  let credits: number;
  try {
    parseTenantId(tenant);
    parseUserId(user);
    credits = parseCreditAmountText(amount, "--amount");
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    console.error(error.message);
    console.error(USAGE);
    return 2;
  }
  const url = withSecretFiles(process.env)["DATABASE_URL"];
  if (!url) {
    console.error("DATABASE_URL is not set");
    return 2;
  }

  const logger = createLogger("warn");
  const pool = createPool(url, 2, logger);
  try {
    await runMigrations(pool, logger);
    const store = new PostgresStore(pool, logger);
    // The tenant may not have been announced yet; the command makes its schema as TenantCreated would.
    await store.ensureTenant(tenant, systemClock.now());
    const grantId = options["grant-id"] ?? randomIds.newId();
    const result = await new GrantCredits({ store, clock: systemClock, ids: randomIds, logger }).execute({
      tenantId: tenant,
      userId: user,
      amount: credits,
      grantId,
      reason: "seed",
    });
    console.log(`${result}: ${amount} credits for ${user} in tenant ${tenant} (grant ${grantId})`);
    return 0;
  } catch (error) {
    if (error instanceof DomainError) {
      console.error(error.message);
      return 2;
    }
    if (error instanceof UseCaseError) {
      console.error([error.message, ...error.fields.map((field) => `${field.field}: ${field.message}`)].join("\n"));
      return 2;
    }
    throw error;
  } finally {
    await pool.end();
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error("seed:credits failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
