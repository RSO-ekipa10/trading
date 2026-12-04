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

// Asymmetric algorithms only: no token is accepted with a shared secret, or with no signature at all.
const ALGORITHMS = ["RS256", "RS384", "RS512", "ES256", "ES384", "PS256", "PS384", "PS512", "EdDSA"];

/** Seconds a client is asked to wait when the signing keys could not be fetched. */
export const KEYS_RETRY_AFTER_SECONDS = 5;

export function unauthorized(detail: string, challenge: string): HttpError {
  return new HttpError(401, "unauthorized", detail, { "www-authenticate": challenge });
}

/** Tokens cannot be judged while the identity provider's keys are out of reach: that is 503, not 401. */
function keysUnavailable(): HttpError {
  return new HttpError(503, "identity_provider_unavailable", "The signing keys of the identity provider cannot be fetched; try again shortly", {
    "retry-after": String(KEYS_RETRY_AFTER_SECONDS),
  });
}

/** Thrown for a failure to get the signing keys, to tell it apart from a token that is wrong. */
class KeyFetchFailure extends Error {
  constructor(cause: unknown) {
    super("The signing keys cannot be fetched", { cause });
    this.name = "KeyFetchFailure";
  }
}

/**
 * Whether the key resolver failed to fetch or read the key set, as opposed to finding something wrong with the token.
 * A timeout, a malformed key set, a bad HTTP answer (jose raises its base error class for both of these) and anything
 * that is no jose error at all (a network failure is a TypeError) are fetch failures. An unknown or ambiguous key id
 * is a subclass of JOSEError and counts against the token.
 */
export function isKeyFetchFailure(error: unknown): boolean {
  if (error instanceof errors.JWKSTimeout || error instanceof errors.JWKSInvalid) return true;
  if (!(error instanceof errors.JOSEError)) return true;
  return error.code === errors.JOSEError.code;
}

function marked(getKey: JWTVerifyGetKey): JWTVerifyGetKey {
  return async (header, token) => {
    try {
      return await getKey(header, token);
    } catch (error) {
      throw isKeyFetchFailure(error) ? new KeyFetchFailure(error) : error;
    }
  };
}

/** The value at a dot path of a token's claims, or undefined. */
export function readPath(claims: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((value, part) => (typeof value === "object" && value !== null ? (value as Record<string, unknown>)[part] : undefined), claims);
}

/**
 * The check of a bearer token from the value of an Authorization header: the scheme, the signature, the issuer, the
 * audience and an `exp` that must be present (a token without one would never expire). It answers 401 for a token that
 * is wrong and 503 when the keys cannot be fetched, and returns the claims of a token that names a subject.
 */
export function bearerTokenVerifier(options: BearerOptions): (authorization: string | undefined, log: VerifyLog) => Promise<JWTPayload> {
  const getKey = marked(options.getKey);
  return async (authorization, log) => {
    if (!authorization) throw unauthorized("A bearer token is required", "Bearer");
    const [scheme, token, ...surplus] = authorization.split(" ");
    if (scheme?.toLowerCase() !== "bearer" || !token || surplus.length > 0) {
      throw unauthorized("The Authorization header must be: Bearer <token>", "Bearer");
    }

    let claims: JWTPayload;
    try {
      const verified = await jwtVerify(token, getKey, { issuer: options.issuer, audience: options.audience, algorithms: ALGORITHMS, requiredClaims: ["exp"] });
      claims = verified.payload;
    } catch (error) {
      if (error instanceof KeyFetchFailure) {
        log.warn({ err: error.cause }, "The signing keys of the identity provider cannot be fetched");
        throw keysUnavailable();
      }
      log.info({ reason: error instanceof Error ? error.name : "unknown" }, "A token was rejected");
      throw unauthorized("The token is not valid", 'Bearer error="invalid_token"');
    }
    if (!claims.sub) throw unauthorized("The token has no subject", 'Bearer error="invalid_token"');
    return claims;
  };
}
