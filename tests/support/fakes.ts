import type { Actor, Clock, IdGenerator, Logger, ServiceCaller, ServiceClient, TradingRole } from "../../src/usecases/ports.js";

// Ids and doubles shared by the tests.

export const TENANT_A = "018f3c1e-7a00-7000-8000-0000000000aa";
export const TENANT_B = "018f3c1e-7a00-7000-8000-0000000000bb";
export const MARKET_1 = "018f3c1e-7a00-7000-8000-000000000101";
export const MARKET_2 = "018f3c1e-7a00-7000-8000-000000000102";
export const CREATOR = "admin-1";
export const TRADER = "trader-1";

/** A clock that stands still until a test moves it. */
export class TestClock implements Clock {
  private time: Date;

  constructor(start = new Date("2026-11-01T10:00:00.000Z")) {
    this.time = new Date(start);
  }

  now(): Date {
    return new Date(this.time);
  }

  advanceMs(ms: number): void {
    this.time = new Date(this.time.getTime() + ms);
  }

  /** One millisecond on, so rows written one after the other sort in a known order. */
  tick(): void {
    this.advanceMs(1);
  }
}

/** Predictable ids that are valid UUIDs and sort in the order they were made. */
export class SequentialIds implements IdGenerator {
  private last = 0;

  newId(): string {
    this.last += 1;
    return `00000000-0000-7000-8000-${this.last.toString().padStart(12, "0")}`;
  }
}

export interface LoggedLine {
  level: "info" | "warn" | "error";
  fields: object;
  message: string | undefined;
}

export class RecordingLogger implements Logger {
  readonly lines: LoggedLine[] = [];

  info(fields: object, message?: string): void {
    this.lines.push({ level: "info", fields, message });
  }

  warn(fields: object, message?: string): void {
    this.lines.push({ level: "warn", fields, message });
  }

  error(fields: object, message?: string): void {
    this.lines.push({ level: "error", fields, message });
  }

  /** The messages logged at `level`, or at every level. */
  messages(level?: LoggedLine["level"]): Array<string | undefined> {
    return this.lines.filter((line) => level === undefined || line.level === level).map((line) => line.message);
  }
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
  return new Date(clock.now().getTime() + hours * 3_600_000);
}
