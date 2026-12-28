import type { OutgoingHttpHeaders } from "node:http";
import { Writable } from "node:stream";
import type { FastifyInstance } from "fastify";
import type { JWTVerifyGetKey } from "jose";
import { expect } from "vitest";
import type { Tracing } from "../../src/adapters/tracing/tracing.js";
import { createMetrics } from "../../src/adapters/metrics/metrics.js";
import { countTrades } from "../../src/adapters/metrics/trading-metrics.js";
import { databaseUnavailable } from "../../src/adapters/postgres/unavailable.js";
import { createLogger } from "../../src/logger.js";
import type { TenantStore } from "../../src/usecases/ports.js";
import { tenantOfRequest } from "../../src/web/auth.js";
import { buildInternalApp } from "../../src/web/internal-app.js";
import { buildPublicApp } from "../../src/web/public-app.js";
import type { ServiceAuthOptions } from "../../src/web/service-auth.js";
import type { HealthChecks } from "../../src/web/routes/health.js";
import { createCore } from "../usecases/core.js";
import type { Core, CoreOptions } from "../usecases/core.js";
import { internalResponseErrors, publicResponseErrors } from "./contracts.js";
import { CREATOR, TENANT_A, TRADER } from "./fakes.js";
import { AUDIENCE, ISSUER, TENANT_ADMIN_GROUP, TRADER_GROUP, createTestKeys } from "./tokens.js";
import type { TokenOptions } from "./tokens.js";

/** The client id each service has in tests. */
export const CLIENT_IDS = { markets: "markets", payments: "payments", "market-maker": "market-maker" } as const;

/** Tokens are signed once per run, not per test, and every harness verifies against the same keys. */
const sharedKeys = await createTestKeys();

export const sign = (options: TokenOptions = {}): Promise<string> => sharedKeys.sign(options);
export const signStranger = (options: TokenOptions = {}): Promise<string> => sharedKeys.signWithStrangerKey(options);

/** A token of the identity provider for the service `client`; the options change what is wrong with it. */
export function signService(client: keyof typeof CLIENT_IDS, options: TokenOptions = {}): Promise<string> {
  return sharedKeys.sign({ azp: CLIENT_IDS[client], ...options });
}

/** Claims of a trader, a tenant admin and a platform admin: the organization alias is the tenant, its group the role. */
export const asTrader = (sub = TRADER, tenant: string = TENANT_A): TokenOptions => ({ sub, memberships: { [tenant]: [TRADER_GROUP] } });
export const asTenantAdmin = (sub = CREATOR, tenant: string = TENANT_A): TokenOptions => ({ sub, memberships: { [tenant]: [TENANT_ADMIN_GROUP] } });
export const asPlatformAdmin = (sub = "platform-1"): TokenOptions => ({ sub, roles: ["platform-admin"] });

export interface HarnessOptions extends CoreOptions {
  /** The audience the internal port expects; default: the one tokens are signed for. */
  internalAudience?: string;
  /** Build the internal application with the local events route, as a run without a broker does. */
  local?: boolean;
  /** The level of the collected log; default "info". */
  logLevel?: string;
  /** Traces the requests of both applications; without it none are traced. */
  tracing?: Tracing;
}

/** A log destination that keeps what pino writes, one entry per line. */
function captureLogOutput(lines: string[]): Writable {
  return new Writable({
    write(chunk: Buffer, _encoding, done) {
      lines.push(chunk.toString("utf8"));
      done();
    },
  });
}

/** The public application over a memory store, with a logger that collects its lines. `core` is what it runs on. */
export async function createHarness(options: HarnessOptions = {}) {
  const logLines: string[] = [];
  const logger = createLogger(options.logLevel ?? "info", captureLogOutput(logLines));
  const core = await createCore(options);

  // State a test flips from outside: the key lookup failing (an identity provider out of reach) and the drain delay.
  const switches: { keyFailure: Error | null; draining: boolean; started: boolean; consumers: ReturnType<HealthChecks["consumers"]> } = { keyFailure: null, draining: false, started: true, consumers: [] };
  const getKey: JWTVerifyGetKey = (header, token) => (switches.keyFailure ? Promise.reject(switches.keyFailure) : sharedKeys.getKey(header, token));

  const metrics = createMetrics({ tenantOf: tenantOfRequest, version: "test" });
  const publicApp = buildPublicApp({
    logger,
    metrics,
    tracing: options.tracing,
    isUnavailable: databaseUnavailable,
    health: { ping: () => core.store.ping(), isDraining: () => switches.draining, isStarted: () => switches.started, consumers: () => switches.consumers },
    useCases: countTrades(core.useCases, metrics.registry),
    auth: { issuer: ISSUER, audience: AUDIENCE, getKey, rolesClaim: "realm_access.roles", tenantClaim: "organization" },
  });
  // Shared by the internal REST port and the gRPC server (tests/web/grpc-debits.test.ts).
  const serviceAuth: ServiceAuthOptions = { jwks: getKey, issuer: ISSUER, audience: options.internalAudience ?? AUDIENCE, clientClaim: "azp", clients: { ...CLIENT_IDS } };
  const internalApp = buildInternalApp({
    logger,
    metrics,
    tracing: options.tracing,
    isUnavailable: databaseUnavailable,
    useCases: core.useCases,
    local: options.local ? core.useCases : null,
    auth: serviceAuth,
  });
  await Promise.all([internalApp.ready(), publicApp.ready()]);

  return {
    publicApp,
    internalApp,
    core,
    logLines,
    logger,
    serviceAuth,
    registry: metrics.registry,
    /** Pretends the process got SIGTERM and is in the drain delay (or is running again). */
    setDraining(value: boolean): void {
      switches.draining = value;
    },
    /** Pretends the migrations still run (false) or are done. */
    setStarted(value: boolean): void {
      switches.started = value;
    },
    /** Pretends the attempts of the event consumers went like this. */
    setConsumers(value: ReturnType<HealthChecks["consumers"]>): void {
      switches.consumers = value;
    },
    /** Makes the key lookups fail, with a network error or with the error given, or work again (false). */
    failKeys(value: boolean | Error): void {
      switches.keyFailure = value === true ? new TypeError("fetch failed") : value === false ? null : value;
    },
    async close(): Promise<void> {
      await Promise.all([publicApp.close(), internalApp.close()]);
    },
  };
}

export type Harness = Awaited<ReturnType<typeof createHarness>>;

export interface Answer {
  status: number;
  headers: OutgoingHttpHeaders;
  body: Record<string, any> | null;
}

export interface CallOptions {
  headers?: Record<string, string>;
  body?: unknown;
  /** Claims of the user whose bearer token is sent; without them the request carries none. */
  user?: TokenOptions;
}

export function answerOf(response: { statusCode: number; headers: OutgoingHttpHeaders; body: string }): Answer {
  const { statusCode: status, headers, body } = response;
  return { status, headers, body: body === "" ? null : (JSON.parse(body) as Record<string, any>) };
}

type Method = "GET" | "POST" | "PUT";

async function send(app: FastifyInstance, method: Method, url: string, headers: Record<string, string> | undefined, body: unknown): Promise<Answer> {
  const response = await app.inject({
    method,
    url,
    ...(headers ? { headers } : {}),
    ...(body === undefined ? {} : { payload: body as object }),
  });
  return answerOf(response);
}

/** One request through the public application, as a client would send it. */
export async function call(h: Harness, method: Method, url: string, options: CallOptions = {}): Promise<Answer> {
  const bearer: Record<string, string> = options.user === undefined ? {} : { authorization: `Bearer ${await sign(options.user)}` };
  return send(h.publicApp, method, url, { ...bearer, ...options.headers }, options.body);
}

export interface InternalCallOptions extends CallOptions {
  /** The bearer token; the Authorization header is left out when absent. */
  token?: string;
}

/** One request through the internal application, as a service would send it. */
export function callInternal(h: Harness, method: Method, url: string, options: InternalCallOptions = {}): Promise<Answer> {
  const bearer: Record<string, string> = options.token === undefined ? {} : { authorization: `Bearer ${options.token}` };
  return send(h.internalApp, method, url, { ...bearer, ...options.headers }, options.body);
}

/**
 * The next transaction of a tenant is committed, but the connection ends before the answer to the commit arrives, so the
 * use case does not learn of it.
 */
export function loseNextCommit(core: Core): void {
  const { store } = core;
  const losing = <Found extends TenantStore>(tenant: Found): Found => ({
    ...tenant,
    transaction: async (body) => {
      await tenant.transaction(body);
      throw new Error("Connection terminated unexpectedly");
    },
  });
  const forTenant = store.forTenant.bind(store);
  const ensureTenant = store.ensureTenant.bind(store);
  const restore = (): void => {
    store.forTenant = forTenant;
    store.ensureTenant = ensureTenant;
  };
  store.forTenant = async (tenantId) => {
    restore();
    const tenant = await forTenant(tenantId);
    return tenant === null ? null : losing(tenant);
  };
  store.ensureTenant = async (tenantId, when) => {
    restore();
    return losing(await ensureTenant(tenantId, when));
  };
}

/** A new Idempotency-Key of a valid form, and the headers that carry it. */
export const newKey = (core: Core): string => `key-${core.ids.newId()}`;
export const withKey = (key: string): Record<string, string> => ({ "idempotency-key": key });

/** Asserts that a real answer of the public API has the shape written in contracts/openapi.yaml (`path` as written there). */
export function expectPublicContract(path: string, method: string, answer: Answer): void {
  const problems = publicResponseErrors(path, method, answer.status, answer.body);
  expect(problems, `${method} ${path} -> ${answer.status}`).toEqual([]);
}

/** Asserts the same for the internal API and contracts/internal.openapi.yaml. */
export function expectInternalContract(path: string, method: string, answer: Answer): void {
  const problems = internalResponseErrors(path, method, answer.status, answer.body);
  expect(problems, `${method} ${path} -> ${answer.status}`).toEqual([]);
}
