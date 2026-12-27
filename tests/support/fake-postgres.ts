import { createServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";

const message = (type: string, body: Buffer = Buffer.alloc(0)): Buffer => {
  const head = Buffer.alloc(5);
  head.write(type, "latin1");
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
};
const READY = message("Z", Buffer.from("I"));
const AUTHENTICATED = message("R", Buffer.alloc(4));
const NO_ROWS = message("C", Buffer.from("SELECT 0\0"));
const PARSED_AND_BOUND = Buffer.concat([message("1"), message("2"), message("n")]);

/** The zero-terminated texts at the start of a message's body. */
const texts = (body: Buffer): string[] => body.toString("utf8").split("\0");

/**
 * A database that finds no rows, whatever it is asked, over the wire protocol as far as pg uses it. It can fall silent
 * with its connections open, as a real server does when it hangs.
 */
export class FakePostgres {
  /** What each connection asked for when it began, `statement_timeout` among it. */
  readonly parameters: Record<string, string>[] = [];
  readonly statements: string[] = [];
  /** The values of each statement that has some, as they came: with the lengths between them. */
  readonly values: string[] = [];
  silent = false;
  private readonly sockets = new Set<Socket>();
  private readonly server = createServer((socket) => this.serve(socket));

  /** How many connections there are now. */
  get open(): number {
    return this.sockets.size;
  }

  /** Listens on a free port and returns the connection string. */
  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    return `postgres://user@127.0.0.1:${(this.server.address() as AddressInfo).port}/none`;
  }

  async stop(): Promise<void> {
    if (!this.server.listening) return;
    const closed = new Promise((resolve) => this.server.close(resolve));
    for (const socket of this.sockets) socket.destroy();
    await closed;
  }

  private serve(socket: Socket): void {
    this.sockets.add(socket);
    socket.on("error", () => undefined).on("close", () => this.sockets.delete(socket));
    let waiting = Buffer.alloc(0);
    let begun = false;
    let next = "";
    const answer = (...parts: Buffer[]): void => {
      if (!this.silent) socket.write(Buffer.concat(parts));
    };
    socket.on("data", (chunk: Buffer) => {
      waiting = Buffer.concat([waiting, chunk]);
      for (;;) {
        // The first message of a connection has no type.
        const typed = begun ? 1 : 0;
        if (waiting.length < typed + 4) return;
        const end = typed + waiting.readInt32BE(typed);
        if (waiting.length < end) return;
        const type = begun ? waiting.toString("latin1", 0, 1) : "startup";
        const body = waiting.subarray(typed + 4, end);
        waiting = waiting.subarray(end);
        switch (type) {
          case "startup": {
            begun = true;
            const pairs = texts(body.subarray(4));
            this.parameters.push(Object.fromEntries(pairs.flatMap((name, index) => (index % 2 === 0 && name !== "" ? [[name, pairs[index + 1] ?? ""]] : []))));
            answer(AUTHENTICATED, READY);
            break;
          }
          case "Q":
            this.statements.push(texts(body)[0] ?? "");
            answer(NO_ROWS, READY);
            break;
          case "P":
            next = texts(body)[1] ?? "";
            break;
          case "B":
            this.values.push(body.toString("utf8"));
            break;
          case "S":
            this.statements.push(next);
            answer(PARSED_AND_BOUND, NO_ROWS, READY);
            break;
        }
      }
    });
  }
}
