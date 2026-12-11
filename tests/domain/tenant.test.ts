import { describe, expect, it } from "vitest";
import { DomainError } from "../../src/domain/errors.js";
import {
  MAX_STATUS_VERSION,
  TENANT_CREATED_TYPE,
  TENANT_REACTIVATED_TYPE,
  TENANT_SCHEMA_PATTERN,
  TENANT_SUSPENDED_TYPE,
  isTenantId,
  parseTenantId,
  quoteIdentifier,
  readTenantCreated,
  readTenantEvent,
  readTenantReactivated,
  readTenantSuspended,
  tenantSchemaIdentifier,
  tenantSchemaName,
} from "../../src/domain/tenant.js";

const TENANT_UPPER = "018F3C1E-7A00-7000-8000-0000000000AA";
const TENANT = TENANT_UPPER.toLowerCase();
const OTHER_TENANT = "018f3c1e-7a00-7000-8000-0000000000bb";
const EVENT_ID = "018f3c1e-7a00-7000-8000-000000000001";

describe("tenant ids", () => {
  it("are UUIDs in any case", () => {
    expect([TENANT, TENANT_UPPER].map(isTenantId)).toEqual([true, true]);
  });

  it.each(["acme", "", "018f3c1e7a0070008000000000aa", `${TENANT}x`, 42, null, undefined])("reject %j", (value) => {
    expect(isTenantId(value)).toBe(false);
  });

  it("are returned in lower case by parseTenantId", () => {
    expect(parseTenantId(TENANT_UPPER)).toBe(TENANT);
  });

  it("make parseTenantId throw a DomainError that names the field", () => {
    expect.assertions(3);
    try {
      parseTenantId("acme", "tenantid");
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      expect((error as DomainError).code).toBe("invalid_tenant_id");
      expect((error as DomainError).field).toBe("tenantid");
    }
  });
});

describe("tenant schema", () => {
  it("is tenant_ plus the 32 hex digits of the id, as payments names it, whatever the case", () => {
    expect(tenantSchemaName(TENANT_UPPER)).toBe("tenant_018f3c1e7a00700080000000000000aa");
    expect(tenantSchemaName(TENANT)).toBe(tenantSchemaName(TENANT_UPPER));
  });

  it("fits the schema pattern and is double-quoted as an identifier", () => {
    const name = tenantSchemaName(TENANT);
    expect(name).toMatch(TENANT_SCHEMA_PATTERN);
    expect(tenantSchemaIdentifier(TENANT)).toBe(`"${name}"`);
  });

  it("quotes any name as an identifier, doubling a quote inside it", () => {
    expect(quoteIdentifier("shared")).toBe('"shared"');
    expect(quoteIdentifier('odd"name')).toBe('"odd""name"');
  });

  it("is never built from text that is not an id, so request input cannot reach SQL", () => {
    expect(() => tenantSchemaName('x"; DROP SCHEMA shared; --')).toThrow(DomainError);
    expect(() => tenantSchemaIdentifier("tenant_" + "0".repeat(32))).toThrow(DomainError);
  });
});

describe("readTenantCreated", () => {
  const message = {
    specversion: "1.0",
    id: EVENT_ID,
    source: "/chance/tenants",
    type: TENANT_CREATED_TYPE,
    subject: `tenant/${TENANT_UPPER}`,
    time: "2026-11-01T10:00:00.000Z",
    datacontenttype: "application/json",
    tenantid: TENANT_UPPER,
    correlationid: "corr-1",
    causationid: "req-1",
    data: { tenantId: TENANT_UPPER, name: "Acme", slug: "acme", createdAt: "2026-11-01T10:00:00.000Z", unknownField: true },
  };

  function ignoreOf(body: unknown): { reason: string; eventId: string | null } {
    const result = readTenantCreated(body);
    if (result.kind !== "ignored") throw new Error(`expected the event to be ignored, got ${result.kind}`);
    return result;
  }

  it("takes the event id, the type, the lower-cased tenant and the correlation id", () => {
    expect(readTenantCreated(message)).toEqual({
      kind: "tenant_created",
      notice: { eventId: EVENT_ID, eventType: TENANT_CREATED_TYPE, tenantId: TENANT, correlationId: "corr-1" },
    });
  });

  it("lower-cases the event id too, so one event never has two deduplication keys", () => {
    const result = readTenantCreated({ ...message, id: EVENT_ID.toUpperCase() });
    expect(result).toMatchObject({ kind: "tenant_created", notice: { eventId: EVENT_ID } });
  });

  it("accepts an event without data and reports a missing or empty correlation id as null", () => {
    const { correlationid: _c, data: _d, ...bare } = message;
    expect(readTenantCreated(bare)).toMatchObject({ kind: "tenant_created", notice: { correlationId: null } });
    expect(readTenantCreated({ ...message, correlationid: "" })).toMatchObject({ notice: { correlationId: null } });
  });

  it("accepts data that names the same tenant in another case", () => {
    expect(readTenantCreated({ ...message, data: { tenantId: TENANT } }).kind).toBe("tenant_created");
  });

  it.each([["a string", "text"], ["an array", [message]], ["null", null]])("ignores a body that is %s, with no event id", (_name, body) => {
    expect(ignoreOf(body)).toMatchObject({ reason: "The message is not a JSON object", eventId: null });
  });

  it("ignores a malformed event id without reporting one", () => {
    expect(ignoreOf({ ...message, id: "not-a-uuid" }).eventId).toBeNull();
    const { id: _id, ...noId } = message;
    expect(ignoreOf(noId).eventId).toBeNull();
  });

  it("ignores another specversion but reports the event id", () => {
    expect(ignoreOf({ ...message, specversion: "0.3" })).toMatchObject({ reason: "The message is not a CloudEvent 1.0", eventId: EVENT_ID });
  });

  it.each(["si.chance.tenants.TenantCreated.v2", "si.chance.tenants.MemberJoined.v1", 7])("ignores the event type %j", (type) => {
    expect(ignoreOf({ ...message, type }).reason).toBe(`Unknown event type ${String(type)}`);
  });

  it("ignores an event whose tenantid attribute is missing or not a UUID", () => {
    const { tenantid: _t, ...without } = message;
    for (const body of [{ ...message, tenantid: "acme" }, without]) {
      expect(ignoreOf(body)).toMatchObject({ reason: "The tenantid attribute is missing or not a UUID", eventId: EVENT_ID });
    }
  });

  it("ignores an event whose data names another tenant than the tenantid attribute", () => {
    for (const claimed of [OTHER_TENANT, 7]) {
      expect(ignoreOf({ ...message, data: { tenantId: claimed } }).reason).toBe("data.tenantId differs from the tenantid attribute");
    }
  });
});

describe("readTenantSuspended and readTenantReactivated", () => {
  const base = {
    specversion: "1.0",
    id: EVENT_ID,
    source: "/chance/tenants",
    subject: `tenant/${TENANT_UPPER}`,
    time: "2026-11-01T10:00:00.000Z",
    datacontenttype: "application/json",
    tenantid: TENANT_UPPER,
    correlationid: "corr-1",
    causationid: "req-1",
  };
  const suspended = { ...base, type: TENANT_SUSPENDED_TYPE, data: { tenantId: TENANT_UPPER, reason: "spam", statusVersion: 1, suspendedAt: base.time } };
  const reactivated = { ...base, type: TENANT_REACTIVATED_TYPE, data: { tenantId: TENANT_UPPER, statusVersion: 2, reactivatedAt: base.time } };

  function ignoreOf(read: ReturnType<typeof readTenantSuspended>): { reason: string; eventId: string | null } {
    if (read.kind !== "ignored") throw new Error(`expected the event to be ignored, got ${read.kind}`);
    return read;
  }

  it("take the status the type stands for, with the version, the event id, the lower-cased tenant and the correlation id", () => {
    expect(readTenantSuspended(suspended)).toEqual({
      kind: "tenant_status",
      notice: { eventId: EVENT_ID, eventType: TENANT_SUSPENDED_TYPE, tenantId: TENANT, correlationId: "corr-1", status: "suspended", statusVersion: 1 },
    });
    expect(readTenantReactivated(reactivated)).toEqual({
      kind: "tenant_status",
      notice: { eventId: EVENT_ID, eventType: TENANT_REACTIVATED_TYPE, tenantId: TENANT, correlationId: "corr-1", status: "active", statusVersion: 2 },
    });
  });

  it("accept the highest version the registry's column holds", () => {
    expect(readTenantSuspended({ ...suspended, data: { statusVersion: MAX_STATUS_VERSION } })).toMatchObject({ notice: { statusVersion: MAX_STATUS_VERSION } });
  });

  it.each([[undefined], [0], [-1], [1.5], ["2"], [null], [MAX_STATUS_VERSION + 1], [Number.POSITIVE_INFINITY]])("ignore the version %j, and report the event id", (statusVersion) => {
    const read = ignoreOf(readTenantSuspended({ ...suspended, data: { statusVersion } }));
    expect(read).toMatchObject({ reason: "data.statusVersion is missing or not a whole number above 0", eventId: EVENT_ID });
  });

  it("ignore an event without a data object, since the version is in it", () => {
    const { data: _data, ...without } = suspended;
    expect(ignoreOf(readTenantSuspended(without)).reason).toBe("The event has no data object");
  });

  it("ignore the type of the other reader, another tenant in the data and a tenantid that is no UUID", () => {
    expect(ignoreOf(readTenantSuspended(reactivated)).reason).toBe(`Unknown event type ${TENANT_REACTIVATED_TYPE}`);
    expect(ignoreOf(readTenantReactivated({ ...reactivated, data: { tenantId: OTHER_TENANT, statusVersion: 2 } })).reason).toBe("data.tenantId differs from the tenantid attribute");
    expect(ignoreOf(readTenantReactivated({ ...reactivated, tenantid: "acme" })).reason).toBe("The tenantid attribute is missing or not a UUID");
  });
});

describe("readTenantEvent", () => {
  const envelope = { specversion: "1.0", id: EVENT_ID, tenantid: TENANT, correlationid: "c", data: { statusVersion: 3 } };

  it("sends each of the three types to its reader", () => {
    expect(readTenantEvent({ ...envelope, type: TENANT_CREATED_TYPE })).toMatchObject({ kind: "tenant_created" });
    expect(readTenantEvent({ ...envelope, type: TENANT_SUSPENDED_TYPE })).toMatchObject({ kind: "tenant_status", notice: { status: "suspended", statusVersion: 3 } });
    expect(readTenantEvent({ ...envelope, type: TENANT_REACTIVATED_TYPE })).toMatchObject({ kind: "tenant_status", notice: { status: "active", statusVersion: 3 } });
  });

  it.each([["another type", { ...envelope, type: "si.chance.tenants.MemberJoined.v1" }], ["a body that is no object", "text"], ["no type", envelope]])("ignores %s", (_name, body) => {
    expect(readTenantEvent(body).kind).toBe("ignored");
  });
});
