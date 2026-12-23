import type { JWTPayload, JWTVerifyGetKey } from "jose";
import type { FastifyRequest } from "fastify";
import type { ServiceCaller, ServiceClient } from "../usecases/ports.js";
import { bearerTokenVerifier, checkingHook, readPath, unauthorized } from "./auth.js";
import type { RequestHook, VerifyLog } from "./auth.js";
import { HttpError } from "./problems.js";

/**
 * Callers of the internal port are services, and they bring the token of the identity provider's client-credentials
 * grant. It is checked like any bearer token against an audience of its own, and the client id claim names the service.
 * Each endpoint admits one service. The tenant is never taken from the token.
 */
export interface ServiceAuthOptions {
  /** Finds the signing key of a token. */
  jwks: JWTVerifyGetKey;
  issuer: string;
  /** INTERNAL_AUTH_AUDIENCE */
  audience: string;
  /** The claim that holds the client id, "azp" for Keycloak. */
  clientClaim: string;
  /** The client id each service has at the identity provider. */
  clients: Record<ServiceClient, string>;
}

/** A verified service token: the client id it carries, and the service that id belongs to (null for an unknown one). */
export interface CallingService {
  clientId: string | null;
  client: ServiceClient | null;
}

declare module "fastify" {
  interface FastifyRequest {
    service: CallingService | null;
  }
}

/** The client id a token carries in the configured claim, or null when the claim is missing or not text. */
function clientIdOf(claims: JWTPayload, claimPath: string): string | null {
  const claim = readPath(claims, claimPath);
  return typeof claim === "string" && claim !== "" ? claim : null;
}

/**
 * Checks the Authorization value of a call and names the service behind it (401 for a bad token, 503 while the keys are
 * out of reach). The internal REST port and the gRPC port both admit by it.
 */
export function serviceVerifier(options: ServiceAuthOptions): (authorization: string | undefined, log: VerifyLog) => Promise<CallingService> {
  const verifyToken = bearerTokenVerifier({ issuer: options.issuer, audience: options.audience, getKey: options.jwks });
  const serviceByClientId = new Map<string, ServiceClient>();
  for (const [service, clientId] of Object.entries(options.clients) as Array<[ServiceClient, string]>) serviceByClientId.set(clientId, service);

  return async (authorization, log) => {
    const claims = await verifyToken(authorization, log);
    const clientId = clientIdOf(claims, options.clientClaim);
    return { clientId, client: clientId === null ? null : (serviceByClientId.get(clientId) ?? null) };
  };
}

/** onRequest hook of the internal port: checks the token and notes which service is calling. */
export function authenticateService(options: ServiceAuthOptions): RequestHook {
  const identify = serviceVerifier(options);
  return async (request, reply) => {
    const caller = await identify(request.headers.authorization, request.log);
    request.service = caller;
    // A client id is a public name, so it may appear in the log to tell the callers apart.
    request.log = reply.log = request.log.child({ client: caller.clientId });
  };
}

/** Refuses with 403 every caller but the one service an operation admits, a user's token included. */
export function assertClient(caller: CallingService, client: ServiceClient): void {
  if (caller.client !== client) throw new HttpError(403, "forbidden", "The token belongs to another client than this endpoint admits");
}

function callerOf(request: FastifyRequest): CallingService {
  if (request.service) return request.service;
  throw unauthorized("A bearer token is required", "Bearer");
}

/** preValidation hook for the one service an endpoint admits: the 403 comes before the validation. */
export function requireClient(client: ServiceClient): RequestHook {
  return checkingHook((request) => assertClient(callerOf(request), client));
}

/** preValidation hook of the local events route: any of the three services, but not a user or an unknown client. */
export const requireAnyClient: RequestHook = checkingHook((request) => {
  if (callerOf(request).client === null) throw new HttpError(403, "forbidden", "The token does not belong to a known service");
});

/** The caller of a use case, with the ids that tie the events it writes to this request. */
export function serviceCallerOf(request: FastifyRequest): ServiceCaller {
  const { client } = callerOf(request);
  if (client === null) throw new HttpError(403, "forbidden", "The token does not belong to a known service");
  return { client, correlationId: request.correlationId, causationId: request.id };
}
