import { describe, expect, it } from "vitest";
import { DomainError } from "../../src/domain/errors.js";
import {
  TENANT_CREATED_TYPE,
  TENANT_SCHEMA_PATTERN,
  isTenantId,
  parseTenantId,
  readTenantCreated,
  tenantSchemaIdentifier,
  tenantSchemaName,
} from "../../src/domain/tenant.js";

const UPPER_ID = "018F3C1E-7A00-7000-8000-0000000000AA";
const LOWER_ID = UPPER_ID.toLowerCase();

describe("tenant ids", () => {
  it("recognises a UUID in either case", () => {
    expect(isTenantId(UPPER_ID)).toBe(true);
    expect(isTenantId(LOWER_ID)).toBe(true);
  });

  it.each(["acme", "", "018f3c1e7a0070008000000000aa", `${UPPER_ID}x`, 42, null])("does not recognise %j", (value) => {
    expect(isTenantId(value)).toBe(false);
  });

  it("lower-cases a valid id and throws a DomainError for an invalid one", () => {
    expect(parseTenantId(UPPER_ID)).toBe(LOWER_ID);
    expect(() => parseTenantId("acme", "tenantid")).toThrow(DomainError);
  });
});

describe("tenant schema names", () => {
  it("is tenant_ followed by the 32 hex digits of the id, the way payments names it", () => {
    expect(tenantSchemaName(UPPER_ID)).toBe("tenant_018f3c1e7a00700080000000000000aa");
  });

  it("gives the same name whatever the case of the id", () => {
    expect(tenantSchemaName(LOWER_ID)).toBe(tenantSchemaName(UPPER_ID));
  });

  it("matches the schema pattern and quotes as an identifier", () => {
    const name = tenantSchemaName(UPPER_ID);
    expect(TENANT_SCHEMA_PATTERN.test(name)).toBe(true);
    expect(tenantSchemaIdentifier(UPPER_ID)).toBe(`"${name}"`);
  });

  it("never turns text that is not an id into a schema name, so input cannot reach SQL", () => {
    expect(() => tenantSchemaName('x"; DROP SCHEMA shared; --')).toThrow(DomainError);
  });
});

describe("readTenantCreated", () => {
  const valid = {
    specversion: "1.0",
    id: "018f3c1e-7a00-7000-8000-000000000001",
    source: "/chance/tenants",
    type: TENANT_CREATED_TYPE,
    subject: `tenant/${UPPER_ID}`,
    time: "2026-11-01T10:00:00.000Z",
    datacontenttype: "application/json",
    tenantid: UPPER_ID,
    correlationid: "corr-1",
    causationid: "req-1",
    data: { tenantId: UPPER_ID, name: "Acme", slug: "acme", createdAt: "2026-11-01T10:00:00.000Z", unknownField: true },
  };

  /** The reason and event id when the body is ignored; fails the test when it is accepted. */
  function ignoredBecause(body: unknown) {
    const outcome = readTenantCreated(body);
    expect(outcome.kind).toBe("ignored");
    return outcome as Extract<typeof outcome, { kind: "ignored" }>;
  }

  it("reads the event id, the type, the lower-cased tenant and the correlation id", () => {
    expect(readTenantCreated(valid)).toEqual({
      kind: "tenant_created",
      notice: { eventId: valid.id, eventType: TENANT_CREATED_TYPE, tenantId: LOWER_ID, correlationId: "corr-1" },
    });
  });

  it("accepts an event without correlation id or data, with a null correlation id", () => {
    const { correlationid: _correlation, data: _data, ...bare } = valid;
    expect(readTenantCreated(bare)).toMatchObject({ kind: "tenant_created", notice: { correlationId: null } });
  });

  it("ignores a body that is not an object, with no event id to report", () => {
    expect(ignoredBecause("text").eventId).toBeNull();
    expect(ignoredBecause([valid]).eventId).toBeNull();
  });

  it("ignores an event with a missing or malformed id", () => {
    expect(ignoredBecause({ ...valid, id: "not-a-uuid" }).eventId).toBeNull();
  });

  it("ignores another specversion but keeps the event id", () => {
    expect(ignoredBecause({ ...valid, specversion: "0.3" }).eventId).toBe(valid.id);
  });

  it("ignores other event types and other versions of this one", () => {
    expect(ignoredBecause({ ...valid, type: "si.chance.tenants.TenantCreated.v2" }).reason).toMatch(/Unknown event type/);
    ignoredBecause({ ...valid, type: "si.chance.tenants.MemberJoined.v1" });
  });

  it("ignores an event whose tenantid extension is missing or not a UUID", () => {
    expect(ignoredBecause({ ...valid, tenantid: "acme" }).reason).toMatch(/tenantid/);
    const { tenantid: _tenant, ...without } = valid;
    ignoredBecause(without);
  });

  it("ignores an event whose data names a different tenant than the tenantid extension", () => {
    const other = "018f3c1e-7a00-7000-8000-0000000000bb";
    expect(ignoredBecause({ ...valid, data: { tenantId: other } }).reason).toMatch(/differs/);
    ignoredBecause({ ...valid, data: { tenantId: 7 } });
  });
});
