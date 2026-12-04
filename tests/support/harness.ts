import type { OutgoingHttpHeaders } from "node:http";
import { Writable } from "node:stream";
import { expect } from "vitest";
import { createLogger } from "../../src/logger.js";
import { buildPublicApp } from "../../src/web/public-app.js";
import { createCore } from "../usecases/core.js";
import type { CoreOptions } from "../usecases/core.js";
import { internalResponseErrors, publicResponseErrors } from "./contracts.js";

/** `provision` and `autoProvision` are those of createCore. */
export type HarnessOptions = CoreOptions;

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
  const publicApp = buildPublicApp({
    logger,
    health: { ping: () => core.store.ping(), isDraining: () => draining },
  });
  await publicApp.ready();

  /** Pretends the process got SIGTERM and is in the drain delay (or is running again). */
  const setDraining = (value: boolean): void => {
    draining = value;
  };
  const close = async (): Promise<void> => {
    await publicApp.close();
  };

  return { publicApp, core, logLines, logger, setDraining, close };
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
