import { ROOT_CONTEXT, SpanKind, trace } from "@opentelemetry/api";
import { contextOf } from "./consumed.js";
import { inSpan, markFailed } from "./span.js";

export interface IncomingCall {
  /** With its package, as in the proto. */
  service: string;
  method: string;
  /** The call's metadata, which may have a `traceparent`. */
  metadata: { get(name: string): readonly unknown[] };
}

/** The statuses that are the server's failure, by number; the others are the caller's error, like a 4xx. */
const FAILURES: ReadonlyMap<number, string> = new Map([
  [2, "UNKNOWN"],
  [4, "DEADLINE_EXCEEDED"],
  [12, "UNIMPLEMENTED"],
  [13, "INTERNAL"],
  [14, "UNAVAILABLE"],
  [15, "DATA_LOSS"],
]);

/**
 * What requests.ts does for HTTP, for one gRPC call: a span with the method and the status, in the trace that the call's
 * metadata names or in a new one. `serve` tells the status it answers with by its number; the text of an error stays out.
 */
export function serveInTrace<T>({ service, method, metadata }: IncomingCall, serve: (answered: (status: number) => void) => Promise<T>): Promise<T> {
  const [traceparent, ...more] = metadata.get("traceparent");
  // Two of them name no trace, as over HTTP.
  const parent = typeof traceparent === "string" && more.length === 0 ? contextOf(traceparent) : null;
  const attributes = { "rpc.system": "grpc", "rpc.service": service, "rpc.method": method };
  const work = () => {
    const span = trace.getActiveSpan();
    return serve((status) => {
      span?.setAttribute("rpc.grpc.status_code", status);
      const failure = FAILURES.get(status);
      if (span !== undefined && failure !== undefined) markFailed(span, failure);
    });
  };
  return inSpan(`${service}/${method}`, { kind: SpanKind.SERVER, attributes }, work, parent ?? ROOT_CONTEXT);
}
