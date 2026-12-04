// Settings are read once at startup. A bad value stops the start with a message that names every problem; the values
// themselves are never printed.

export const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;

export interface Config {
  /** "local" runs with the defaults; any other value (default "production") is a deployed environment. */
  appEnv: string;
  isLocal: boolean;
  /** The public API and the health probes. */
  port: number;
  logLevel: string;
  /** Drain time after SIGTERM, see src/shutdown.ts. */
  shutdownDelayMs: number;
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

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const problems: string[] = [];
  const read = readerOf(env, problems);

  const appEnv = read.text("APP_ENV") ?? "production";
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(appEnv)) problems.push("APP_ENV must be lowercase letters, digits and dashes");
  const isLocal = appEnv === "local";

  const config: Config = {
    appEnv,
    isLocal,
    port: read.integer("PORT", 8080, 1, 65535),
    logLevel: read.choice("LOG_LEVEL", LOG_LEVELS, "info"),
    // Nobody routes traffic to a local run, so it does not wait.
    shutdownDelayMs: read.integer("SHUTDOWN_DELAY_MS", isLocal ? 0 : 5000, 0, MAX_SHUTDOWN_DELAY_MS),
  };
  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}
