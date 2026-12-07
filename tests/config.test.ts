import { describe, expect, it } from "vitest";
import { ConfigError, LOCAL_INTERNAL_PORT, MAX_SHUTDOWN_DELAY_MS, loadConfig } from "../src/config.js";

function problemsOf(env: NodeJS.ProcessEnv): string[] {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return [...error.problems];
    throw error;
  }
  return [];
}

/** The settings a deployed run must give. */
const AUTH_ENV = {
  AUTH_JWKS_URL: "https://id.example.org/realms/chance/protocol/openid-connect/certs",
  AUTH_ISSUER: "https://id.example.org/realms/chance",
  AUTH_AUDIENCE: "chance",
};

describe("loadConfig", () => {
  it("starts a deployed run with the token settings and the defaults for the rest", () => {
    expect(loadConfig(AUTH_ENV)).toEqual({
      appEnv: "production",
      isLocal: false,
      port: 8080,
      internalPort: 8081,
      auth: { jwksUrl: AUTH_ENV.AUTH_JWKS_URL, issuer: AUTH_ENV.AUTH_ISSUER, audience: "chance" },
      internalAuth: { audience: "chance", clientClaim: "azp", marketsClientId: "markets", paymentsClientId: "payments", marketMakerClientId: "market-maker" },
      logLevel: "info",
      shutdownDelayMs: 5000,
      seedCredits: [],
    });
  });

  it("runs locally with no wait on shutdown, the internal port next to a local identity provider and its settings assumed", () => {
    const config = loadConfig({ APP_ENV: "local" });
    expect(config).toMatchObject({ appEnv: "local", isLocal: true, shutdownDelayMs: 0, internalPort: LOCAL_INTERNAL_PORT });
    expect(config.auth).toEqual({
      jwksUrl: "http://localhost:8081/realms/chance/protocol/openid-connect/certs",
      issuer: "http://localhost:8081/realms/chance",
      audience: "chance",
    });
    expect(config.internalAuth.audience).toBe("chance");
  });

  it.each(["AUTH_JWKS_URL", "AUTH_ISSUER", "AUTH_AUDIENCE"])("requires %s outside a local run", (name) => {
    const { [name as keyof typeof AUTH_ENV]: _left, ...rest } = AUTH_ENV;
    expect(problemsOf(rest)).toEqual([`${name} is required (${{ AUTH_JWKS_URL: "the JWKS URL of the identity provider", AUTH_ISSUER: "the issuer of the tokens", AUTH_AUDIENCE: "the audience of the tokens" }[name]}); only APP_ENV=local may leave it out`]);
  });

  it("reads every setting", () => {
    const config = loadConfig({
      ...AUTH_ENV,
      APP_ENV: "dev",
      PORT: "9000",
      INTERNAL_PORT: "9001",
      LOG_LEVEL: "debug",
      SHUTDOWN_DELAY_MS: String(MAX_SHUTDOWN_DELAY_MS),
      INTERNAL_AUTH_AUDIENCE: "chance-internal",
      INTERNAL_CLIENT_CLAIM: "client_id",
      MARKETS_CLIENT_ID: "m",
      PAYMENTS_CLIENT_ID: "p",
      MARKET_MAKER_CLIENT_ID: "mm",
    });
    expect(config).toEqual({
      appEnv: "dev",
      isLocal: false,
      port: 9000,
      internalPort: 9001,
      auth: { jwksUrl: AUTH_ENV.AUTH_JWKS_URL, issuer: AUTH_ENV.AUTH_ISSUER, audience: "chance" },
      internalAuth: { audience: "chance-internal", clientClaim: "client_id", marketsClientId: "m", paymentsClientId: "p", marketMakerClientId: "mm" },
      logLevel: "debug",
      shutdownDelayMs: MAX_SHUTDOWN_DELAY_MS,
      seedCredits: [],
    });
  });

  it("refuses two services that share a client id, and ports that coincide", () => {
    expect(problemsOf({ ...AUTH_ENV, PAYMENTS_CLIENT_ID: "markets" })).toEqual(["MARKETS_CLIENT_ID, PAYMENTS_CLIENT_ID and MARKET_MAKER_CLIENT_ID must differ"]);
    expect(problemsOf({ ...AUTH_ENV, INTERNAL_PORT: "8080" })).toEqual(["PORT and INTERNAL_PORT must differ: the NetworkPolicy admits other callers to each"]);
  });

  it.each(["not a url", "ftp://id.example.org/keys", "https://user:secret@id.example.org/keys"])("refuses AUTH_JWKS_URL=%s without printing it", (value) => {
    const problems = problemsOf({ ...AUTH_ENV, AUTH_JWKS_URL: value });
    expect(problems).toEqual(["AUTH_JWKS_URL must be a URL starting with http:// or https:// and without a user name or password"]);
    expect(problems.join("")).not.toContain("secret");
  });

  it("ignores blank values", () => {
    expect(loadConfig({ ...AUTH_ENV, PORT: "  ", LOG_LEVEL: "" })).toMatchObject({ port: 8080, logLevel: "info" });
  });

  it("reports all problems at once and never the values", () => {
    const problems = problemsOf({ ...AUTH_ENV, APP_ENV: "Prod!", PORT: "0", LOG_LEVEL: "loud", SHUTDOWN_DELAY_MS: String(MAX_SHUTDOWN_DELAY_MS + 1) });
    expect(problems).toEqual([
      "APP_ENV must be lowercase letters, digits and dashes",
      "PORT must be an integer from 1 to 65535",
      "LOG_LEVEL must be one of: fatal, error, warn, info, debug, trace, silent",
      "SHUTDOWN_DELAY_MS must be an integer from 0 to 15000",
    ]);
    expect(problems.join("\n")).not.toMatch(/Prod!|loud/);
  });

  it.each(["70000", "-1", "80.5", "eighty"])("refuses PORT=%s", (value) => {
    expect(problemsOf({ ...AUTH_ENV, PORT: value })).toEqual(["PORT must be an integer from 1 to 65535"]);
  });

  it("puts every problem into the message of the ConfigError", () => {
    expect(() => loadConfig({ ...AUTH_ENV, PORT: "0", LOG_LEVEL: "loud" })).toThrow(/Invalid configuration:\n- PORT .*\n- LOG_LEVEL /);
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
    expect(problemsOf({ ...AUTH_ENV, SEED_CREDITS: `${TENANT}/user-1=5` })).toEqual(["SEED_CREDITS is only allowed with APP_ENV=local: test credits are seed data"]);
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
