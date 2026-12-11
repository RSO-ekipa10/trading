import type { OutgoingHttpHeaders } from "node:http";
import { Writable } from "node:stream";
import type { FastifyInstance } from "fastify";
import type { JWTVerifyGetKey } from "jose";
import { expect } from "vitest";
import { createLogger } from "../../src/logger.js";
import { buildInternalApp } from "../../src/web/internal-app.js";
import { buildPublicApp } from "../../src/web/public-app.js";
import { createCore } from "../usecases/core.js";
import type { CoreOptions } from "../usecases/core.js";
import { internalResponseErrors, publicResponseErrors } from "./contracts.js";
import { AUDIENCE, ISSUER, createTestKeys } from "./tokens.js";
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

export interface HarnessOptions extends CoreOptions {
  /** The audience the internal port expects; default: the one tokens are signed for. */
  internalAudience?: string;
  /** Build the internal application with the local events route, as a run without a broker does. */
  local?: boolean;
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
  const logger = createLogger("info", captureLogOutput(logLines));
  const core = await createCore(options);

  // State a test flips from outside: the key lookup failing (an identity provider out of reach) and the drain delay.
  const switches = { keysDown: false, draining: false };
  const getKey: JWTVerifyGetKey = (header, token) => (switches.keysDown ? Promise.reject(new TypeError("fetch failed")) : sharedKeys.getKey(header, token));

  const publicApp = buildPublicApp({
    logger,
    health: { ping: () => core.store.ping(), isDraining: () => switches.draining },
    useCases: core.useCases,
    auth: { issuer: ISSUER, audience: AUDIENCE, getKey, rolesClaim: "realm_access.roles", tenantClaim: "organization" },
  });
  const internalApp = buildInternalApp({
    logger,
    useCases: core.useCases,
    local: options.local ? core.useCases : null,
    auth: { jwks: getKey, issuer: ISSUER, audience: options.internalAudience ?? AUDIENCE, clientClaim: "azp", clients: { ...CLIENT_IDS } },
  });
  await Promise.all([internalApp.ready(), publicApp.ready()]);

  return {
    publicApp,
    internalApp,
    core,
    logLines,
    logger,
    /** Pretends the process got SIGTERM and is in the drain delay (or is running again). */
    setDraining(value: boolean): void {
      switches.draining = value;
    },
    /** Makes the key lookups fail (or work again). */
    failKeys(value: boolean): void {
      switches.keysDown = value;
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
export function call(h: Harness, method: Method, url: string, options: CallOptions = {}): Promise<Answer> {
  return send(h.publicApp, method, url, options.headers, options.body);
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
