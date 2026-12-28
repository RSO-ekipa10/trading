import { status } from "@grpc/grpc-js";
import { Unavailable, UseCaseError } from "../../usecases/errors.js";
import type { FieldError, UseCaseErrorKind } from "../../usecases/errors.js";
import { DATABASE_RETRY_AFTER_SECONDS, DATABASE_UNAVAILABLE, HttpError, INTERNAL_ERROR } from "../problems.js";
import type { UnavailableCheck } from "../problems.js";

// The counterpart of problems.ts for gRPC. The table of contracts/trading-debit.proto says the same: change both.

/** What a failed call is answered with. */
export interface Failure {
  status: status;
  /** The `code` of the REST problem with the same meaning. */
  problem: string;
  message: string;
  /** Seconds, as in the Retry-After header. */
  retryAfter?: string;
}

const STATUS_FOR_KIND: Record<UseCaseErrorKind, status> = {
  validation: status.INVALID_ARGUMENT,
  forbidden: status.PERMISSION_DENIED,
  not_found: status.NOT_FOUND,
  conflict: status.FAILED_PRECONDITION,
  // The one such error of a debit is a withdrawal id that is taken by another request.
  unprocessable: status.ALREADY_EXISTS,
  too_many: status.RESOURCE_EXHAUSTED,
  unavailable: status.UNAVAILABLE,
};

/** The HTTP errors that the token check raises. */
const STATUS_FOR_HTTP: Readonly<Record<number, status>> = {
  401: status.UNAUTHENTICATED,
  403: status.PERMISSION_DENIED,
  503: status.UNAVAILABLE,
};

/** The use cases name fields as the REST body does (withdrawalId), the proto in snake case. */
function inProtoNames(fields: readonly FieldError[]): string {
  return fields.map(({ field, message }) => message.replace(field, field.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`))).join("; ");
}

/**
 * The answer for whatever a call ended with. Anything unexpected is INTERNAL and tells nothing about the cause. A
 * database that cannot be used is UNAVAILABLE and no refusal: the debit may have been committed, and a repeat tells.
 */
export function failureOf(error: unknown, isUnavailable: UnavailableCheck): Failure {
  if (error instanceof UseCaseError) {
    return {
      status: STATUS_FOR_KIND[error.kind],
      problem: error.code,
      message: inProtoNames(error.fields) || error.message,
      ...(error instanceof Unavailable ? { retryAfter: String(error.retryAfterSeconds) } : {}),
    };
  }
  if (error instanceof HttpError) {
    const code = STATUS_FOR_HTTP[error.status];
    const retryAfter = error.headers["retry-after"];
    if (code !== undefined) return { status: code, problem: error.code, message: error.message, ...(retryAfter === undefined ? {} : { retryAfter }) };
  }
  if (isUnavailable(error)) {
    return { status: status.UNAVAILABLE, problem: DATABASE_UNAVAILABLE.code, message: DATABASE_UNAVAILABLE.detail, retryAfter: DATABASE_RETRY_AFTER_SECONDS };
  }
  return { status: status.INTERNAL, problem: INTERNAL_ERROR.code, message: INTERNAL_ERROR.detail };
}
