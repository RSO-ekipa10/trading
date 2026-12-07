// The CloudEvents envelope shared by every event trading consumes. Reading is defensive: anything that cannot be trusted
// becomes an IgnoredEvent (logged and acknowledged) so a poison message never blocks a stream.

const UUID_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The fields every consumed event keeps: the deduplication key, the tenant and the ids for tracing. */
export interface Envelope {
  /** The CloudEvent id, in lower case. */
  eventId: string;
  eventType: string;
  /** From the "tenantid" extension attribute, in lower case. */
  tenantId: string;
  /** From "correlationid"; null when the event has none. */
  correlationId: string | null;
}

/** Not an event trading acts on, or one that cannot be trusted: it is logged and acknowledged. */
export interface IgnoredEvent {
  kind: "ignored";
  reason: string;
  eventId: string | null;
}

export const ignored = (reason: string, eventId: string | null): IgnoredEvent => ({ kind: "ignored", reason, eventId });

/**
 * Checks the envelope of a parsed message and returns it with the data object, or the reason to ignore the event.
 * Unknown fields are left alone. The tenant comes from "tenantid", never from the data alone: a data.tenantId that
 * disagrees makes the event untrustworthy. With `requireData` false a missing or non-object data becomes `{}`.
 */
export function readEnvelope(
  body: unknown,
  acceptedTypes: readonly string[],
  requireData: boolean,
): { envelope: Envelope; data: Record<string, unknown> } | IgnoredEvent {
  if (!isRecord(body)) return ignored("The message is not a JSON object", null);

  const rawId = body["id"];
  const eventId = isUuid(rawId) ? rawId.toLowerCase() : null;
  if (body["specversion"] !== "1.0") return ignored("The message is not a CloudEvent 1.0", eventId);

  const type = body["type"];
  if (typeof type !== "string" || !acceptedTypes.includes(type)) return ignored(`Unknown event type ${String(type)}`, eventId);
  if (eventId === null) return ignored("The event id is missing or not a UUID", null);

  const rawTenant = body["tenantid"];
  if (!isUuid(rawTenant)) return ignored("The tenantid attribute is missing or not a UUID", eventId);
  const tenantId = rawTenant.toLowerCase();

  const rawData = body["data"];
  if (requireData && !isRecord(rawData)) return ignored("The event has no data object", eventId);
  const data = isRecord(rawData) ? rawData : {};
  const claimed = data["tenantId"];
  if (claimed !== undefined && (typeof claimed !== "string" || claimed.toLowerCase() !== tenantId)) {
    return ignored("data.tenantId differs from the tenantid attribute", eventId);
  }

  const rawCorrelation = body["correlationid"];
  const correlationId = typeof rawCorrelation === "string" && rawCorrelation !== "" ? rawCorrelation : null;
  return { envelope: { eventId, eventType: type, tenantId, correlationId }, data };
}
