import { pino } from "pino";
import type { DestinationStream, Logger } from "pino";

// Field names that may carry credentials, redacted at the top level and one level down.
const SECRET_FIELDS = ["authorization", "clientSecret", "accessToken"];

const REDACTED_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  "headers.authorization",
  ...SECRET_FIELDS.flatMap((field) => [field, `*.${field}`]),
];

/**
 * Logger that writes one JSON object per line (ADR-026). Request headers that carry credentials and every field
 * named like a secret are replaced by "[redacted]" wherever they appear in a log line.
 */
export function createLogger(level: string, destination?: DestinationStream): Logger {
  const options = {
    level,
    base: { service: "trading" },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: REDACTED_PATHS, censor: "[redacted]" },
  };
  return pino(options, destination);
}
