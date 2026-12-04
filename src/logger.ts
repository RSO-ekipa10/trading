import { pino } from "pino";
import type { DestinationStream, Logger } from "pino";

/**
 * JSON logs (ADR-026). The Authorization header, cookies and fields named authorization, clientSecret or accessToken
 * are redacted wherever they appear in a log line.
 */
export function createLogger(level: string, destination?: DestinationStream): Logger {
  return pino(
    {
      level,
      base: { service: "trading" },
      timestamp: pino.stdTimeFunctions.isoTime,
      redact: {
        paths: [
          "req.headers.authorization",
          "req.headers.cookie",
          "headers.authorization",
          "authorization",
          "*.authorization",
          "clientSecret",
          "*.clientSecret",
          "accessToken",
          "*.accessToken",
        ],
        censor: "[redacted]",
      },
    },
    destination,
  );
}
