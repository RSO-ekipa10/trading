import { CREDIT_AMOUNT_MAX } from "./domain/units.js";

// Settings are read once at startup. A bad value stops the start with a message that names every problem; the values
// themselves are never printed.

export const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;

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
  logLevel: string;
  /** Drain time after SIGTERM, see src/shutdown.ts. */
  shutdownDelayMs: number;
  /** Local runs only; empty everywhere else. */
  seedCredits: SeedGrant[];
}

/** With the 10 seconds a close may take, the longest delay still ends inside the chart's 30 second grace period. */
export const MAX_SHUTDOWN_DELAY_MS = 15_000;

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
  return { text, integer, choice };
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

  const config: Config = {
    appEnv,
    isLocal,
    port: read.integer("PORT", 8080, 1, 65535),
    logLevel: read.choice("LOG_LEVEL", LOG_LEVELS, "info"),
    // Nobody routes traffic to a local run, so it does not wait.
    shutdownDelayMs: read.integer("SHUTDOWN_DELAY_MS", isLocal ? 0 : 5000, 0, MAX_SHUTDOWN_DELAY_MS),
    seedCredits: isLocal ? seedCredits : [],
  };
  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}
