import { STREAM_AGE_DAYS } from "./adapters/retention.js";
import { MAX_OFFERS_PER_SIDE_LIMIT } from "./domain/order-book.js";
import { CREDIT_AMOUNT_MAX } from "./domain/units.js";
import { SecretFilesError, withSecretFiles } from "./secret-files.js";
import type { TradingRules } from "./usecases/ports.js";

// Settings are read once at startup, from the environment and, for the secrets, from the files of SECRETS_DIR, which a
// local run does without. A bad value stops the start with a message that names every problem; the values
// themselves are never printed. The runtime keys (RUNTIME_KEYS) are the exception to "once": their startup value comes
// from here, and the watcher of RUNTIME_CONFIG_FILE (src/adapters/runtime-config.ts) re-applies them while the service
// runs (ADR-037). Precedence, lowest first: defaults, the file, the environment.

export const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;

/** The keys the runtime file may set; any other key in it is reported and ignored. */
export const RUNTIME_KEYS = ["LOG_LEVEL", "ORDER_AMOUNT_MAX", "MAX_OFFERS_PER_SIDE", "ORDERS_ENABLED", "USER_TRADES_PER_DAY_MAX", "TENANT_TRADES_PER_DAY_MAX"] as const;

/** The highest limit of trades per day that the settings accept; a load test needs far more than a normal day. */
export const TRADES_PER_DAY_LIMIT = 1_000_000;

/** The settings that may change while the service runs. */
export interface RuntimeSettings {
  logLevel: string;
  tradingRules: TradingRules;
}

export const DEFAULT_RUNTIME_SETTINGS: RuntimeSettings = {
  logLevel: "info",
  tradingRules: { orderAmountMax: 100_000, maxOffersPerSide: 10, ordersEnabled: true, userTradesPerDayMax: 300, tenantTradesPerDayMax: 1000 },
};

/** Where the identity provider's tokens are fetched from and what they must say. */
export interface AuthConfig {
  jwksUrl: string;
  issuer: string;
  audience: string;
  /** Dot path of the realm roles; only `platform-admin` is read from it. */
  rolesClaim: string;
  /** Dot path of the organizations, an object keyed by alias; the alias is the tenant and its `groups` give the role. */
  tenantClaim: string;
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
  /** The running version, set by the image (its commit); "unknown" without one. */
  version: string;
  /** The public API and the health probes. */
  port: number;
  /** The internal API for services, which the NetworkPolicy admits to a few callers only. */
  internalPort: number;
  /** The gRPC debit of payments (contracts/trading-debit.proto). */
  grpcPort: number;
  /** Where GET /metrics listens; no API is served there, and no API port serves it. */
  metricsPort: number;
  /** Where the traces go (OTLP over HTTP); null sends none. */
  tracesEndpoint: string | null;
  auth: AuthConfig;
  internalAuth: InternalAuthConfig;
  /** Startup value of a runtime key, as are the trading rules. */
  logLevel: string;
  tradingRules: TradingRules;
  /** The watched file of the runtime keys; null reads none. */
  runtimeConfigFile: string | null;
  runtimeConfigPollMs: number;
  /** Connection string of the service's PostgreSQL database; null keeps everything in memory (local runs only). */
  databaseUrl: string | null;
  /** Most connections the pool opens. */
  databasePoolMax: number;
  /** The NATS server; null runs without a broker (local runs only): events are logged and the internal port takes the consumed ones. */
  natsUrl: string | null;
  /** Wait between polls of the outbox while it is empty. */
  outboxPollMs: number;
  /**
   * How long the TRADING stream keeps a message, 1 to 365 days. main.ts turns it into the one number the publisher
   * (the stream's max age) and the relay (its purges) share.
   */
  streamMaxAgeDays: number;
  /** Drain time after SIGTERM, see src/shutdown.ts. */
  shutdownDelayMs: number;
  /** Local runs only; empty everywhere else. */
  seedCredits: SeedGrant[];
}

/** With the 10 seconds a close may take, the longest delay still ends inside the chart's 30 second grace period. */
export const MAX_SHUTDOWN_DELAY_MS = 15_000;

/** The internal port of a local run, next to a local identity provider that listens on 8081. */
export const LOCAL_INTERNAL_PORT = 8091;

/** Where Keycloak puts the realm roles and the organizations in a token. */
const DEFAULT_ROLES_CLAIM = "realm_access.roles";
const DEFAULT_TENANT_CLAIM = "organization";

// What a local run assumes about the identity provider on port 8081 of the developer's machine. Tokens are verified
// in every environment.
const LOCAL_AUTH: Omit<AuthConfig, "rolesClaim" | "tenantClaim"> = {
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

  // `fallback` stands in for a missing value, `whenInvalid` for a value that fails its check. The two differ only for
  // the runtime file, where a typo has to keep what is running.
  integer(name: string, fallback: number, min: number, max: number, whenInvalid = fallback): number {
    const raw = this.string(name);
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (Number.isInteger(value) && value >= min && value <= max) return value;
    this.problems.push(`${name} must be an integer from ${min} to ${max}`);
    return whenInvalid;
  }

  flag(name: string, fallback: boolean, whenInvalid = fallback): boolean {
    const raw = this.string(name);
    if (raw === undefined) return fallback;
    if (raw === "true" || raw === "false") return raw === "true";
    this.problems.push(`${name} must be true or false`);
    return whenInvalid;
  }

  oneOf<T extends string>(name: string, allowed: readonly T[], fallback: T, whenInvalid = fallback): T {
    const raw = this.string(name);
    if (raw === undefined) return fallback;
    const match = allowed.find((candidate) => candidate === raw);
    if (match !== undefined) return match;
    this.problems.push(`${name} must be one of: ${allowed.join(", ")}`);
    return whenInvalid;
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

  /** `value` when it is a postgres:// URL, whose login is part of it; null, with a problem, otherwise. Undefined passes as null. */
  postgresUrl(name: string, value: string | undefined): string | null {
    if (value === undefined) return null;
    if (URL.canParse(value) && ["postgres:", "postgresql:"].includes(new URL(value).protocol)) return value;
    this.problems.push(`${name} must be a URL starting with postgres:// or postgresql://`);
    return null;
  }

  /** `value` when it is a nats:// or tls:// URL; null, with a problem, otherwise. Undefined passes as null. */
  natsUrl(name: string, value: string | undefined): string | null {
    if (value === undefined) return null;
    if (URL.canParse(value) && ["nats:", "tls:"].includes(new URL(value).protocol)) return value;
    this.problems.push(`${name} must be a URL starting with nats:// or tls://`);
    return null;
  }
}

/**
 * The runtime keys on top of `startup`, which stands in for a key that is not set. A key that is set but invalid takes
 * its value from `inForce`, the settings now running, so a typo never undoes an override. With `inForce` null nothing
 * is running yet: a key falls back to `startup`, except ORDERS_ENABLED, which then counts as false so that a typo
 * never lifts a pause after a restart.
 */
function readRuntime(settings: Settings, startup: RuntimeSettings, inForce: RuntimeSettings | null = startup): RuntimeSettings {
  const [from, now] = [startup.tradingRules, (inForce ?? startup).tradingRules];
  const ordersEnabled = (): boolean => {
    const problemsBefore = settings.problems.length;
    const value = settings.flag("ORDERS_ENABLED", from.ordersEnabled, inForce === null ? false : now.ordersEnabled);
    if (inForce === null && settings.problems.length > problemsBefore) settings.problems.push("ORDERS_ENABLED counts as false until the file holds a valid value");
    return value;
  };
  return {
    logLevel: settings.oneOf("LOG_LEVEL", LOG_LEVELS, startup.logLevel, (inForce ?? startup).logLevel),
    tradingRules: {
      orderAmountMax: settings.integer("ORDER_AMOUNT_MAX", from.orderAmountMax, 1, CREDIT_AMOUNT_MAX, now.orderAmountMax),
      maxOffersPerSide: settings.integer("MAX_OFFERS_PER_SIDE", from.maxOffersPerSide, 1, MAX_OFFERS_PER_SIDE_LIMIT, now.maxOffersPerSide),
      ordersEnabled: ordersEnabled(),
      userTradesPerDayMax: settings.integer("USER_TRADES_PER_DAY_MAX", from.userTradesPerDayMax, 1, TRADES_PER_DAY_LIMIT, now.userTradesPerDayMax),
      tenantTradesPerDayMax: settings.integer("TENANT_TRADES_PER_DAY_MAX", from.tenantTradesPerDayMax, 1, TRADES_PER_DAY_LIMIT, now.tenantTradesPerDayMax),
    },
  };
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
    rolesClaim: settings.string("AUTH_ROLES_CLAIM") ?? DEFAULT_ROLES_CLAIM,
    tenantClaim: settings.string("AUTH_TENANT_CLAIM") ?? DEFAULT_TENANT_CLAIM,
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
  let source = env;
  try {
    source = withSecretFiles(env);
  } catch (error) {
    if (!(error instanceof SecretFilesError)) throw error;
    problems.push(error.message);
  }
  const settings = new Settings(source, problems);

  const appEnv = settings.string("APP_ENV") ?? "production";
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(appEnv)) problems.push("APP_ENV must be lowercase letters, digits and dashes");
  const isLocal = appEnv === "local";

  const runtime = readRuntime(settings, DEFAULT_RUNTIME_SETTINGS);

  const auth = readAuth(settings, isLocal);
  const internalAuth = readInternalAuth(settings, auth.audience);

  const port = settings.integer("PORT", 8080, 1, 65535);
  // The cluster uses 8081; a local run takes 8091 because its identity provider already listens on 8081.
  const internalPort = settings.integer("INTERNAL_PORT", isLocal ? LOCAL_INTERNAL_PORT : 8081, 1, 65535);
  const grpcPort = settings.integer("GRPC_PORT", 8082, 1, 65535);
  const metricsPort = settings.integer("METRICS_PORT", 9464, 1, 65535);
  if (new Set([port, internalPort, grpcPort, metricsPort]).size < 4) {
    problems.push("PORT, INTERNAL_PORT, GRPC_PORT and METRICS_PORT must differ: the NetworkPolicy admits other callers to each");
  }

  const tracesEndpoint = settings.httpUrl("OTEL_EXPORTER_OTLP_ENDPOINT", settings.string("OTEL_EXPORTER_OTLP_ENDPOINT"));

  // The connection string carries the password, so it is required in every deployed run and never printed.
  const rawDatabaseUrl = settings.string("DATABASE_URL");
  if (rawDatabaseUrl === undefined && !isLocal) problems.push("DATABASE_URL is required (the connection string of the service's PostgreSQL database); only APP_ENV=local may leave it out");
  const databaseUrl = settings.postgresUrl("DATABASE_URL", rawDatabaseUrl);
  const databasePoolMax = settings.integer("DATABASE_POOL_MAX", 5, 1, 50);

  const rawNatsUrl = settings.string("NATS_URL");
  if (rawNatsUrl === undefined && !isLocal) problems.push("NATS_URL is required (the NATS server); only APP_ENV=local may leave it out");
  const natsUrl = settings.natsUrl("NATS_URL", rawNatsUrl);
  const outboxPollMs = settings.integer("OUTBOX_POLL_MS", 300, 50, 60_000);
  const streamMaxAgeDays = settings.integer("STREAM_MAX_AGE_DAYS", STREAM_AGE_DAYS.default, STREAM_AGE_DAYS.min, STREAM_AGE_DAYS.max);

  const seedCredits = parseSeedCredits(settings.string("SEED_CREDITS"), problems);
  if (seedCredits.length > 0 && !isLocal) problems.push("SEED_CREDITS is only allowed with APP_ENV=local: test credits are seed data");

  const runtimeConfigPollMs = settings.integer("RUNTIME_CONFIG_POLL_MS", 10_000, 1000, 3_600_000);
  // Nobody routes traffic to a local run, so it has nothing to drain.
  const shutdownDelayMs = settings.integer("SHUTDOWN_DELAY_MS", isLocal ? 0 : 5000, 0, MAX_SHUTDOWN_DELAY_MS);

  if (problems.length > 0) throw new ConfigError(problems);
  return {
    appEnv,
    isLocal,
    version: settings.string("SERVICE_VERSION") ?? "unknown",
    port,
    internalPort,
    grpcPort,
    metricsPort,
    tracesEndpoint,
    auth,
    internalAuth,
    logLevel: runtime.logLevel,
    tradingRules: runtime.tradingRules,
    runtimeConfigFile: settings.string("RUNTIME_CONFIG_FILE") ?? null,
    runtimeConfigPollMs,
    databaseUrl,
    databasePoolMax,
    natsUrl,
    outboxPollMs,
    streamMaxAgeDays,
    shutdownDelayMs,
    seedCredits: isLocal ? seedCredits : [],
  };
}

/** The startup values of the runtime keys, which the file's keys fall back to. */
export function runtimeSettingsOf(config: Config): RuntimeSettings {
  return { logLevel: config.logLevel, tradingRules: { ...config.tradingRules } };
}

/** The runtime keys that the environment sets; they win over the file (ADR-037). */
export function runtimeKeysInEnv(env: NodeJS.ProcessEnv): string[] {
  return RUNTIME_KEYS.filter((key) => (env[key] ?? "").trim() !== "");
}

interface RuntimeFileResult {
  settings: RuntimeSettings;
  /** Unknown keys, keys the environment overrides and invalid values; the watcher logs them. */
  problems: string[];
}

/** The last value of each runtime key in the file's `KEY=value` lines; blank and `#` lines are skipped. */
function runtimeFileValues(content: string, problems: string[]): Map<string, string> {
  const values = new Map<string, string>();
  content.split(/\r?\n/).forEach((rawLine, index) => {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) return;
    const equals = line.indexOf("=");
    const key = equals > 0 ? line.slice(0, equals).trim() : "";
    if ((RUNTIME_KEYS as readonly string[]).includes(key)) {
      values.set(key, line.slice(equals + 1).trim());
    } else {
      problems.push(`Line ${index + 1}: ${key || "a line without KEY=value"} is not a runtime key (${RUNTIME_KEYS.join(", ")})`);
    }
  });
  return values;
}

/**
 * Reads the runtime file. A key the file leaves out takes its `startup` value, so deleting a line undoes an override.
 * A key with an invalid value keeps the one in `inForce`: a typo such as ORDERS_ENABLED=flase must not lift a pause.
 * Without `inForce` (the first read, nothing running from the file yet) such a key takes its `startup` value, and
 * ORDERS_ENABLED takes false. A key in `setInEnv` keeps its environment value (ADR-037). Never throws: a running
 * service keeps working with what it has.
 */
export function parseRuntimeFile(content: string, startup: RuntimeSettings, setInEnv: readonly string[] = [], inForce: RuntimeSettings | null = null): RuntimeFileResult {
  const problems: string[] = [];
  const values = runtimeFileValues(content, problems);
  for (const key of setInEnv) {
    if (values.delete(key)) problems.push(`${key} is set in the environment, which wins over the runtime file (ADR-037); the file's value is ignored`);
  }
  const settings = readRuntime(new Settings(Object.fromEntries(values), problems), startup, inForce);
  return { settings, problems };
}
