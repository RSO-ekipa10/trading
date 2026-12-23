import { fileURLToPath } from "node:url";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";

// A caller of the gRPC port as payments is one: it loads the proto by itself and speaks to a real server over HTTP/2.

const PROTO_FILE = fileURLToPath(new URL("../../contracts/trading-debit.proto", import.meta.url));

const loaded = grpc.loadPackageDefinition(protoLoader.loadSync(PROTO_FILE, { keepCase: true, enums: String, defaults: true })) as any;
const Debits = loaded.chance.trading.v1.Debits as grpc.ServiceClientConstructor;

export interface DebitFields {
  withdrawal_id?: string;
  tenant_id?: string;
  user_id?: string;
  amount?: number;
}

export interface Outcome {
  code: grpc.status;
  details: string;
  /** Undefined for an error. */
  reply: Record<string, unknown> | undefined;
  /** A trailing metadata entry. */
  trailer: (name: string) => string | undefined;
}

export interface DebitOptions {
  /** The bearer token; without it no authorization metadata is sent. */
  token?: string;
  metadata?: Record<string, string>;
  deadlineMs?: number;
}

export function debitClient(port: number) {
  const client = new Debits(`127.0.0.1:${port}`, grpc.credentials.createInsecure());

  /** Starts a call: `outcome` never rejects, and `cancel` gives the call up. */
  function start(fields: DebitFields, options: DebitOptions = {}) {
    const metadata = new grpc.Metadata();
    if (options.token !== undefined) metadata.set("authorization", `Bearer ${options.token}`);
    for (const [name, value] of Object.entries(options.metadata ?? {})) metadata.set(name, value);

    let cancel = (): void => undefined;
    const outcome = new Promise<Outcome>((resolve) => {
      let reply: Record<string, unknown> | undefined;
      const call = (client as any).DebitCredits(fields, metadata, { deadline: Date.now() + (options.deadlineMs ?? 5000) }, (_error: unknown, answer: typeof reply) => {
        reply = answer;
      }) as grpc.ClientUnaryCall;
      cancel = () => call.cancel();
      // Only this event has the trailers of a success; it fires once the callback is done.
      call.on("status", ({ code, details, metadata: trailers }: grpc.StatusObject) =>
        resolve({ code, details, reply, trailer: (name) => trailers.get(name)[0]?.toString() }),
      );
    });
    return { outcome, cancel: () => cancel() };
  }

  return {
    start,
    debit: (fields: DebitFields, options: DebitOptions = {}): Promise<Outcome> => start(fields, options).outcome,
    close: (): void => client.close(),
  };
}
