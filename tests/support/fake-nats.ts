import { createServer } from "node:net";
import type { Server, Socket } from "node:net";

type Headers = readonly (readonly [name: string, value: string])[];

interface Message {
  subject: string;
  body: string;
  headers: Headers;
}

/** A pull request: up to `left` messages go to the subscription it named; `send` is false once nobody listens there. */
interface Pull {
  left: number;
  send: (message: Message, reply: string) => boolean;
}

interface Consumer {
  config: Record<string, unknown>;
  waiting: Message[];
  pulls: Pull[];
}

interface Stream {
  /** Of a stream that the client under test made; one of addStream takes messages from the test alone. */
  config: { subjects?: string[] };
  messages: Message[];
  consumers: Map<string, Consumer>;
}

type Send = (to: string, body: string, message?: { subject: string; reply: string; headers: Headers }) => boolean;

const missing = (what: "stream" | "consumer") => ({ error: { code: 404, err_code: what === "stream" ? 10_059 : 10_014, description: `${what} not found` } });

/** What stands between "NATS/1.0" and the empty line. */
const headersOf = (head: string): Headers =>
  head.split("\r\n").flatMap((line) => {
    const [, name, value] = /^([^:]+): ?(.*)$/.exec(line) ?? [];
    return name === undefined || value === undefined ? [] : [[name, value] as const];
  });

/** Whether a subscription's pattern, whose last token may be "*" or ">", takes the subject. */
const takes = (pattern: string, subject: string): boolean => (/\.[*>]$/.test(pattern) ? subject.startsWith(pattern.slice(0, -1)) : pattern === subject);

/**
 * As much of a NATS server with JetStream as the consumers use to be made and to read, and the publisher to make its
 * stream and write to it, so that a test without a container can let the broker refuse them, go away and come back. It
 * only notes acknowledgements and delivers once; redelivery, and whether the real broker agrees, is for the integration
 * tests.
 */
export class FakeNats {
  /** Set, it refuses whoever connects, like one that does not know its users yet. */
  refusing = false;
  /** Set, it answers with this to whoever wants to make or change a consumer. */
  creationError: { code: number; err_code: number; description: string } | null = null;
  /** How often somebody wanted to make or change a consumer. */
  creations = 0;
  /** What came back for the messages it delivered, "+ACK" for one that is done. */
  readonly acknowledgements: string[] = [];
  private readonly streams = new Map<string, Stream>();
  private readonly sockets = new Set<Socket>();
  private server: Server | null = null;
  private delivered = 0;

  constructor(private readonly port: number) {}

  get url(): string {
    return `nats://127.0.0.1:${this.port}`;
  }

  addStream(name: string): void {
    this.streams.set(name, { config: {}, messages: [], consumers: new Map() });
  }

  /** The messages of a stream that its consumers have not been given yet. */
  undelivered(streamName: string): string[] {
    return [...(this.streams.get(streamName)?.consumers.values() ?? [])].flatMap(({ waiting }) => waiting.map(({ body }) => body));
  }

  /** What is in a stream, with the headers of each message. */
  messages(streamName: string): readonly Message[] {
    return this.streams.get(streamName)?.messages ?? [];
  }

  publish(streamName: string, subject: string, body: string, headers: Headers = []): void {
    const stream = this.streams.get(streamName);
    if (stream === undefined) throw new Error(`There is no stream ${streamName}`);
    stream.messages.push({ subject, body, headers });
    for (const [name, consumer] of stream.consumers) {
      consumer.waiting.push({ subject, body, headers });
      this.deliver(streamName, name, consumer);
    }
  }

  async up(): Promise<void> {
    const server = createServer((socket) => this.serve(socket));
    this.server = server;
    await new Promise<void>((resolve) => server.listen(this.port, "127.0.0.1", resolve));
  }

  /** Gone, with every connection. The streams and the consumers' positions stay, as on the broker's disk. */
  async down(): Promise<void> {
    const { server } = this;
    if (server === null) return;
    this.server = null;
    for (const { consumers } of this.streams.values()) for (const consumer of consumers.values()) consumer.pulls = [];
    this.sockets.forEach((socket) => socket.destroy());
    await new Promise((resolve) => server.close(resolve));
  }

  private serve(socket: Socket): void {
    this.sockets.add(socket.setNoDelay(true).on("error", () => undefined));
    socket.on("close", () => this.sockets.delete(socket));
    const subscriptions = new Map<string, string>();
    const send: Send = (to, body, { subject, reply, headers } = { subject: to, reply: "", headers: [] }) => {
      const sid = [...subscriptions].find(([, pattern]) => takes(pattern, to))?.[0];
      if (sid === undefined) return false;
      const head = headers.length === 0 ? "" : `NATS/1.0\r\n${headers.map(([name, value]) => `${name}: ${value}\r\n`).join("")}\r\n`;
      // MSG <subject> <sid> [reply] <size>, and with headers HMSG <subject> <sid> [reply] <size of the headers> <size of all>
      const sizes = head === "" ? [Buffer.byteLength(body)] : [Buffer.byteLength(head), Buffer.byteLength(head + body)];
      socket.write(`${[head === "" ? "MSG" : "HMSG", subject, sid, ...(reply ? [reply] : []), ...sizes].join(" ")}\r\n${head}${body}\r\n`);
      return true;
    };
    socket.write(`INFO ${JSON.stringify({ server_id: "FAKE", version: "2.15.2", proto: 1, headers: true, max_payload: 1_048_576, jetstream: true })}\r\n`);

    let unread = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      unread = Buffer.concat([unread, chunk]);
      for (let end = unread.indexOf("\r\n"); end !== -1; end = unread.indexOf("\r\n")) {
        const [verb, ...words] = unread.toString("utf8", 0, end).split(" ");
        const start = end + 2;
        const size = verb === "PUB" || verb === "HPUB" ? Number(words.at(-1)) : null;
        if (size !== null && unread.length < start + size + 2) return;
        // HPUB <subject> [reply] <size of the headers> <size of all>
        const bodyStart = start + (verb === "HPUB" ? Number(words.at(-2)) : 0);
        const headers = headersOf(unread.toString("utf8", start, bodyStart));
        const body = size === null ? "" : unread.toString("utf8", bodyStart, start + size);
        unread = unread.subarray(size === null ? start : start + size + 2);

        const [first = "", second = ""] = words;
        if (this.refusing) socket.end("-ERR 'Authorization Violation'\r\n");
        else if (verb === "PING") socket.write("PONG\r\n");
        else if (verb === "SUB") subscriptions.set(words.at(-1) ?? "", first);
        else if (verb === "UNSUB" && second === "") subscriptions.delete(first);
        else if (verb === "PUB" && first.startsWith("$JS.ACK.")) this.acknowledgements.push(body);
        else if (verb === "PUB") this.answer(first, words.length === 3 ? second : "", body, send);
        else if (verb === "HPUB") this.store(first, words.length === 4 ? second : "", body, headers, send);
      }
    });
  }

  /** Takes a client's message into the stream that has its subject, and says so. */
  private store(subject: string, reply: string, body: string, headers: Headers, send: Send): void {
    for (const [name, { config, messages }] of this.streams) {
      if (config.subjects?.some((pattern) => takes(pattern, subject)) !== true) continue;
      this.publish(name, subject, body, headers);
      send(reply, JSON.stringify({ stream: name, seq: messages.length }));
    }
  }

  /** $JS.API.INFO, $JS.API.STREAM.{CREATE,INFO}.<stream>, $JS.API.CONSUMER.{CREATE,INFO,MSG.NEXT}.<stream>.<consumer>. */
  private answer(subject: string, reply: string, body: string, send: Send): void {
    const say = (value: unknown): void => void send(reply, JSON.stringify(value));
    if (subject === "$JS.API.INFO") {
      say({ memory: 0, storage: 0, streams: 0, consumers: 0, limits: {}, api: { total: 0, errors: 0 } });
      return;
    }
    const [, streamAction, ofStream = ""] = /^\$JS\.API\.STREAM\.(CREATE|INFO)\.(\w+)$/.exec(subject) ?? [];
    if (streamAction !== undefined) {
      if (streamAction === "CREATE") this.streams.set(ofStream, { config: JSON.parse(body) as Stream["config"], messages: [], consumers: new Map() });
      const made = this.streams.get(ofStream);
      say(made === undefined ? missing("stream") : { config: made.config, created: new Date(0), state: { messages: made.messages.length } });
      return;
    }
    const [action, streamName = "", name = ""] = subject.replace("$JS.API.CONSUMER.", "").replace("MSG.NEXT", "NEXT").split(".");
    const stream = this.streams.get(streamName);
    if (stream === undefined) {
      say(missing("stream"));
      return;
    }
    if (action === "CREATE") {
      this.creations += 1;
      if (this.creationError !== null) {
        say({ error: this.creationError });
        return;
      }
      if (!stream.consumers.has(name)) {
        const { config } = JSON.parse(body) as { config: Record<string, unknown> };
        stream.consumers.set(name, { config, waiting: config["deliver_policy"] === "all" ? [...stream.messages] : [], pulls: [] });
      }
    }
    const consumer = stream.consumers.get(name);
    if (consumer === undefined) {
      say(missing("consumer"));
      return;
    }
    if (action === "NEXT") {
      consumer.pulls.push({ left: (JSON.parse(body) as { batch: number }).batch, send: ({ subject: about, body: event, headers }, to) => send(reply, event, { subject: about, reply: to, headers }) });
      this.deliver(streamName, name, consumer);
      return;
    }
    const none = { consumer_seq: 0, stream_seq: 0 };
    say({ stream_name: streamName, name, created: new Date(0), config: consumer.config, delivered: none, ack_floor: none, num_ack_pending: 0, num_redelivered: 0, num_waiting: 0, num_pending: consumer.waiting.length });
  }

  private deliver(streamName: string, name: string, consumer: Consumer): void {
    for (let pull = consumer.pulls[0]; pull !== undefined && consumer.waiting.length > 0; pull = consumer.pulls[0]) {
      const message = consumer.waiting[0] as Message;
      const number = this.delivered + 1;
      if (!pull.send(message, `$JS.ACK.${streamName}.${name}.1.${number}.${number}.0.${consumer.waiting.length - 1}`)) {
        consumer.pulls.shift();
        continue;
      }
      consumer.waiting.shift();
      this.delivered = number;
      pull.left -= 1;
      if (pull.left <= 0) consumer.pulls.shift();
    }
  }
}
