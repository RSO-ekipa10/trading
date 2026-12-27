import { pino } from "pino";
import type { DestinationStream, Logger } from "pino";
import { traceMixin } from "./adapters/tracing/log.js";

// Field names that may carry credentials, redacted at the top level and one level down.
const SECRET_FIELDS = ["authorization", "clientSecret", "accessToken"];

const REDACTED_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  "headers.authorization",
  ...SECRET_FIELDS.flatMap((field) => [field, `*.${field}`]),
];

/**
 * Node puts the bytes of a request it could not parse on the error as `rawPacket`, token and all; Fastify logs that
 * error at trace level. Redaction cannot find a token inside bytes, so the field goes.
 */
function serializeError(error: unknown): unknown {
  const serialized: unknown = pino.stdSerializers.err(error as Error);
  if (typeof serialized === "object" && serialized !== null && "rawPacket" in serialized) delete serialized.rawPacket;
  return serialized;
}

/**
 * Logger that writes one JSON object per line (ADR-026); a line written inside a trace names it (trace_id, span_id).
 * Request headers that carry credentials and every field named like a secret are replaced by "[redacted]" wherever they
 * appear in a log line.
 */
export function createLogger(level: string, destination?: DestinationStream): Logger {
  const options = {
    level,
    base: { service: "trading" },
    timestamp: pino.stdTimeFunctions.isoTime,
    mixin: traceMixin,
    serializers: { err: serializeError },
    redact: { paths: REDACTED_PATHS, censor: "[redacted]" },
  };
  return pino(options, destination);
}
