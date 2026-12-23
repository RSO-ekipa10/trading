import { fileURLToPath } from "node:url";
import { status } from "@grpc/grpc-js";
import type { handleUnaryCall } from "@grpc/grpc-js";
import { DEBITS_SERVICE } from "./debits-proto.js";

// The standard health service of gRPC, from its published proto. Only Check is implemented; the others answer
// UNIMPLEMENTED, which clients take as "not supported".

export const HEALTH_PROTO_FILE = fileURLToPath(new URL("../../../contracts/health.proto", import.meta.url));

export const HEALTH_SERVICE = "grpc.health.v1.Health";

/**
 * Check, for the whole server (an empty name) and for the debit service: NOT_SERVING from the start of the drain, while
 * calls are still answered. No token is asked for.
 */
export function healthCheck(isDraining: () => boolean): handleUnaryCall<{ service: string }, { status: "SERVING" | "NOT_SERVING" }> {
  return (call, callback) => {
    const { service } = call.request;
    if (service !== "" && service !== DEBITS_SERVICE) callback({ code: status.NOT_FOUND, details: "No such service" });
    else callback(null, { status: isDraining() ? "NOT_SERVING" : "SERVING" });
  };
}
