import { fileURLToPath } from "node:url";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";

// A caller of the gRPC port as payments is one: it loads the proto by itself and speaks to a real server over HTTP/2.

const load = (file: string): any =>
  grpc.loadPackageDefinition(protoLoader.loadSync(fileURLToPath(new URL(`../../contracts/${file}`, import.meta.url)), { keepCase: true, enums: String, defaults: true }));

const Debits = load("trading-debit.proto").chance.trading.v1.Debits as grpc.ServiceClientConstructor;
const Health = load("health.proto").grpc.health.v1.Health as grpc.ServiceClientConstructor;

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
  metadata?: Record<string, string | string[]>;
  deadlineMs?: number;
}

export function debitClient(port: number) {
  const client = new Debits(`127.0.0.1:${port}`, grpc.credentials.createInsecure());

  /** Starts a call: `outcome` never rejects, and `cancel` gives the call up. */
  function start(fields: DebitFields, options: DebitOptions = {}) {
    const metadata = new grpc.Metadata();
    if (options.token !== undefined) metadata.set("authorization", `Bearer ${options.token}`);
    for (const [name, value] of Object.entries(options.metadata ?? {})) for (const one of [value].flat()) metadata.add(name, one);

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

export function healthClient(port: number) {
  const client = new Health(`127.0.0.1:${port}`, grpc.credentials.createInsecure()) as any;
  const deadline = () => ({ deadline: Date.now() + 5000 });

  return {
    /** Check for `service`: the status code, and the serving status when there is an answer. */
    check: (service: string): Promise<{ code: grpc.status; status?: string }> =>
      new Promise((resolve) => {
        client.Check({ service }, deadline(), (error: grpc.ServiceError | null, answer?: { status: string }) =>
          resolve(error ? { code: error.code } : { code: grpc.status.OK, status: answer?.status }),
        );
      }),
    /** The status a Watch ends with. */
    watch: (): Promise<grpc.status> =>
      new Promise((resolve) => {
        const call = client.Watch({ service: "" }, deadline()) as grpc.ClientReadableStream<unknown>;
        call.on("data", () => undefined);
        call.on("error", () => undefined);
        call.on("status", ({ code }: grpc.StatusObject) => resolve(code));
      }),
    close: (): void => client.close(),
  };
}
