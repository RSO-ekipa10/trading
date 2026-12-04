import { describe, expect, it } from "vitest";
import { ConfigError, MAX_SHUTDOWN_DELAY_MS, loadConfig } from "../src/config.js";

function problemsOf(env: NodeJS.ProcessEnv): string[] {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return [...error.problems];
    throw error;
  }
  return [];
}

describe("loadConfig", () => {
  it("starts with nothing set as a production run: port 8080, info logs, five seconds of drain", () => {
    expect(loadConfig({})).toEqual({ appEnv: "production", isLocal: false, port: 8080, logLevel: "info", shutdownDelayMs: 5000, seedCredits: [] });
  });

  it("runs locally with no wait on shutdown", () => {
    expect(loadConfig({ APP_ENV: "local" })).toMatchObject({ appEnv: "local", isLocal: true, shutdownDelayMs: 0 });
  });

  it("reads every setting", () => {
    expect(loadConfig({ APP_ENV: "dev", PORT: "9000", LOG_LEVEL: "debug", SHUTDOWN_DELAY_MS: String(MAX_SHUTDOWN_DELAY_MS) })).toEqual({
      appEnv: "dev",
      isLocal: false,
      port: 9000,
      logLevel: "debug",
      shutdownDelayMs: MAX_SHUTDOWN_DELAY_MS,
      seedCredits: [],
    });
  });

  it("ignores blank values", () => {
    expect(loadConfig({ PORT: "  ", LOG_LEVEL: "" })).toMatchObject({ port: 8080, logLevel: "info" });
  });

  it("reports all problems at once and never the values", () => {
    const problems = problemsOf({ APP_ENV: "Prod!", PORT: "0", LOG_LEVEL: "loud", SHUTDOWN_DELAY_MS: String(MAX_SHUTDOWN_DELAY_MS + 1) });
    expect(problems).toEqual([
      "APP_ENV must be lowercase letters, digits and dashes",
      "PORT must be an integer from 1 to 65535",
      "LOG_LEVEL must be one of: fatal, error, warn, info, debug, trace, silent",
      "SHUTDOWN_DELAY_MS must be an integer from 0 to 15000",
    ]);
    expect(problems.join("\n")).not.toMatch(/Prod!|loud/);
  });

  it.each(["70000", "-1", "80.5", "eighty"])("refuses PORT=%s", (value) => {
    expect(problemsOf({ PORT: value })).toEqual(["PORT must be an integer from 1 to 65535"]);
  });

  it("puts every problem into the message of the ConfigError", () => {
    expect(() => loadConfig({ PORT: "0", LOG_LEVEL: "loud" })).toThrow(/Invalid configuration:\n- PORT .*\n- LOG_LEVEL /);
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
    expect(problemsOf({ SEED_CREDITS: `${TENANT}/user-1=5` })).toEqual(["SEED_CREDITS is only allowed with APP_ENV=local: test credits are seed data"]);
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
