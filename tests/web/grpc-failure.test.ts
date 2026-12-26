import { status } from "@grpc/grpc-js";
import { describe, expect, it } from "vitest";
import { ConcurrentUpdate, Forbidden, NotFound, TenantNotReady, ValidationFailed } from "../../src/usecases/errors.js";
import { failureOf as failureFor } from "../../src/web/grpc/failure.js";
import { HttpError } from "../../src/web/problems.js";

const databaseAway = new Error("Connection terminated unexpectedly");
const failureOf = (error: unknown) => failureFor(error, (candidate) => candidate === databaseAway);

// The kinds of error that the debit does not raise today; the others are tested over the wire in grpc-debits.test.ts.
describe("failureOf", () => {
  it.each([
    [new Forbidden("no"), status.PERMISSION_DENIED, "forbidden"],
    [new NotFound(), status.NOT_FOUND, "not_found"],
    [new TenantNotReady(7), status.UNAVAILABLE, "tenant_not_ready"],
    [new ConcurrentUpdate(), status.UNAVAILABLE, "concurrent_update"],
  ])("maps %o", (error, code, problem) => {
    expect(failureOf(error)).toMatchObject({ status: code, problem, message: error.message });
  });

  it("passes on how long to wait", () => {
    expect(failureOf(new TenantNotReady(7)).retryAfter).toBe("7");
    expect(failureOf(new HttpError(503, "identity_provider_unavailable", "no keys", { "retry-after": "5" })).retryAfter).toBe("5");
    expect(failureOf(new NotFound())).not.toHaveProperty("retryAfter");
  });

  it("says of a database that is away when to ask again, not that the debit was refused", () => {
    expect(failureOf(databaseAway)).toEqual({
      status: status.UNAVAILABLE,
      problem: "database_unavailable",
      message: "The service's database is out of reach or too busy; try again shortly",
      retryAfter: "5",
    });
  });

  it("names every invalid field as the proto does", () => {
    const error = new ValidationFailed([
      { field: "withdrawalId", message: "withdrawalId must be a UUID" },
      { field: "userId", message: "userId is missing" },
    ]);
    expect(failureOf(error).message).toBe("withdrawal_id must be a UUID; user_id is missing");
    expect(failureOf(new ValidationFailed([], "Nothing to do")).message).toBe("Nothing to do");
  });

  it.each([new Error("password authentication failed"), new HttpError(418, "teapot", "short and stout"), "thrown text"])(
    "says nothing of what went wrong for %o",
    (error) => {
      expect(failureOf(error)).toEqual({ status: status.INTERNAL, problem: "internal_error", message: "The service failed to handle the request" });
    },
  );
});
