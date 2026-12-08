import { DEFAULT_RUNTIME_SETTINGS } from "../../src/config.js";
import type { Actor, Clock, IdGenerator, Logger, ServiceCaller, ServiceClient, TradingRole, TradingRules, TradingRulesSource } from "../../src/usecases/ports.js";

// Ids and doubles shared by the tests.

const testUuid = (tail: string): string => `018f3c1e-7a00-7000-8000-${tail}`;

export const TENANT_A = testUuid("0000000000aa");
export const TENANT_B = testUuid("0000000000bb");
export const MARKET_1 = testUuid("000000000101");
export const MARKET_2 = testUuid("000000000102");
export const CREATOR = "admin-1";
export const TRADER = "trader-1";

const HOUR_MS = 3_600_000;

/** A clock that stands still until a test moves it. */
export class TestClock implements Clock {
  private epochMs: number;

  constructor(start = new Date("2026-11-01T10:00:00.000Z")) {
    this.epochMs = start.getTime();
  }

  now(): Date {
    return new Date(this.epochMs);
  }

  advanceMs(ms: number): void {
    this.epochMs += ms;
  }

  /** One millisecond on, so rows written one after the other sort in a known order. */
  tick(): void {
    this.epochMs += 1;
  }
}

/** Predictable ids that are valid UUIDs and sort in the order they were made. */
export class SequentialIds implements IdGenerator {
  private issued = 0;

  newId(): string {
    this.issued += 1;
    return `00000000-0000-7000-8000-${String(this.issued).padStart(12, "0")}`;
  }
}

export type LogLevel = "info" | "warn" | "error";

export interface LoggedLine {
  level: LogLevel;
  fields: object;
  message: string | undefined;
}

export class RecordingLogger implements Logger {
  readonly lines: LoggedLine[] = [];

  private readonly writer = (level: LogLevel) => (fields: object, message?: string): void => {
    this.lines.push({ level, fields, message });
  };

  readonly info = this.writer("info");
  readonly warn = this.writer("warn");
  readonly error = this.writer("error");

  /** The messages logged at `level`, or at every level. */
  messages(level?: LogLevel): Array<string | undefined> {
    const wanted = level === undefined ? this.lines : this.lines.filter((line) => line.level === level);
    return wanted.map((line) => line.message);
  }
}

/** Trading rules that a test changes between calls, as the runtime file does in a running service. */
export class TestRules implements TradingRulesSource {
  constructor(public rules: TradingRules = { ...DEFAULT_RUNTIME_SETTINGS.tradingRules }) {}

  readonly current = (): TradingRules => this.rules;
}

/** A caller of the public API, as the web layer builds it from a token. */
export function actor(userId: string, role: TradingRole = "trader", tenantId = TENANT_A): Actor {
  return { userId, role, tenantId, correlationId: `corr-${userId}`, causationId: `req-${userId}` };
}

/** A caller of the internal API, as the web layer builds it from a service token. */
export function serviceCaller(client: ServiceClient): ServiceCaller {
  return { client, correlationId: `corr-${client}`, causationId: `req-${client}` };
}

/** A time `hours` after the clock's now. */
export function closeTimeIn(clock: Clock, hours: number): Date {
  return new Date(clock.now().getTime() + hours * HOUR_MS);
}
