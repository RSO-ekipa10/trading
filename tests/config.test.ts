import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, DEFAULT_RUNTIME_SETTINGS, LOCAL_INTERNAL_PORT, MAX_SHUTDOWN_DELAY_MS, loadConfig, parseRuntimeFile, runtimeKeysInEnv, runtimeSettingsOf } from "../src/config.js";

function problemsOf(env: NodeJS.ProcessEnv): string[] {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return [...error.problems];
    throw error;
  }
  return [];
}

const DATABASE_URL = "postgres://trading:s3cret@db.example.org:5432/trading";
const NATS_URL = "nats://nats.example.org:4222";

/** The settings a deployed run must give. */
const DEPLOYED_ENV = {
  DATABASE_URL,
  NATS_URL,
  AUTH_JWKS_URL: "https://id.example.org/realms/chance/protocol/openid-connect/certs",
  AUTH_ISSUER: "https://id.example.org/realms/chance",
  AUTH_AUDIENCE: "chance",
};

describe("loadConfig", () => {
  it("starts a deployed run with the token settings and the defaults for the rest", () => {
    expect(loadConfig(DEPLOYED_ENV)).toEqual({
      appEnv: "production",
      isLocal: false,
      version: "unknown",
      port: 8080,
      internalPort: 8081,
      grpcPort: 8082,
      metricsPort: 9464,
      tracesEndpoint: null,
      auth: { jwksUrl: DEPLOYED_ENV.AUTH_JWKS_URL, issuer: DEPLOYED_ENV.AUTH_ISSUER, audience: "chance", rolesClaim: "realm_access.roles", tenantClaim: "organization" },
      internalAuth: { audience: "chance", clientClaim: "azp", marketsClientId: "markets", paymentsClientId: "payments", marketMakerClientId: "market-maker" },
      logLevel: "info",
      tradingRules: { orderAmountMax: 100_000, maxOffersPerSide: 10, ordersEnabled: true, userTradesPerDayMax: 300, tenantTradesPerDayMax: 1000 },
      runtimeConfigFile: null,
      runtimeConfigPollMs: 10_000,
      databaseUrl: DATABASE_URL,
      databasePoolMax: 5,
      natsUrl: NATS_URL,
      outboxPollMs: 300,
      streamMaxAgeDays: 30,
      shutdownDelayMs: 5000,
      seedCredits: [],
    });
  });

  it("runs locally with no wait on shutdown, the internal port next to a local identity provider and its settings assumed", () => {
    const config = loadConfig({ APP_ENV: "local" });
    expect(config).toMatchObject({ appEnv: "local", isLocal: true, databaseUrl: null, natsUrl: null, shutdownDelayMs: 0, internalPort: LOCAL_INTERNAL_PORT, tradingRules: DEFAULT_RUNTIME_SETTINGS.tradingRules });
    expect(config.auth).toEqual({
      jwksUrl: "http://localhost:8081/realms/chance/protocol/openid-connect/certs",
      issuer: "http://localhost:8081/realms/chance",
      audience: "chance",
      rolesClaim: "realm_access.roles",
      tenantClaim: "organization",
    });
    expect(config.internalAuth.audience).toBe("chance");
  });

  it.each(["AUTH_JWKS_URL", "AUTH_ISSUER", "AUTH_AUDIENCE", "DATABASE_URL", "NATS_URL"])("requires %s outside a local run", (name) => {
    const { [name as keyof typeof DEPLOYED_ENV]: _left, ...rest } = DEPLOYED_ENV;
    const what = {
      AUTH_JWKS_URL: "the JWKS URL of the identity provider",
      AUTH_ISSUER: "the issuer of the tokens",
      AUTH_AUDIENCE: "the audience of the tokens",
      DATABASE_URL: "the connection string of the service's PostgreSQL database",
      NATS_URL: "the NATS server",
    }[name];
    expect(problemsOf(rest)).toEqual([`${name} is required (${what}); only APP_ENV=local may leave it out`]);
  });

  it("reads every setting", () => {
    const config = loadConfig({
      ...DEPLOYED_ENV,
      APP_ENV: "dev",
      PORT: "9000",
      INTERNAL_PORT: "9001",
      GRPC_PORT: "9002",
      METRICS_PORT: "9003",
      SERVICE_VERSION: "c0ffee",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://tempo:4318",
      LOG_LEVEL: "debug",
      ORDER_AMOUNT_MAX: "500",
      MAX_OFFERS_PER_SIDE: "4",
      ORDERS_ENABLED: "false",
      USER_TRADES_PER_DAY_MAX: "20",
      TENANT_TRADES_PER_DAY_MAX: "1000000",
      RUNTIME_CONFIG_FILE: "/etc/trading/runtime/runtime.env",
      RUNTIME_CONFIG_POLL_MS: "2000",
      DATABASE_POOL_MAX: "12",
      OUTBOX_POLL_MS: "1000",
      STREAM_MAX_AGE_DAYS: "7",
      SHUTDOWN_DELAY_MS: String(MAX_SHUTDOWN_DELAY_MS),
      AUTH_ROLES_CLAIM: "roles",
      AUTH_TENANT_CLAIM: "orgs",
      INTERNAL_AUTH_AUDIENCE: "chance-internal",
      INTERNAL_CLIENT_CLAIM: "client_id",
      MARKETS_CLIENT_ID: "m",
      PAYMENTS_CLIENT_ID: "p",
      MARKET_MAKER_CLIENT_ID: "mm",
    });
    expect(config).toEqual({
      appEnv: "dev",
      isLocal: false,
      version: "c0ffee",
      port: 9000,
      internalPort: 9001,
      grpcPort: 9002,
      metricsPort: 9003,
      tracesEndpoint: "http://tempo:4318",
      auth: { jwksUrl: DEPLOYED_ENV.AUTH_JWKS_URL, issuer: DEPLOYED_ENV.AUTH_ISSUER, audience: "chance", rolesClaim: "roles", tenantClaim: "orgs" },
      internalAuth: { audience: "chance-internal", clientClaim: "client_id", marketsClientId: "m", paymentsClientId: "p", marketMakerClientId: "mm" },
      logLevel: "debug",
      tradingRules: { orderAmountMax: 500, maxOffersPerSide: 4, ordersEnabled: false, userTradesPerDayMax: 20, tenantTradesPerDayMax: 1_000_000 },
      runtimeConfigFile: "/etc/trading/runtime/runtime.env",
      runtimeConfigPollMs: 2000,
      databaseUrl: DATABASE_URL,
      databasePoolMax: 12,
      natsUrl: NATS_URL,
      outboxPollMs: 1000,
      streamMaxAgeDays: 7,
      shutdownDelayMs: MAX_SHUTDOWN_DELAY_MS,
      seedCredits: [],
    });
  });

  it("refuses two services that share a client id", () => {
    expect(problemsOf({ ...DEPLOYED_ENV, PAYMENTS_CLIENT_ID: "markets" })).toEqual(["MARKETS_CLIENT_ID, PAYMENTS_CLIENT_ID and MARKET_MAKER_CLIENT_ID must differ"]);
  });

  it("refuses the metrics on the port of an API", () => {
    const clash = ["PORT, INTERNAL_PORT, GRPC_PORT and METRICS_PORT must differ: the NetworkPolicy admits other callers to each"];
    for (const taken of ["8080", "8081", "8082"]) expect(problemsOf({ ...DEPLOYED_ENV, METRICS_PORT: taken })).toEqual(clash);
    expect(problemsOf({ ...DEPLOYED_ENV, GRPC_PORT: "9464" })).toEqual(clash);
  });

  it("reads GRPC_PORT, 8082 also in a local run, and refuses two APIs on one port", () => {
    expect(loadConfig({ APP_ENV: "local" }).grpcPort).toBe(8082);
    expect(problemsOf({ ...DEPLOYED_ENV, GRPC_PORT: "65536" })).toEqual(["GRPC_PORT must be an integer from 1 to 65535"]);

    const clash = ["PORT, INTERNAL_PORT, GRPC_PORT and METRICS_PORT must differ: the NetworkPolicy admits other callers to each"];
    for (const env of [{ INTERNAL_PORT: "8080" }, { GRPC_PORT: "8080" }, { GRPC_PORT: "8081" }, { PORT: "8082" }]) {
      expect(problemsOf({ ...DEPLOYED_ENV, ...env }), JSON.stringify(env)).toEqual(clash);
    }
  });

  it.each(["not a url", "ftp://id.example.org/keys", "https://user:secret@id.example.org/keys"])("refuses AUTH_JWKS_URL=%s without printing it", (value) => {
    const problems = problemsOf({ ...DEPLOYED_ENV, AUTH_JWKS_URL: value });
    expect(problems).toEqual(["AUTH_JWKS_URL must be a URL starting with http:// or https:// and without a user name or password"]);
    expect(problems.join("")).not.toContain("secret");
  });

  it.each(["tempo:4318", "https://user:secret@tempo:4318"])("refuses OTEL_EXPORTER_OTLP_ENDPOINT=%s without printing it", (value) => {
    expect(problemsOf({ ...DEPLOYED_ENV, OTEL_EXPORTER_OTLP_ENDPOINT: value })).toEqual([
      "OTEL_EXPORTER_OTLP_ENDPOINT must be a URL starting with http:// or https:// and without a user name or password",
    ]);
  });

  it.each(["not a url", "mysql://root@db/trading", "https://db.example.org/trading"])("refuses DATABASE_URL=%s", (value) => {
    expect(problemsOf({ ...DEPLOYED_ENV, DATABASE_URL: value })).toEqual(["DATABASE_URL must be a URL starting with postgres:// or postgresql://"]);
  });

  it("takes a postgresql:// URL, also in a local run", () => {
    expect(loadConfig({ ...DEPLOYED_ENV, DATABASE_URL: "postgresql://u:p@db/trading" }).databaseUrl).toBe("postgresql://u:p@db/trading");
    expect(loadConfig({ APP_ENV: "local", DATABASE_URL }).databaseUrl).toBe(DATABASE_URL);
  });

  it.each(["not a url", "http://nats.example.org:4222", "mysql://root@db/trading"])("refuses NATS_URL=%s", (value) => {
    expect(problemsOf({ ...DEPLOYED_ENV, NATS_URL: value })).toEqual(["NATS_URL must be a URL starting with nats:// or tls://"]);
  });

  it("takes a tls:// URL, and a local run may name a broker too", () => {
    expect(loadConfig({ ...DEPLOYED_ENV, NATS_URL: "tls://nats.example.org:4222" }).natsUrl).toBe("tls://nats.example.org:4222");
    expect(loadConfig({ APP_ENV: "local", NATS_URL }).natsUrl).toBe(NATS_URL);
  });

  it("reads STREAM_MAX_AGE_DAYS from 1 to 365 days and defaults to 30", () => {
    expect(loadConfig(DEPLOYED_ENV).streamMaxAgeDays).toBe(30);
    expect(loadConfig({ ...DEPLOYED_ENV, STREAM_MAX_AGE_DAYS: "365" }).streamMaxAgeDays).toBe(365);
    for (const value of ["0", "366", "a month", "1.5"]) {
      expect(problemsOf({ ...DEPLOYED_ENV, STREAM_MAX_AGE_DAYS: value }), value).toEqual(["STREAM_MAX_AGE_DAYS must be an integer from 1 to 365"]);
    }
  });

  it("ignores blank values", () => {
    expect(loadConfig({ ...DEPLOYED_ENV, PORT: "  ", LOG_LEVEL: "" })).toMatchObject({ port: 8080, logLevel: "info" });
  });

  it("reports all problems at once and never the values", () => {
    const problems = problemsOf({
      ...DEPLOYED_ENV,
      APP_ENV: "Prod!",
      PORT: "0",
      DATABASE_URL: "mysql://root:hunter2@db/trading",
      LOG_LEVEL: "loud",
      ORDERS_ENABLED: "yes",
      MAX_OFFERS_PER_SIDE: "51",
      SHUTDOWN_DELAY_MS: String(MAX_SHUTDOWN_DELAY_MS + 1),
    });
    expect(problems).toEqual([
      "APP_ENV must be lowercase letters, digits and dashes",
      "LOG_LEVEL must be one of: fatal, error, warn, info, debug, trace, silent",
      "MAX_OFFERS_PER_SIDE must be an integer from 1 to 50",
      "ORDERS_ENABLED must be true or false",
      "PORT must be an integer from 1 to 65535",
      "DATABASE_URL must be a URL starting with postgres:// or postgresql://",
      "SHUTDOWN_DELAY_MS must be an integer from 0 to 15000",
    ]);
    expect(problems.join("\n")).not.toMatch(/Prod!|loud|yes|hunter2/);
  });

  it.each([
    ["ORDER_AMOUNT_MAX", ["0", "1000001", "1.5", "lots"], "an integer from 1 to 1000000"],
    ["MAX_OFFERS_PER_SIDE", ["0", "51", "ten"], "an integer from 1 to 50"],
    ["USER_TRADES_PER_DAY_MAX", ["0", "1000001", "2.5"], "an integer from 1 to 1000000"],
    ["TENANT_TRADES_PER_DAY_MAX", ["0", "1000001", "all"], "an integer from 1 to 1000000"],
    ["RUNTIME_CONFIG_POLL_MS", ["999", "3600001", "soon"], "an integer from 1000 to 3600000"],
    ["DATABASE_POOL_MAX", ["0", "51", "many"], "an integer from 1 to 50"],
    ["OUTBOX_POLL_MS", ["49", "60001", "often"], "an integer from 50 to 60000"],
  ])("bounds %s", (name, bad, rule) => {
    for (const value of bad) expect(problemsOf({ ...DEPLOYED_ENV, [name]: value }), value).toEqual([`${name} must be ${rule}`]);
  });

  it.each(["70000", "-1", "80.5", "eighty"])("refuses PORT=%s", (value) => {
    expect(problemsOf({ ...DEPLOYED_ENV, PORT: value })).toEqual(["PORT must be an integer from 1 to 65535"]);
  });

  it("puts every problem into the message of the ConfigError", () => {
    expect(() => loadConfig({ ...DEPLOYED_ENV, PORT: "0", LOG_LEVEL: "loud" })).toThrow(/Invalid configuration:\n- LOG_LEVEL .*\n- PORT /);
  });
});

describe("SECRETS_DIR", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "trading-secrets-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("gives the secrets of its files, the other settings come from the environment", () => {
    const { DATABASE_URL: url, ...others } = DEPLOYED_ENV;
    writeFileSync(join(dir, "DATABASE_URL"), `${url}\n`);

    expect(loadConfig({ ...others, SECRETS_DIR: dir })).toEqual(loadConfig(DEPLOYED_ENV));
  });

  it("puts a file before a variable of the same name", () => {
    writeFileSync(join(dir, "DATABASE_URL"), "postgres://trading:rotated@db:5432/trading");

    expect(loadConfig({ ...DEPLOYED_ENV, SECRETS_DIR: dir }).databaseUrl).toBe("postgres://trading:rotated@db:5432/trading");
  });

  it("is one more problem when it cannot be read, beside all the others", () => {
    const missing = join(dir, "missing");
    expect(problemsOf({ ...DEPLOYED_ENV, SECRETS_DIR: missing, PORT: "0" })).toEqual([
      `SECRETS_DIR: the directory ${missing} cannot be read (ENOENT)`,
      "PORT must be an integer from 1 to 65535",
    ]);
  });

  it("does not show the value of a file that is no valid setting", () => {
    writeFileSync(join(dir, "DATABASE_URL"), "mysql://trading:file-secret@db/trading");

    expect(problemsOf({ ...DEPLOYED_ENV, SECRETS_DIR: dir })).toEqual(["DATABASE_URL must be a URL starting with postgres:// or postgresql://"]);
  });

  it("names what is missing when the Secret is, and its directory therefore empty", () => {
    const { DATABASE_URL: _url, ...others } = DEPLOYED_ENV;
    expect(problemsOf({ ...others, SECRETS_DIR: dir })).toEqual([expect.stringContaining("DATABASE_URL is required")]);
  });
});

describe("SEED_CREDITS", () => {
  const TENANT = "018F3C1E-7A00-7000-8000-0000000000AA";

  it("is read in local mode: each entry names a tenant, a user and the credits", () => {
    const config = loadConfig({ APP_ENV: "local", SEED_CREDITS: ` ${TENANT}/user-1=5000, ,${TENANT}/team/lead = 1000000 ` });
    expect(config.seedCredits).toEqual([
      { tenantId: TENANT.toLowerCase(), userId: "user-1", amount: 5000 },
      { tenantId: TENANT.toLowerCase(), userId: "team/lead", amount: 1_000_000 },
    ]);
  });

  it("is refused outside local mode, with the reason", () => {
    expect(problemsOf({ ...DEPLOYED_ENV, SEED_CREDITS: `${TENANT}/user-1=5` })).toEqual(["SEED_CREDITS is only allowed with APP_ENV=local: test credits are seed data"]);
    expect(loadConfig({ APP_ENV: "local" }).seedCredits).toEqual([]);
  });

  it.each(["user-1=5", `${TENANT}`, `${TENANT}/user-1`, `${TENANT}/=5`, `${TENANT}/user-1=0`, `${TENANT}/user-1=1000001`, `${TENANT}/user-1=1.5`, `${TENANT}/user-1=ten`, `nope/user-1=5`, `/user-1=5`])(
    "names the entry that is wrong: %s",
    (entry) => {
      const problems = problemsOf({ APP_ENV: "local", SEED_CREDITS: `${TENANT}/ok=1,${entry}` });
      expect(problems).toEqual(["SEED_CREDITS entry 2 must be <tenantId>/<userId>=<credits> with a UUID tenant and 1 to 1000000 credits"]);
    },
  );
});

describe("runtime file (ADR-037)", () => {
  const startup = runtimeSettingsOf(loadConfig({ APP_ENV: "local" }));
  const KEYS = "(LOG_LEVEL, ORDER_AMOUNT_MAX, MAX_OFFERS_PER_SIDE, ORDERS_ENABLED, USER_TRADES_PER_DAY_MAX, TENANT_TRADES_PER_DAY_MAX)";

  it("applies the runtime keys, takes the startup value for those it leaves out and reports other keys", () => {
    const { settings, problems } = parseRuntimeFile("# comment\nORDERS_ENABLED=false\nORDER_AMOUNT_MAX=250\nPORT=1\n\nLOG_LEVEL=warn\nUSER_TRADES_PER_DAY_MAX=5000\n", startup);
    expect(settings).toEqual({ logLevel: "warn", tradingRules: { orderAmountMax: 250, maxOffersPerSide: 10, ordersEnabled: false, userTradesPerDayMax: 5000, tenantTradesPerDayMax: 1000 } });
    expect(problems).toEqual([`Line 4: PORT is not a runtime key ${KEYS}`]);
  });

  it("reports a line without a key, lets the last of a repeated key count and reads CRLF files", () => {
    const { settings, problems } = parseRuntimeFile("=5\r\nno equals sign\r\nORDER_AMOUNT_MAX = 5\r\nORDER_AMOUNT_MAX=6\r\n", startup);
    expect(settings.tradingRules.orderAmountMax).toBe(6);
    expect(problems).toEqual([`Line 1: a line without KEY=value is not a runtime key ${KEYS}`, `Line 2: a line without KEY=value is not a runtime key ${KEYS}`]);
  });

  it("keeps the startup value of an invalid key and lets the environment win", () => {
    const { settings, problems } = parseRuntimeFile("ORDER_AMOUNT_MAX=0\nLOG_LEVEL=debug", startup, ["LOG_LEVEL"]);
    expect(settings).toEqual(startup);
    expect(problems).toEqual([
      "LOG_LEVEL is set in the environment, which wins over the runtime file (ADR-037); the file's value is ignored",
      "ORDER_AMOUNT_MAX must be an integer from 1 to 1000000",
    ]);
  });

  it("names the keys the environment sets, and only those with a value", () => {
    expect(runtimeKeysInEnv({ LOG_LEVEL: "warn", ORDERS_ENABLED: " ", PORT: "1" })).toEqual(["LOG_LEVEL"]);
  });

  it("keeps the value in force for an invalid key and goes back to the startup value for a key that is left out", () => {
    const running = { logLevel: "warn", tradingRules: { orderAmountMax: 250, maxOffersPerSide: 4, ordersEnabled: false, userTradesPerDayMax: 7, tenantTradesPerDayMax: 70 } };

    const typos = parseRuntimeFile("ORDERS_ENABLED=flase\nORDER_AMOUNT_MAX=5O\nMAX_OFFERS_PER_SIDE=0\nLOG_LEVEL=loud\nUSER_TRADES_PER_DAY_MAX=0\nTENANT_TRADES_PER_DAY_MAX=1e3x", startup, [], running);

    expect(typos.settings).toEqual(running);
    expect(typos.problems).toHaveLength(6);
    expect(parseRuntimeFile("ORDER_AMOUNT_MAX=300", startup, [], running).settings).toEqual({ ...startup, tradingRules: { ...startup.tradingRules, orderAmountMax: 300 } });
    expect(parseRuntimeFile("", startup, [], running).settings).toEqual(startup);
  });

  it("counts an invalid ORDERS_ENABLED as false at startup, when nothing from the file is running yet, and logs it", () => {
    expect(startup.tradingRules.ordersEnabled).toBe(true);

    const { settings, problems } = parseRuntimeFile("ORDERS_ENABLED=flase\nORDER_AMOUNT_MAX=5O", startup);

    expect(settings).toEqual({ ...startup, tradingRules: { ...startup.tradingRules, ordersEnabled: false } });
    expect(problems).toEqual([
      "ORDER_AMOUNT_MAX must be an integer from 1 to 1000000",
      "ORDERS_ENABLED must be true or false",
      "ORDERS_ENABLED counts as false until the file holds a valid value",
    ]);
  });

  it("keeps the environment's invalid ORDERS_ENABLED a startup problem", () => {
    expect(problemsOf({ ...DEPLOYED_ENV, ORDERS_ENABLED: "flase" })).toEqual(["ORDERS_ENABLED must be true or false"]);
  });
});
