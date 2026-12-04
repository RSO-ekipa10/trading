import type { OutgoingHttpHeaders } from "node:http";
import { Writable } from "node:stream";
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

/** The keys every harness verifies against: tokens are signed once per run, not per test. */
const sharedKeys = await createTestKeys();

export interface HarnessOptions extends CoreOptions {
  /** The audience the internal port expects; default: the one tokens are signed for. */
  internalAudience?: string;
}

/** The public application over a memory store, with a logger that collects its lines. `core` is what it runs on. */
export async function createHarness(options: HarnessOptions = {}) {
  const logLines: string[] = [];
  let draining = false;
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      logLines.push(chunk.toString("utf8"));
      callback();
    },
  });
  const logger = createLogger("info", sink);
  const core = await createCore(options);
  // `failKeys` makes the next key lookups fail, as an identity provider that cannot be reached does.
  let keysFail = false;
  const getKey: JWTVerifyGetKey = (header, token) => (keysFail ? Promise.reject(new TypeError("fetch failed")) : sharedKeys.getKey(header, token));
  const internalApp = buildInternalApp({
    logger,
    useCases: core.useCases,
    auth: { jwks: getKey, issuer: ISSUER, audience: options.internalAudience ?? AUDIENCE, clientClaim: "azp", clients: { ...CLIENT_IDS } },
  });
  await internalApp.ready();

  const publicApp = buildPublicApp({
    logger,
    health: { ping: () => core.store.ping(), isDraining: () => draining },
  });
  await publicApp.ready();

  /** Pretends the process got SIGTERM and is in the drain delay (or is running again). */
  const setDraining = (value: boolean): void => {
    draining = value;
  };
  const failKeys = (value: boolean): void => {
    keysFail = value;
  };
  const close = async (): Promise<void> => {
    await Promise.all([publicApp.close(), internalApp.close()]);
  };

  return { publicApp, internalApp, core, logLines, logger, setDraining, failKeys, close };
}

export type Harness = Awaited<ReturnType<typeof createHarness>>;

export interface CallOptions {
  body?: unknown;
  headers?: Record<string, string>;
}

export interface Answer {
  status: number;
  headers: OutgoingHttpHeaders;
  body: Record<string, any> | null;
}

export function answerOf(response: { statusCode: number; headers: OutgoingHttpHeaders; body: string }): Answer {
  return { status: response.statusCode, headers: response.headers, body: response.body ? (JSON.parse(response.body) as Record<string, any>) : null };
}

/** One request through the public application, as a client would send it. */
export async function call(h: Harness, method: "GET" | "POST" | "PUT", url: string, options: CallOptions = {}): Promise<Answer> {
  const response = await h.publicApp.inject({
    method,
    url,
    ...(options.headers ? { headers: options.headers } : {}),
    ...(options.body === undefined ? {} : { payload: options.body as object }),
  });
  return answerOf(response);
}

/** Asserts that a real answer of the public API has the shape written in contracts/openapi.yaml (`path` as written there). */
export function expectPublicContract(path: string, method: string, answer: Answer): void {
  expect(publicResponseErrors(path, method, answer.status, answer.body), `${method} ${path} -> ${answer.status}`).toEqual([]);
}

/** Asserts the same for the internal API and contracts/internal.openapi.yaml. */
export function expectInternalContract(path: string, method: string, answer: Answer): void {
  expect(internalResponseErrors(path, method, answer.status, answer.body), `${method} ${path} -> ${answer.status}`).toEqual([]);
}

/** A token of the identity provider for the service `client`; the options change what is wrong with it. */
export function signService(client: keyof typeof CLIENT_IDS, options: TokenOptions = {}): Promise<string> {
  return sharedKeys.sign({ azp: CLIENT_IDS[client], ...options });
}

export const signStranger = (options: TokenOptions = {}): Promise<string> => sharedKeys.signWithStrangerKey(options);
export const sign = (options: TokenOptions = {}): Promise<string> => sharedKeys.sign(options);

export interface InternalCallOptions extends CallOptions {
  /** The bearer token; the Authorization header is left out when absent. */
  token?: string;
}

/** One request through the internal application, as a service would send it. */
export async function callInternal(h: Harness, method: "GET" | "POST" | "PUT", url: string, options: InternalCallOptions = {}): Promise<Answer> {
  const headers = { ...(options.token === undefined ? {} : { authorization: `Bearer ${options.token}` }), ...options.headers };
  const response = await h.internalApp.inject({ method, url, headers, ...(options.body === undefined ? {} : { payload: options.body as object }) });
  return answerOf(response);
}
