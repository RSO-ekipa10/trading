import { DomainError } from "./errors.js";
import { ignored, isRecord, isUuid, readEnvelope } from "./envelope.js";
import type { Envelope, IgnoredEvent } from "./envelope.js";

// Tenants as trading sees them: an id from the token or from the TenantCreated event, and the database schema that
// holds the tenant's tables (DM-01: one schema per tenant).

/** What tenantSchemaName produces. */
export const TENANT_SCHEMA_PATTERN = /^tenant_[0-9a-f]{32}$/;

/** A tenant id is a UUID, as the tenants service issues and validates it. */
export const isTenantId = isUuid;

/** Returns the tenant id in lower case, or throws a DomainError that names the field. */
export function parseTenantId(value: unknown, field = "tenantId"): string {
  if (!isTenantId(value)) throw new DomainError("invalid_tenant_id", `${field} must be a UUID`, field);
  return value.toLowerCase();
}

/**
 * The schema of a tenant: "tenant_" plus the 32 hex digits of its id, the rule the payments service uses too, so every
 * service names a tenant's schema alike. Nothing else in trading turns a tenant id into a schema name.
 */
export function tenantSchemaName(tenantId: string): string {
  const hex = parseTenantId(tenantId).replaceAll("-", "");
  return `tenant_${hex}`;
}

/** A name as a quoted SQL identifier. The one quoting rule of the service; never feed it request text. */
export const quoteIdentifier = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/**
 * The schema name as a quoted SQL identifier. Safe to put into SQL text: it holds only "tenant_" and hex digits, and it
 * never comes from request input.
 */
export function tenantSchemaIdentifier(tenantId: string): string {
  return quoteIdentifier(tenantSchemaName(tenantId));
}

// The consumed events of the tenants service (contracts/asyncapi.yaml, channels tenantCreated, tenantSuspended and
// tenantReactivated).

export const TENANT_CREATED_TYPE = "si.chance.tenants.TenantCreated.v1";
export const TENANT_SUSPENDED_TYPE = "si.chance.tenants.TenantSuspended.v1";
export const TENANT_REACTIVATED_TYPE = "si.chance.tenants.TenantReactivated.v1";

/** Whether the tenant's organization may place orders. A suspended one is frozen; reads and withdrawals go on. */
export type TenantStatus = "active" | "suspended";

/** What the registry holds of a tenant that no event has changed: active, at version 0 (DM-04). */
export const INITIAL_STATUS_VERSION = 0;

/** The registry keeps the version in an integer column. */
export const MAX_STATUS_VERSION = 2_147_483_647;

/** What trading takes from a TenantCreated event; every other field is ignored. */
export type TenantCreatedNotice = Envelope;

/** What trading takes from a TenantSuspended or TenantReactivated event. */
export interface TenantStatusNotice extends Envelope {
  /** The status the event moves the tenant to. */
  status: TenantStatus;
  /** Counts the tenant's status changes; an event applies only when this is above the version the registry holds. */
  statusVersion: number;
}

export type TenantCreatedEvent = { kind: "tenant_created"; notice: TenantCreatedNotice } | IgnoredEvent;
export type TenantStatusEvent = { kind: "tenant_status"; notice: TenantStatusNotice } | IgnoredEvent;
export type ConsumedEvent = TenantCreatedEvent | TenantStatusEvent;

/**
 * Reads a parsed TenantCreated message. A breaking change arrives as a new type and is ignored like any unknown one;
 * the data object is optional because the envelope already carries everything trading needs.
 */
export function readTenantCreated(body: unknown): TenantCreatedEvent {
  const read = readEnvelope(body, [TENANT_CREATED_TYPE], false);
  return "kind" in read ? read : { kind: "tenant_created", notice: read.envelope };
}

function readStatusEvent(body: unknown, type: string, status: TenantStatus): TenantStatusEvent {
  const read = readEnvelope(body, [type], true);
  if ("kind" in read) return read;
  const version = read.data["statusVersion"];
  if (typeof version !== "number" || !Number.isInteger(version) || version <= INITIAL_STATUS_VERSION || version > MAX_STATUS_VERSION) {
    return ignored("data.statusVersion is missing or not a whole number above 0", read.envelope.eventId);
  }
  return { kind: "tenant_status", notice: { ...read.envelope, status, statusVersion: version } };
}

export const readTenantSuspended = (body: unknown): TenantStatusEvent => readStatusEvent(body, TENANT_SUSPENDED_TYPE, "suspended");

export const readTenantReactivated = (body: unknown): TenantStatusEvent => readStatusEvent(body, TENANT_REACTIVATED_TYPE, "active");

/** Reads a message of the TENANTS stream by its type; any type but the three above is ignored as unknown. */
export function readTenantEvent(body: unknown): ConsumedEvent {
  const type = isRecord(body) ? body["type"] : undefined;
  if (type === TENANT_SUSPENDED_TYPE) return readTenantSuspended(body);
  if (type === TENANT_REACTIVATED_TYPE) return readTenantReactivated(body);
  return readTenantCreated(body);
}
