import type { JWTVerifyGetKey } from "jose";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { ServiceCaller, ServiceClient } from "../usecases/ports.js";
import { bearerTokenVerifier, readPath, unauthorized } from "./auth.js";
import type { RequestHook } from "./auth.js";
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

/** onRequest hook of the internal port: checks the token and records which service is calling. */
export function authenticateService(options: ServiceAuthOptions): RequestHook {
  const verify = bearerTokenVerifier({ issuer: options.issuer, audience: options.audience, getKey: options.jwks });
  const services = Object.entries(options.clients) as Array<[ServiceClient, string]>;

  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const claims = await verify(request.headers.authorization, request.log);
    const claim = readPath(claims, options.clientClaim);
    const clientId = typeof claim === "string" && claim !== "" ? claim : null;
    const client = services.find(([, id]) => id === clientId)?.[0] ?? null;
    request.service = { clientId, client };
    // A client id is a public name; it tells the callers apart in the log.
    request.log = reply.log = request.log.child({ client: clientId });
  };
}

function identityOf(request: FastifyRequest): CallingService {
  if (!request.service) throw unauthorized("A bearer token is required", "Bearer");
  return request.service;
}

/** preValidation hook: only this service may call, so any other client or a user's token gets 403 before validation. */
export function requireClient(client: ServiceClient): RequestHook {
  return async (request) => {
    await Promise.resolve();
    if (identityOf(request).client !== client) throw new HttpError(403, "forbidden", "The token belongs to another client than this endpoint admits");
  };
}

/** Who is calling a use case, with the ids that tie the events it writes to this request. */
export function serviceCallerOf(request: FastifyRequest): ServiceCaller {
  const { client } = identityOf(request);
  if (client === null) throw new HttpError(403, "forbidden", "The token does not belong to a known service");
  return { client, correlationId: request.correlationId, causationId: request.id };
}
