import { Metadata, Server, ServerCredentials, status } from "@grpc/grpc-js";
import type { ServerUnaryCall, sendUnaryData } from "@grpc/grpc-js";
import type { Logger as PinoLogger } from "pino";
import { v7 as uuidv7 } from "uuid";
import { InsufficientCredits } from "../../usecases/errors.js";
import type { DebitWithdrawalUseCase } from "../../usecases/use-cases.js";
import { correlationIdFor } from "../context.js";
import { DATABASE_UNAVAILABLE } from "../problems.js";
import type { UnavailableCheck } from "../problems.js";
import { assertClient, serviceVerifier } from "../service-auth.js";
import type { ServiceAuthOptions } from "../service-auth.js";
import { DEBITS_PROTO_FILE, DEBITS_SERVICE, loadService } from "./debits-proto.js";
import type { DebitReplyMessage, DebitRequestMessage } from "./debits-proto.js";
import { failureOf } from "./failure.js";
import { HEALTH_PROTO_FILE, HEALTH_SERVICE, healthCheck } from "./health.js";

const DEBIT_CREDITS = "DebitCredits";

/** Far more than a debit needs; a larger message ends in RESOURCE_EXHAUSTED without reaching the handler. */
const MAX_REQUEST_BYTES = 16 * 1024;

/** How long a close waits for the calls in flight. Well inside the 10 seconds the shutdown has for all its steps. */
const CLOSE_GRACE_MS = 5000;

// A connection is ended after this long, so that a client resolves the name again and finds Pods that have been added.
// Its calls in flight get the grace time.
const CONNECTION_AGE_MS = 300_000;
const CONNECTION_AGE_GRACE_MS = 30_000;

export interface DebitsServerDeps {
  logger: PinoLogger;
  /** The object behind POST /v1/internal/debits too. */
  debitWithdrawal: DebitWithdrawalUseCase;
  auth: ServiceAuthOptions;
  /** Which errors of the use cases mean that the database cannot be used right now. */
  isUnavailable: UnavailableCheck;
  /** True from the start of the shutdown's drain. */
  isDraining: () => boolean;
  /** Traces the debit calls; without it none are traced. src/adapters/tracing/grpc-server.ts is one. */
  tracing?: CallTracing;
}

/** Runs `serve` in the trace of a call; `serve` tells the status that it answers with. */
export type CallTracing = (
  call: { service: string; method: string; metadata: Metadata },
  serve: (answered: (code: status) => void) => Promise<void>,
) => Promise<void>;

const untraced: CallTracing = (_call, serve) => serve(() => undefined);

type DebitCall = ServerUnaryCall<DebitRequestMessage, DebitReplyMessage>;

/**
 * The gRPC side of the debit (contracts/trading-debit.proto, ADR-023). It holds no rule of its own: the token is checked
 * as on the internal REST port, and the fields, the idempotency and the debit are the use case's. It also serves gRPC's
 * health service.
 */
export class DebitsGrpcServer {
  private readonly server = new Server({
    "grpc.max_receive_message_length": MAX_REQUEST_BYTES,
    "grpc.max_connection_age_ms": CONNECTION_AGE_MS,
    "grpc.max_connection_age_grace_ms": CONNECTION_AGE_GRACE_MS,
  });
  private readonly identify: ReturnType<typeof serviceVerifier>;

  constructor(private readonly deps: DebitsServerDeps) {
    this.identify = serviceVerifier(deps.auth);
    this.server.addService(loadService(DEBITS_PROTO_FILE, DEBITS_SERVICE), {
      [DEBIT_CREDITS]: (call: DebitCall, callback: sendUnaryData<DebitReplyMessage>) => {
        const about = { service: DEBITS_SERVICE, method: DEBIT_CREDITS, metadata: call.metadata };
        void (deps.tracing ?? untraced)(about, (answered) => this.debitCredits(call, callback, answered));
      },
    });
    this.server.addService(loadService(HEALTH_PROTO_FILE, HEALTH_SERVICE), { Check: healthCheck(deps.isDraining) });
  }

  /** Listens on host:port without TLS and returns the port, which is a free one when `port` is 0. */
  start(host: string, port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.bindAsync(`${host}:${port}`, ServerCredentials.createInsecure(), (error, bound) => {
        if (error) reject(error);
        else resolve(bound);
      });
    });
  }

  /** Takes no new calls and lets those in flight finish; after `graceMs` the connections are cut. */
  close(graceMs: number = CLOSE_GRACE_MS): Promise<void> {
    return new Promise((resolve) => {
      const cut = setTimeout(() => {
        this.deps.logger.warn({ graceMs }, "gRPC calls did not finish in time; closing their connections");
        this.server.forceShutdown();
        resolve();
      }, graceMs);
      this.server.tryShutdown(() => {
        clearTimeout(cut);
        resolve();
      });
    });
  }

  private async debitCredits(call: DebitCall, callback: sendUnaryData<DebitReplyMessage>, answered: (code: status) => void): Promise<void> {
    const correlationId = correlationIdFor(call.metadata.get("x-correlation-id")[0]);
    const callId = uuidv7();
    let log = this.deps.logger.child({ rpc: DEBIT_CREDITS, correlationId, reqId: callId });
    const trailers = new Metadata();
    trailers.set("x-correlation-id", correlationId);
    try {
      const [authorization] = call.metadata.get("authorization");
      const caller = await this.identify(typeof authorization === "string" ? authorization : undefined, log);
      log = log.child({ client: caller.clientId });
      assertClient(caller, "payments");
      // Cancelled or past its deadline: the library has ended the call, so no debit is started for it.
      if (call.cancelled) {
        log.info({}, "The call ended before the debit started");
        answered(Number(call.getDeadline()) <= Date.now() ? status.DEADLINE_EXCEEDED : status.CANCELLED);
        return;
      }

      const { withdrawal_id: withdrawalId, tenant_id: tenantId, user_id: userId, amount } = call.request;
      const result = await this.deps.debitWithdrawal.execute({
        caller: { client: "payments", correlationId, causationId: callId },
        // There is no header to compare with the withdrawal id, which is the key.
        idempotencyKey: undefined,
        withdrawalId,
        tenantId,
        userId,
        amount,
      });
      if (result.kind === "insufficient_credits") throw new InsufficientCredits("The user's credits are too few for this withdrawal");
      answered(status.OK);
      callback(null, { withdrawal_id: result.withdrawalId, status: "DEBIT_STATUS_DEBITED", amount }, trailers);
    } catch (error) {
      const failure = failureOf(error, this.deps.isUnavailable);
      const fields = { code: status[failure.status], problem: failure.problem };
      if (failure.status === status.INTERNAL) log.error({ ...fields, err: error }, "The debit call failed");
      else if (failure.problem === DATABASE_UNAVAILABLE.code) log.warn({ ...fields, err: error }, "The database cannot be used right now");
      else log.info(fields, "The debit call was answered with an error");
      trailers.set("chance-problem-code", failure.problem);
      if (failure.retryAfter !== undefined) trailers.set("retry-after", failure.retryAfter);
      answered(failure.status);
      callback({ code: failure.status, details: failure.message, metadata: trailers });
    }
  }
}
