import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:net";
import type { AddressInfo, Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The commands run as soon as they are loaded. Their database is a server that notes who connects and hangs up, which is
// enough to see where the connection string came from.

const COMMANDS = [
  { name: "replay", load: () => import("../src/replay.js"), args: [] },
  { name: "parked", load: () => import("../src/parked.js"), args: [] },
  { name: "seed-credits", load: () => import("../src/seed-credits.js"), args: ["--tenant", "018f3c1e-7a00-7000-8000-0000000000aa", "--user", "user-1", "--amount", "5"] },
];

describe("the commands", () => {
  let dir: string;
  let database: Server;
  let greetings: string[];
  const argv = process.argv;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "trading-commands-"));
    greetings = [];
    database = createServer((socket) => {
      socket.on("error", () => undefined);
      socket.once("data", (greeting) => {
        greetings.push(greeting.toString("latin1"));
        socket.destroy();
      });
    }).listen(0, "127.0.0.1");
    await once(database, "listening");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    process.argv = argv;
    process.exitCode = undefined;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    database.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(COMMANDS)("$name takes DATABASE_URL from the folder of the mounted Secret", async ({ load, args }) => {
    const { port } = database.address() as AddressInfo;
    writeFileSync(join(dir, "DATABASE_URL"), `postgres://reader@127.0.0.1:${String(port)}/from_the_file\n`);
    vi.stubEnv("SECRETS_DIR", dir);
    vi.stubEnv("DATABASE_URL", undefined);
    process.argv = ["node", "command", ...args];

    await load();

    expect(greetings.length).toBeGreaterThan(0);
    expect(greetings[0]).toContain("from_the_file");
    // The database hung up, so the command failed; 2 would say that it found no DATABASE_URL.
    expect(process.exitCode).toBe(1);
  });
});
