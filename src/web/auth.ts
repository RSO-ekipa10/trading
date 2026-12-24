import { errors, jwtVerify } from "jose";
import type { JWTPayload, JWTVerifyGetKey } from "jose";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { TradingRole } from "../usecases/ports.js";
import { TRADERS_ONLY_MESSAGE } from "../usecases/support.js";
import { isTenantId } from "../domain/tenant.js";
import { HttpError } from "./problems.js";

/** What checking a bearer token takes. */
export interface BearerOptions {
  issuer: string;
  audience: string;
  /** Finds the signing key of a token: the identity provider's key set in production, a local key in tests. */
  getKey: JWTVerifyGetKey;
}

/** What checking a user's token takes: the bearer settings and where the roles and the tenant sit in the claims. */
export interface AuthOptions extends BearerOptions {
  /** Dot path of the realm roles, "realm_access.roles" in Keycloak. Only `platform-admin` is read from it. */
  rolesClaim: string;
  /** Dot path of the organizations, an object keyed by alias; the entry of the alias holds the caller's `groups` (token contract v2). */
  tenantClaim: string;
}

/** Who a verified user token says is calling. */
export interface AuthContext {
  userId: string;
  /** The one organization alias of the token, or null when it has none. */
  tenantId: string | null;
  /** The caller's group in that organization, `/trader` or `/tenant-admin`; null for anything else. */
  tenantRole: TradingRole | null;
  /** The realm roles. A tenant role never comes from here (contract v2); see `tenantRole`. */
  realmRoles: readonly string[];
}

/** The part of a request logger that verification writes to. */
export interface VerifyLog {
  info(fields: object, message: string): void;
  warn(fields: object, message: string): void;
}

/** A hook that Fastify awaits; whatever it throws becomes the answer. */
export type RequestHook = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

/** A hook for a check that needs no await: what the check throws comes out as a rejection, as Fastify expects. */
export function checkingHook(check: (request: FastifyRequest) => void): RequestHook {
  return (request) => {
    try {
      check(request);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    return Promise.resolve();
  };
}

declare module "fastify" {
  interface FastifyRequest {
    /** Set by `authenticate` on the public port once the token is verified. */
    auth: AuthContext | null;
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

function realmRolesOf(claims: JWTPayload, path: string): string[] {
  const roles = readPath(claims, path);
  return Array.isArray(roles) ? roles.filter((role): role is string => typeof role === "string") : [];
}

/** The organization claim is a string, a list of aliases or an object keyed by alias; the token must name at most one. */
function tenantAliasOf(claims: JWTPayload, path: string): string | null {
  const claim = readPath(claims, path);
  let aliases: string[] = [];
  if (typeof claim === "string") aliases = [claim];
  else if (Array.isArray(claim)) aliases = claim.filter((alias): alias is string => typeof alias === "string");
  else if (typeof claim === "object" && claim !== null) aliases = Object.keys(claim);
  if (aliases.length > 1) throw unauthorized("The token belongs to more than one organization", INVALID_TOKEN);
  return aliases[0] ?? null;
}

/** The groups Keycloak gives a top-level group by its path. */
const ROLE_OF_GROUP: Readonly<Record<string, TradingRole>> = { "/tenant-admin": "tenant-admin", "/trader": "trader" };

/**
 * Token contract v2: the tenant role is the single group of the token's organization, `<claim>.<alias>.groups`. None,
 * several (both included), an unknown one, or a claim of another shape give null, so the caller has no tenant role.
 */
function tenantRoleOf(claims: JWTPayload, path: string, alias: string | null): TradingRole | null {
  const organizations = readPath(claims, path);
  if (alias === null || typeof organizations !== "object" || organizations === null || Array.isArray(organizations)) return null;
  if (!Object.hasOwn(organizations, alias)) return null;
  const entry = (organizations as Record<string, unknown>)[alias];
  const groups = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>)["groups"] : undefined;
  if (!Array.isArray(groups) || groups.length !== 1) return null;
  const [group] = groups as unknown[];
  return typeof group === "string" && Object.hasOwn(ROLE_OF_GROUP, group) ? (ROLE_OF_GROUP[group] ?? null) : null;
}

/** onRequest hook of the public port: verifies the bearer token and notes who is calling. */
export function authenticate(options: AuthOptions): RequestHook {
  const verifyToken = bearerTokenVerifier(options);
  return async (request, reply) => {
    const claims = await verifyToken(request.headers.authorization, request.log);
    const tenantId = tenantAliasOf(claims, options.tenantClaim);
    request.auth = {
      userId: claims.sub ?? "",
      tenantId,
      tenantRole: tenantRoleOf(claims, options.tenantClaim, tenantId),
      realmRoles: realmRolesOf(claims, options.rolesClaim),
    };
    request.log = reply.log = request.log.child({ userId: request.auth.userId, tenantId });
  };
}

/** The tenant of the user token this service verified; null without one, a service's token included. */
export function tenantOfRequest(request: FastifyRequest): string | null {
  return request.auth?.tenantId?.toLowerCase() ?? null;
}

/** A user of a tenant who may use trading: the token's tenant and role, never the request's. */
export interface Member {
  userId: string;
  /** The tenant, a UUID in lower case. */
  tenantId: string;
  role: TradingRole;
}

/**
 * Guard of every trading endpoint. A platform admin (a realm role) sees no tenant's data, even with an organization in
 * the token; neither does a token without an organization, with one that is no UUID, or without exactly one valid group.
 * A realm role `trader` or `tenant-admin` counts for nothing since contract v2.
 */
export function requireMember(request: FastifyRequest): Member {
  const { auth } = request;
  if (auth === null) throw unauthorized("A bearer token is required", "Bearer");
  if (auth.realmRoles.includes("platform-admin")) {
    throw new HttpError(403, "forbidden", "The platform-admin role has no access to a tenant's trading data");
  }
  if (auth.tenantId === null || !isTenantId(auth.tenantId)) throw new HttpError(403, "forbidden", "The token does not belong to a tenant");
  if (auth.tenantRole === null) {
    throw new HttpError(403, "forbidden", "The caller needs exactly one group in the organization, /trader or /tenant-admin");
  }
  return { userId: auth.userId, tenantId: auth.tenantId.toLowerCase(), role: auth.tenantRole };
}

/** preValidation hook of the read routes: a caller without rights is told so before the query is validated. */
export const memberHook: RequestHook = checkingHook((request) => {
  requireMember(request);
});

/** preValidation hook of the order and sale routes: only traders buy and sell; tenant admins are refused before the body is read. */
export const traderHook: RequestHook = checkingHook((request) => {
  if (requireMember(request).role !== "trader") throw new HttpError(403, "forbidden", TRADERS_ONLY_MESSAGE);
});
