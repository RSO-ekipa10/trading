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

/**
 * Reads settings from one source. A bad value is recorded in `problems` and replaced by the fallback, so that a single
 * start reports every problem at once.
 */
class Settings {
  constructor(
    private readonly source: Source,
    readonly problems: string[],
  ) {}

  /** The trimmed value, or undefined when it is missing or blank. */
  string(name: string): string | undefined {
    return this.source[name]?.trim() || undefined;
  }

  integer(name: string, fallback: number, min: number, max: number): number {
    const raw = this.string(name);
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (Number.isInteger(value) && value >= min && value <= max) return value;
    this.problems.push(`${name} must be an integer from ${min} to ${max}`);
    return fallback;
  }

  oneOf<T extends string>(name: string, allowed: readonly T[], fallback: T): T {
    const raw = this.string(name);
    if (raw === undefined) return fallback;
    const match = allowed.find((candidate) => candidate === raw);
    if (match !== undefined) return match;
    this.problems.push(`${name} must be one of: ${allowed.join(", ")}`);
    return fallback;
  }

  /** `value` when it is an http(s) URL without credentials; null, with a problem, otherwise. Undefined passes as null. */
  httpUrl(name: string, value: string | undefined): string | null {
    if (value === undefined) return null;
    if (URL.canParse(value)) {
      const { protocol, username, password } = new URL(value);
      if ((protocol === "http:" || protocol === "https:") && !username && !password) return value;
    }
    this.problems.push(`${name} must be a URL starting with http:// or https:// and without a user name or password`);
    return null;
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SEED_ENTRY = /^([^/]*)\/(.+)=(.*)$/s;

function parseSeedEntry(entry: string): SeedGrant | undefined {
  const [, tenantId = "", rawUser = "", rawCredits = ""] = SEED_ENTRY.exec(entry) ?? [];
  const userId = rawUser.trim();
  const credits = rawCredits.trim();
  if (!UUID_PATTERN.test(tenantId) || userId === "" || !/^\d+$/.test(credits)) return undefined;
  const amount = Number(credits);
  if (amount < 1 || amount > CREDIT_AMOUNT_MAX) return undefined;
  return { tenantId: tenantId.toLowerCase(), userId, amount };
}

/**
 * Reads SEED_CREDITS, a comma-separated list of `<tenantId>/<userId>=<credits>`, for example
 * `018f3c1e-7a00-7000-8000-0000000000aa/user-1=5000`. Every bad entry is reported by its position.
 */
export function parseSeedCredits(raw: string | undefined, problems: string[]): SeedGrant[] {
  return (raw ?? "").split(",").flatMap((chunk, index) => {
    const entry = chunk.trim();
    if (entry === "") return [];
    const grant = parseSeedEntry(entry);
    if (grant) return [grant];
    problems.push(`SEED_CREDITS entry ${index + 1} must be <tenantId>/<userId>=<credits> with a UUID tenant and 1 to ${CREDIT_AMOUNT_MAX} credits`);
    return [];
  });
}

/** Outside a local run every token setting must be given; a local run falls back to the identity provider next door. */
function readAuth(settings: Settings, isLocal: boolean): AuthConfig {
  const need = (name: string, what: string, fallback: string): string => {
    const value = settings.string(name);
    if (value === undefined && !isLocal) settings.problems.push(`${name} is required (${what}); only APP_ENV=local may leave it out`);
    return value ?? fallback;
  };
  const jwksUrl = need("AUTH_JWKS_URL", "the JWKS URL of the identity provider", LOCAL_AUTH.jwksUrl);
  return {
    jwksUrl: settings.httpUrl("AUTH_JWKS_URL", jwksUrl) ?? LOCAL_AUTH.jwksUrl,
    issuer: need("AUTH_ISSUER", "the issuer of the tokens", LOCAL_AUTH.issuer),
    audience: need("AUTH_AUDIENCE", "the audience of the tokens", LOCAL_AUTH.audience),
  };
}

function readInternalAuth(settings: Settings, publicAudience: string): InternalAuthConfig {
  const internal: InternalAuthConfig = {
    audience: settings.string("INTERNAL_AUTH_AUDIENCE") ?? publicAudience,
    clientClaim: settings.string("INTERNAL_CLIENT_CLAIM") ?? "azp",
    marketsClientId: settings.string("MARKETS_CLIENT_ID") ?? "markets",
    paymentsClientId: settings.string("PAYMENTS_CLIENT_ID") ?? "payments",
    marketMakerClientId: settings.string("MARKET_MAKER_CLIENT_ID") ?? "market-maker",
  };
  const ids = new Set([internal.marketsClientId, internal.paymentsClientId, internal.marketMakerClientId]);
  if (ids.size < 3) settings.problems.push("MARKETS_CLIENT_ID, PAYMENTS_CLIENT_ID and MARKET_MAKER_CLIENT_ID must differ");
  return internal;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const problems: string[] = [];
  const settings = new Settings(env, problems);

  const appEnv = settings.string("APP_ENV") ?? "production";
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(appEnv)) problems.push("APP_ENV must be lowercase letters, digits and dashes");
  const isLocal = appEnv === "local";

  const seedCredits = parseSeedCredits(settings.string("SEED_CREDITS"), problems);
  if (seedCredits.length > 0 && !isLocal) problems.push("SEED_CREDITS is only allowed with APP_ENV=local: test credits are seed data");

  const auth = readAuth(settings, isLocal);
  const internalAuth = readInternalAuth(settings, auth.audience);

  const port = settings.integer("PORT", 8080, 1, 65535);
  // The cluster uses 8081; a local run takes 8091 because its identity provider already listens on 8081.
  const internalPort = settings.integer("INTERNAL_PORT", isLocal ? LOCAL_INTERNAL_PORT : 8081, 1, 65535);
  if (port === internalPort) problems.push("PORT and INTERNAL_PORT must differ: the NetworkPolicy admits other callers to each");

  const logLevel = settings.oneOf("LOG_LEVEL", LOG_LEVELS, "info");
  // Nobody routes traffic to a local run, so it has nothing to drain.
  const shutdownDelayMs = settings.integer("SHUTDOWN_DELAY_MS", isLocal ? 0 : 5000, 0, MAX_SHUTDOWN_DELAY_MS);

  if (problems.length > 0) throw new ConfigError(problems);
  return { appEnv, isLocal, port, internalPort, auth, internalAuth, logLevel, shutdownDelayMs, seedCredits: isLocal ? seedCredits : [] };
}
