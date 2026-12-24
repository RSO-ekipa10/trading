import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createLogger } from "../../src/logger.js";
import { createHarness } from "../support/harness.js";

/** Sends the bytes as they are and resolves with the whole answer once the server has closed the connection. */
function sendRaw(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let answer = "";
    const socket = connect(port, "127.0.0.1", () => socket.write(request));
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => (answer += chunk));
    socket.on("close", () => resolve(answer));
    socket.on("error", reject);
  });
}

describe("a request that cannot be parsed", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(() => close?.());

  it.each(["publicApp", "internalApp"] as const)("is logged at trace level without the bytes that held its token (%s)", async (name) => {
    const harness = await createHarness({ logLevel: "trace" });
    close = () => harness.close();
    const app = harness[name];
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as AddressInfo;

    const answer = await sendRaw(port, "GET /v1/trading/portfolio HTTP/1.1\r\nAuthorization: Bearer secret-token\r\nnot a header\r\n\r\n");

    expect(answer).toMatch(/^HTTP\/1\.1 400 /);
    expect(answer).not.toContain("secret-token");
    const line = harness.logLines.find((entry) => entry.includes('"msg":"client error"'));
    expect(JSON.parse(line!)).toMatchObject({ err: { code: expect.stringMatching(/^HPE_/) } });
    expect(line).not.toContain("rawPacket");
  });

  it("keeps the rest of an error, its redacted fields included", () => {
    const written: string[] = [];
    const logger = createLogger("trace", { write: (line) => void written.push(line) });

    logger.trace({ err: Object.assign(new Error("boom"), { code: "X", authorization: "Bearer t", rawPacket: Buffer.from("secret") }) }, "failed");

    expect(JSON.parse(written[0]!)).toMatchObject({ err: { type: "Error", message: "boom", code: "X", authorization: "[redacted]", stack: expect.stringContaining("boom") } });
    expect(written[0]).not.toContain("rawPacket");
  });
});
