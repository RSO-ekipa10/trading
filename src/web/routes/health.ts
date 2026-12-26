import type { FastifyInstance } from "fastify";
import { HttpError } from "../problems.js";
import { schemas } from "../schemas.js";

export interface HealthChecks {
  /** Resolves when the service's own storage answers; rejects otherwise. */
  ping(): Promise<void>;
  /** True from the moment the process got SIGTERM: readiness then answers 503 while requests in flight finish. */
  isDraining(): boolean;
  /** False while the database is still being migrated; the service listens by then, so the probes can say so. */
  isStarted(): boolean;
  /** The event consumers, by the stream each reads, and how their attempts went (see JetStreamConsumer). */
  consumers(): readonly { stream: string; outcome: "pending" | "read" | "refused" | "failed" }[];
}

const UP = { status: "up" } as const;

/** Kubernetes probes of the public port. They need no token, and the gateway does not route them. */
export function registerHealthRoutes(app: FastifyInstance, checks: HealthChecks): void {
  // The probes fire every few seconds, so only their warnings and errors are logged.
  const probe = { schema: schemas.health, logLevel: "warn" } as const;

  // Listening is not starting: the server is up before the migrations ran, and the probe says 503 until they did, so a
  // slow database costs attempts of the probe instead of a restart of the Pod.
  const requireStarted = (): void => {
    if (!checks.isStarted()) throw new HttpError(503, "starting", "The service is still applying migrations");
  };
  app.get("/health/startup", probe, () => {
    requireStarted();
    return UP;
  });

  // Ready means the own storage answers; no other service is asked, as an outage elsewhere must not take this pod out.
  // A broker that is away is such an outage, one that refuses this version's consumers is not: the version would trade
  // without ever hearing of a deposit or a resolved market, so it never gets ready and the one before goes on. Before the
  // first attempt has ended nobody knows which of the two it is, so the probe waits for that.
  // While the process shuts down it is not ready, so the load balancer stops sending requests before the server closes.
  // The ping sits inside try/await, so a ping that throws at once is a 503 as well.
  app.get("/health/ready", probe, async (request) => {
    if (checks.isDraining()) throw new HttpError(503, "shutting_down", "The service is shutting down");
    requireStarted();
    const streamsOf = (wanted: "pending" | "refused"): string => checks.consumers().filter(({ outcome }) => outcome === wanted).map(({ stream }) => stream).join(", ");
    const [refused, pending] = [streamsOf("refused"), streamsOf("pending")];
    if (refused !== "") throw new HttpError(503, "not_ready", `The broker refuses the consumers of ${refused}`);
    if (pending !== "") throw new HttpError(503, "not_ready", `The broker has not been asked yet for the consumers of ${pending}`);
    try {
      await checks.ping();
    } catch (error) {
      request.log.warn({ err: error }, "The storage does not answer");
      throw new HttpError(503, "not_ready", "The storage does not answer");
    }
    return UP;
  });

  // Live means the event loop answers. The storage is left out on purpose: an outage there must not restart the pod.
  app.get("/health/live", probe, () => UP);
}
