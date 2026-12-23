import { fileURLToPath } from "node:url";
import type { ServiceDefinition } from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";

/** Three levels up from src/web/grpc and from dist/web/grpc alike; the image keeps contracts/ beside dist/. */
export const DEBITS_PROTO_FILE = fileURLToPath(new URL("../../../contracts/trading-debit.proto", import.meta.url));

export const DEBITS_SERVICE = "chance.trading.v1.Debits";

// Fields keep the names of the proto, and an absent one arrives as "" or 0, which the use case refuses.
const LOAD_OPTIONS: protoLoader.Options = { keepCase: true, defaults: true, enums: String };

/** `DebitRequest` as the server receives it. */
export interface DebitRequestMessage {
  withdrawal_id: string;
  tenant_id: string;
  user_id: string;
  amount: number;
}

/** `DebitReply` as the server sends it. */
export interface DebitReplyMessage {
  withdrawal_id: string;
  status: "DEBIT_STATUS_DEBITED";
  amount: number;
}

/** The service `name` of a proto file; the file is the only description of its messages. */
export function loadService(file: string, name: string): ServiceDefinition {
  const definition = protoLoader.loadSync(file, LOAD_OPTIONS)[name];
  // A message or an enum of that name carries `format`; a service is the map of its methods.
  if (definition === undefined || "format" in definition) throw new Error(`${file} does not define the service ${name}`);
  return definition;
}
