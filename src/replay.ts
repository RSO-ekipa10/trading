import { parseArgs } from "node:util";
import { createLogger } from "./logger.js";
import { replayTenants } from "./replay-run.js";
import { runMigrations } from "./adapters/postgres/migrate.js";
import { createPool, PostgresStore } from "./adapters/postgres/postgres-store.js";
import { systemClock } from "./adapters/system.js";
import { withSecretFiles } from "./secret-files.js";
import { ReplayLedger } from "./usecases/replay-ledger.js";

// Command line: compares the stored balances and positions of each tenant with a replay of its ledger.
//   npm run replay -- [--tenant <id>] [--rebuild]
// Exit codes: 0 every projection equal, 1 a difference (even one just rebuilt) or a failed tenant, 2 bad use.

const USAGE = "Usage: npm run replay -- [--tenant <tenant id>] [--rebuild]";

async function main(): Promise<number> {
  let options;
  try {
    options = parseArgs({ options: { tenant: { type: "string" }, rebuild: { type: "boolean" } }, allowPositionals: false }).values;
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

  // Only warnings are logged: the report is the output.
  const logger = createLogger("warn");
  const pool = createPool(url, 2, logger);
  try {
    await runMigrations(pool, logger);
    const store = new PostgresStore(pool, logger);
    const tenantIds = options.tenant === undefined ? (await store.repositories.tenants.list()).sort() : [options.tenant];
    const replay = new ReplayLedger({ store, clock: systemClock, logger });
    return await replayTenants(replay, tenantIds, options.rebuild === true, (line) => console.log(line));
  } finally {
    await pool.end();
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error("replay failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
