import { CREDIT_AMOUNT_MAX } from "./domain/units.js";

// Settings are read once at startup. A bad value stops the start with a message that names every problem; the values
// themselves are never printed.

export const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;

/** Where the identity provider's tokens are fetched from and what they must say. */
export interface AuthConfig {
  jwksUrl: string;
  issuer: string;
  audience: string;
}

/**
 * The internal port takes tokens of the same issuer and keys, for an audience of its own. The client id claim names the
 * calling service, and each endpoint admits one of them.
 */
export interface InternalAuthConfig {
  audience: string;
  /** The claim with the client id of a client-credentials token; Keycloak calls it "azp". */
  clientClaim: string;
  marketsClientId: string;
  paymentsClientId: string;
  marketMakerClientId: string;
}

/** One entry of SEED_CREDITS: test credits that a local run grants to a user at startup. */
export interface SeedGrant {
  tenantId: string;
  userId: string;
  /** Whole credits. */
  amount: number;
}

export interface Config {
  /** "local" runs with the defaults; any other value (default "production") is a deployed environment. */
  appEnv: string;
  isLocal: boolean;
  /** The public API and the health probes. */
  port: number;
  /** The internal API for services, which the NetworkPolicy admits to a few callers only. */
  internalPort: number;
  auth: AuthConfig;
  internalAuth: InternalAuthConfig;
  logLevel: string;
  /** Drain time after SIGTERM, see src/shutdown.ts. */
  shutdownDelayMs: number;
  /** Local runs only; empty everywhere else. */
  seedCredits: SeedGrant[];
}

/** With the 10 seconds a close may take, the longest delay still ends inside the chart's 30 second grace period. */
export const MAX_SHUTDOWN_DELAY_MS = 15_000;

/** The internal port of a local run, next to a local identity provider that listens on 8081. */
export const LOCAL_INTERNAL_PORT = 8091;

// What a local run assumes about the identity provider on port 8081 of the developer's machine. Tokens are verified
// in every environment.
const LOCAL_AUTH: AuthConfig = {
  jwksUrl: "http://localhost:8081/realms/chance/protocol/openid-connect/certs",
  issuer: "http://localhost:8081/realms/chance",
  audience: "chance",
};

export class ConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid configuration:\n- ${problems.join("\n- ")}`);
    this.name = "ConfigError";
  }
}

type Source = Readonly<Record<string, string | undefined>>;

/** Readers of one source of settings; each records its problem and returns the fallback, so all problems are reported. */
function readerOf(source: Source, problems: string[]) {
  const text = (name: string): string | undefined => {
    const value = source[name]?.trim();
    return value ? value : undefined;
  };
  const integer = (name: string, fallback: number, min: number, max: number): number => {
    const raw = text(name);
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
      problems.push(`${name} must be an integer from ${min} to ${max}`);
      return fallback;
    }
    return value;
  };
  const choice = <T extends string>(name: string, allowed: readonly T[], fallback: T): T => {
    const raw = text(name);
    if (raw === undefined) return fallback;
    if ((allowed as readonly string[]).includes(raw)) return raw as T;
    problems.push(`${name} must be one of: ${allowed.join(", ")}`);
    return fallback;
  };
  const httpUrl = (name: string, value: string | undefined): string | null => {
    if (value === undefined) return null;
    try {
      const parsed = new URL(value);
      if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.username === "" && parsed.password === "") return value;
    } catch {
      // Reported below.
    }
    problems.push(`${name} must be a URL starting with http:// or https:// and without a user name or password`);
    return null;
  };
  return { text, integer, choice, httpUrl };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Reads SEED_CREDITS, a comma-separated list of `<tenantId>/<userId>=<credits>`, for example
 * `018f3c1e-7a00-7000-8000-0000000000aa/user-1=5000`. Every bad entry is reported by its position.
 */
export function parseSeedCredits(raw: string | undefined, problems: string[]): SeedGrant[] {
  const grants: SeedGrant[] = [];
  const entries = (raw ?? "").split(",");
  for (const [position, entry] of entries.entries()) {
    const text = entry.trim();
    if (text === "") continue;
    const slash = text.indexOf("/");
    const equals = text.lastIndexOf("=");
    const tenantId = text.slice(0, Math.max(slash, 0));
    const userId = text.slice(slash + 1, Math.max(equals, 0)).trim();
    const credits = text.slice(equals + 1).trim();
    const amount = /^\d+$/.test(credits) ? Number(credits) : Number.NaN;
    const valid = slash > 0 && equals > slash + 1 && userId !== "" && UUID_PATTERN.test(tenantId) && amount >= 1 && amount <= CREDIT_AMOUNT_MAX;
    if (valid) grants.push({ tenantId: tenantId.toLowerCase(), userId, amount });
    else problems.push(`SEED_CREDITS entry ${position + 1} must be <tenantId>/<userId>=<credits> with a UUID tenant and 1 to ${CREDIT_AMOUNT_MAX} credits`);
  }
  return grants;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const problems: string[] = [];
  const read = readerOf(env, problems);

  const appEnv = read.text("APP_ENV") ?? "production";
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(appEnv)) problems.push("APP_ENV must be lowercase letters, digits and dashes");
  const isLocal = appEnv === "local";

  const seedCredits = parseSeedCredits(read.text("SEED_CREDITS"), problems);
  if (!isLocal && seedCredits.length > 0) problems.push("SEED_CREDITS is only allowed with APP_ENV=local: test credits are seed data");

  // Outside a local run every token setting must be given; a local run falls back to the identity provider next door.
  const required = (name: string, hint: string, local: string): string => {
    const value = read.text(name);
    if (value === undefined && !isLocal) problems.push(`${name} is required (${hint}); only APP_ENV=local may leave it out`);
    return value ?? local;
  };
  const auth: AuthConfig = {
    jwksUrl: read.httpUrl("AUTH_JWKS_URL", required("AUTH_JWKS_URL", "the JWKS URL of the identity provider", LOCAL_AUTH.jwksUrl)) ?? LOCAL_AUTH.jwksUrl,
    issuer: required("AUTH_ISSUER", "the issuer of the tokens", LOCAL_AUTH.issuer),
    audience: required("AUTH_AUDIENCE", "the audience of the tokens", LOCAL_AUTH.audience),
  };
  const internalAuth: InternalAuthConfig = {
    audience: read.text("INTERNAL_AUTH_AUDIENCE") ?? auth.audience,
    clientClaim: read.text("INTERNAL_CLIENT_CLAIM") ?? "azp",
    marketsClientId: read.text("MARKETS_CLIENT_ID") ?? "markets",
    paymentsClientId: read.text("PAYMENTS_CLIENT_ID") ?? "payments",
    marketMakerClientId: read.text("MARKET_MAKER_CLIENT_ID") ?? "market-maker",
  };
  const clientIds = [internalAuth.marketsClientId, internalAuth.paymentsClientId, internalAuth.marketMakerClientId];
  if (new Set(clientIds).size < clientIds.length) problems.push("MARKETS_CLIENT_ID, PAYMENTS_CLIENT_ID and MARKET_MAKER_CLIENT_ID must differ");

  const port = read.integer("PORT", 8080, 1, 65535);
  // 8081 in the cluster. A local run uses 8091, because the identity provider there has 8081.
  const internalPort = read.integer("INTERNAL_PORT", isLocal ? LOCAL_INTERNAL_PORT : 8081, 1, 65535);
  if (port === internalPort) problems.push("PORT and INTERNAL_PORT must differ: the NetworkPolicy admits other callers to each");

  const config: Config = {
    appEnv,
    isLocal,
    port,
    internalPort,
    auth,
    internalAuth,
    logLevel: read.choice("LOG_LEVEL", LOG_LEVELS, "info"),
    // Nobody routes traffic to a local run, so it does not wait.
    shutdownDelayMs: read.integer("SHUTDOWN_DELAY_MS", isLocal ? 0 : 5000, 0, MAX_SHUTDOWN_DELAY_MS),
    seedCredits: isLocal ? seedCredits : [],
  };
  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}
