import type { FastifyError, FastifyReply, FastifyRequest } from "fastify";
import { describe, expect, it } from "vitest";
import { frameworkErrorHandler } from "../../src/web/problems.js";

/** What frameworkErrorHandler sends for an error, with a stand-in for the reply. */
function answerTo(error: Partial<FastifyError>, url: string): { status: number; body: Record<string, unknown>; headers: Record<string, string> } {
  const sent = { status: 0, body: {} as Record<string, unknown>, headers: {} as Record<string, string> };
  const reply = {
    header(name: string, value: string) {
      sent.headers[name] = value;
      return reply;
    },
    headers: () => reply,
    type: () => reply,
    code(status: number) {
      sent.status = status;
      return reply;
    },
    send(body: Record<string, unknown>) {
      sent.body = body;
      return reply;
    },
  };
  frameworkErrorHandler(error as FastifyError, { url, server: {} } as FastifyRequest, reply as unknown as FastifyReply);
  return sent;
}

describe("frameworkErrorHandler", () => {
  it("answers 500 with a fixed text when the error is no client error", () => {
    const sent = answerTo({ statusCode: 500, message: "boom at /v1/x" }, "/v1/x");
    expect(sent.status).toBe(500);
    expect(sent.body).toMatchObject({ code: "internal_error", detail: "The service failed to handle the request" });
    expect(sent.headers["cache-control"]).toBe("private, no-store");
  });

  it("treats an error without a status as a 500, and leaves the header off outside the API", () => {
    const sent = answerTo({ message: "boom" }, "/health/live");
    expect(sent.status).toBe(500);
    expect(sent.headers["cache-control"]).toBeUndefined();
  });
});
