import { DomainError } from "./errors.js";
import { isUuid, readEnvelope } from "./envelope.js";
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

// The consumed event TenantCreated of the tenants service (contracts/asyncapi.yaml, channel tenantCreated).

export const TENANT_CREATED_TYPE = "si.chance.tenants.TenantCreated.v1";

/** What trading takes from a TenantCreated event; every other field is ignored. */
export type TenantCreatedNotice = Envelope;

export type ConsumedEvent = { kind: "tenant_created"; notice: TenantCreatedNotice } | IgnoredEvent;

/**
 * Reads a parsed TenantCreated message. A breaking change arrives as a new type and is ignored like any unknown one;
 * the data object is optional because the envelope already carries everything trading needs.
 */
export function readTenantCreated(body: unknown): ConsumedEvent {
  const read = readEnvelope(body, [TENANT_CREATED_TYPE], false);
  return "kind" in read ? read : { kind: "tenant_created", notice: read.envelope };
}
