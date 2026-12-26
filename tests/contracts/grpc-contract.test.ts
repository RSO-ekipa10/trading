import { readFileSync } from "node:fs";
import { status } from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { describe, expect, it } from "vitest";
import { databaseUnavailable } from "../../src/adapters/postgres/unavailable.js";
import { ConcurrentUpdate, IdempotencyKeyReused, InsufficientCredits, ValidationFailed } from "../../src/usecases/errors.js";
import { DEBITS_PROTO_FILE, DEBITS_SERVICE, loadService } from "../../src/web/grpc/debits-proto.js";
import { failureOf } from "../../src/web/grpc/failure.js";
import { HttpError } from "../../src/web/problems.js";
import { internalOpenapi } from "../support/contracts.js";

const definition = protoLoader.loadSync(DEBITS_PROTO_FILE, { keepCase: true }) as Record<string, any>;
const fieldsOf = (message: string): Array<{ name: string; number: number; type: string }> => definition[`chance.trading.v1.${message}`].type.field;
const snakeCase = (name: string): string => name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
const restSchema = (name: string): Record<string, any> => (internalOpenapi["components"] as Record<string, any>)["schemas"][name];

describe("contracts/trading-debit.proto", () => {
  it("has one unary call, at the path clients dial", () => {
    const service = loadService(DEBITS_PROTO_FILE, DEBITS_SERVICE);
    expect(Object.keys(service)).toEqual(["DebitCredits"]);
    expect(service["DebitCredits"]).toMatchObject({ path: "/chance.trading.v1.Debits/DebitCredits", requestStream: false, responseStream: false });
  });

  it.each(["chance.trading.v1.DebitRequest", "chance.trading.v2.Debits"])("is not read as a service for %s", (name) => {
    expect(() => loadService(DEBITS_PROTO_FILE, name)).toThrow(`does not define the service ${name}`);
  });

  // Names, numbers and types are the wire format: a client built from an older copy depends on every one of them.
  it("keeps the field numbers and types of its messages", () => {
    const wire = (message: string) => fieldsOf(message).map(({ name, number, type }) => [name, number, type]);
    expect(wire("DebitRequest")).toEqual([
      ["withdrawal_id", 1, "TYPE_STRING"],
      ["tenant_id", 2, "TYPE_STRING"],
      ["user_id", 3, "TYPE_STRING"],
      ["amount", 4, "TYPE_INT32"],
    ]);
    expect(wire("DebitReply")).toEqual([
      ["withdrawal_id", 1, "TYPE_STRING"],
      ["status", 2, "TYPE_ENUM"],
      ["amount", 3, "TYPE_INT32"],
    ]);
    expect(definition["chance.trading.v1.DebitStatus"].type.value.map((value: any) => [value.name, value.number])).toEqual([
      ["DEBIT_STATUS_UNSPECIFIED", 0],
      ["DEBIT_STATUS_DEBITED", 1],
    ]);
  });

  it("takes the fields of the REST debit", () => {
    const rest = restSchema("DebitRequest");
    expect(fieldsOf("DebitRequest").map((field) => field.name)).toEqual(Object.keys(rest["properties"]).map(snakeCase));
  });

  it("lists every status and problem code that a debit can be answered with", () => {
    const text = readFileSync(DEBITS_PROTO_FILE, "utf8");
    const errors = [
      new InsufficientCredits(),
      new IdempotencyKeyReused(),
      new ValidationFailed([]),
      new ConcurrentUpdate(),
      new HttpError(401, "unauthorized", ""),
      new HttpError(403, "forbidden", ""),
      new HttpError(503, "identity_provider_unavailable", ""),
      new Error("Connection terminated unexpectedly"),
      new Error(),
    ];
    for (const failure of errors.map((error) => failureOf(error, databaseUnavailable))) {
      expect(text).toMatch(new RegExp(`^//\\s+${status[failure.status]}\\b`, "m"));
      expect(text).toContain(failure.problem);
    }
  });
});
