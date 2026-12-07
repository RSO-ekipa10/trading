import { errors, jwtVerify } from "jose";
import type { JWTPayload, JWTVerifyGetKey } from "jose";
import type { FastifyReply, FastifyRequest } from "fastify";
import { HttpError } from "./problems.js";

/** What checking a bearer token takes. */
export interface BearerOptions {
  issuer: string;
  audience: string;
  /** Finds the signing key of a token: the identity provider's key set in production, a local key in tests. */
  getKey: JWTVerifyGetKey;
}

/** The part of a request logger that verification writes to. */
export interface VerifyLog {
  info(fields: object, message: string): void;
  warn(fields: object, message: string): void;
}

/** A hook that Fastify awaits; whatever it throws becomes the answer. */
export type RequestHook = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

declare module "fastify" {
  interface FastifyRequest {
    /** The caller's X-Correlation-Id, or one made for the request. */
    correlationId: string;
  }
}

// Asymmetric algorithms only, so a token never passes on a shared secret or without a signature.
const SIGNING_ALGORITHMS = ["RS256", "RS384", "RS512", "ES256", "ES384", "PS256", "PS384", "PS512", "EdDSA"];

/** How long a client is asked to wait when the signing keys could not be fetched. */
const KEYS_RETRY_SECONDS = 5;

const INVALID_TOKEN = 'Bearer error="invalid_token"';

export function unauthorized(detail: string, challenge: string): HttpError {
  return new HttpError(401, "unauthorized", detail, { "www-authenticate": challenge });
}

/** While the identity provider's keys are out of reach no token can be judged, so the answer is 503 and not 401. */
function keysUnavailable(): HttpError {
  const detail = "The signing keys of the identity provider cannot be fetched; try again shortly";
  return new HttpError(503, "identity_provider_unavailable", detail, { "retry-after": String(KEYS_RETRY_SECONDS) });
}

/** Wraps a failure to get the signing keys, so that it is not mistaken for a wrong token. */
class KeySetError extends Error {
  constructor(cause: unknown) {
    super("The signing keys cannot be fetched", { cause });
    this.name = "KeySetError";
  }
}

/**
 * Whether the key resolver failed to get the key set, as opposed to finding the token wrong. That covers a timeout, an
 * unreadable key set, a bad HTTP answer (jose reports the last two with its base error class) and anything that is no
 * jose error (a network failure is a TypeError). An unknown or ambiguous key id is a subclass of JOSEError and counts
 * against the token.
 */
function failedToFetchKeys(error: unknown): boolean {
  if (!(error instanceof errors.JOSEError)) return true;
  return error instanceof errors.JWKSTimeout || error instanceof errors.JWKSInvalid || error.code === errors.JOSEError.code;
}

function withKeyFailuresMarked(getKey: JWTVerifyGetKey): JWTVerifyGetKey {
  return async (header, token) => {
    try {
      return await getKey(header, token);
    } catch (error) {
      throw failedToFetchKeys(error) ? new KeySetError(error) : error;
    }
  };
}

/** The value at a dot path of a token's claims, or undefined. */
export function readPath(claims: unknown, path: string): unknown {
  let value = claims;
  for (const key of path.split(".")) {
    if (typeof value !== "object" || value === null) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

/** The token of an `Authorization: Bearer <token>` header. */
function tokenOf(header: string | undefined): string {
  if (!header) throw unauthorized("A bearer token is required", "Bearer");
  const parts = header.split(" ");
  const [scheme, token] = parts;
  if (parts.length !== 2 || scheme?.toLowerCase() !== "bearer" || !token) {
    throw unauthorized("The Authorization header must be: Bearer <token>", "Bearer");
  }
  return token;
}

/**
 * Checks a bearer token given as the value of an Authorization header: the scheme, the signature, the issuer, the
 * audience and an `exp` that must be present (without one a token would never expire). A wrong token is a 401, keys
 * that cannot be fetched a 503. The claims come back for a token that names a subject.
 */
export function bearerTokenVerifier(options: BearerOptions): (authorization: string | undefined, log: VerifyLog) => Promise<JWTPayload> {
  const { issuer, audience } = options;
  const getKey = withKeyFailuresMarked(options.getKey);

  return async (authorization, log) => {
    const token = tokenOf(authorization);
    let claims: JWTPayload;
    try {
      ({ payload: claims } = await jwtVerify(token, getKey, { issuer, audience, algorithms: SIGNING_ALGORITHMS, requiredClaims: ["exp"] }));
    } catch (error) {
      if (!(error instanceof KeySetError)) {
        log.info({ reason: error instanceof Error ? error.name : "unknown" }, "A token was rejected");
        throw unauthorized("The token is not valid", INVALID_TOKEN);
      }
      log.warn({ err: error.cause }, "The signing keys of the identity provider cannot be fetched");
      throw keysUnavailable();
    }
    if (!claims.sub) throw unauthorized("The token has no subject", INVALID_TOKEN);
    return claims;
  };
}
