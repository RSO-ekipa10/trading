import type { FastifyInstance } from "fastify";
import { DEPOSIT_SUCCEEDED_TYPE, MARKET_CLOSED_TYPE, MARKET_OPENED_TYPE, MARKET_RESOLVED_TYPE, WITHDRAWAL_FAILED_TYPE, readMarketEvent, readPaymentEvent } from "../../domain/consumed.js";
import { TENANT_CREATED_TYPE, TENANT_REACTIVATED_TYPE, TENANT_SUSPENDED_TYPE, readTenantCreated, readTenantReactivated, readTenantSuspended } from "../../domain/tenant.js";
import type { TenantStatusEvent } from "../../domain/tenant.js";
import { ValidationFailed } from "../../usecases/errors.js";
import type { ChangeTenantStatusUseCase, ProvisionTenantUseCase, RecordMarketEventUseCase, RecordPaymentEventUseCase } from "../../usecases/use-cases.js";
import type { RequestHook } from "../auth.js";
import { schemas } from "../schemas.js";
import { requireAnyClient } from "../service-auth.js";

/** The use cases of the three consumers, which this route runs without a broker. */
export interface LocalEventUseCases {
  provisionTenant: ProvisionTenantUseCase;
  changeTenantStatus: ChangeTenantStatusUseCase;
  recordMarketEvent: RecordMarketEventUseCase;
  recordPaymentEvent: RecordPaymentEventUseCase;
}

type Applied = { kind: string; result: string };

/** A consumer would log and acknowledge an event it cannot use; the caller of this route is told why. */
const refused = (reason: string) => new ValidationFailed([{ field: "event", message: reason }], `The event is not accepted: ${reason}`);

/** What each consumed type does with its message: read it, then run the use case of the consumer that owns the type. */
function handlers(local: LocalEventUseCases): Record<string, (body: Record<string, unknown>) => Promise<Applied>> {
  const market = async (body: Record<string, unknown>): Promise<Applied> => {
    const read = readMarketEvent(body);
    if (read.kind === "ignored") throw refused(read.reason);
    return { kind: read.kind, result: await local.recordMarketEvent.execute(read) };
  };
  const payment = async (body: Record<string, unknown>): Promise<Applied> => {
    const read = readPaymentEvent(body);
    if (read.kind === "ignored") throw refused(read.reason);
    return { kind: read.kind, result: await local.recordPaymentEvent.execute(read) };
  };
  const tenantStatus = (read: (body: unknown) => TenantStatusEvent) => async (body: Record<string, unknown>): Promise<Applied> => {
    const event = read(body);
    if (event.kind === "ignored") throw refused(event.reason);
    return { kind: event.kind, result: await local.changeTenantStatus.execute(event.notice) };
  };
  return {
    [TENANT_SUSPENDED_TYPE]: tenantStatus(readTenantSuspended),
    [TENANT_REACTIVATED_TYPE]: tenantStatus(readTenantReactivated),
    [TENANT_CREATED_TYPE]: async (body) => {
      const read = readTenantCreated(body);
      if (read.kind === "ignored") throw refused(read.reason);
      return { kind: read.kind, result: await local.provisionTenant.execute(read.notice) };
    },
    [MARKET_OPENED_TYPE]: market,
    [MARKET_CLOSED_TYPE]: market,
    [MARKET_RESOLVED_TYPE]: market,
    [DEPOSIT_SUCCEEDED_TYPE]: payment,
    [WITHDRAWAL_FAILED_TYPE]: payment,
  };
}

/**
 * For a run without a broker only, where no consumer exists: POST /v1/internal/local/events takes one CloudEvent of a
 * type trading consumes and applies it as its consumer would, so the flow can be driven with curl. Any of the three
 * services may call it. The route is not in the contracts because no deployment has it.
 */
export function registerLocalEventRoutes(app: FastifyInstance, local: LocalEventUseCases, authenticate: RequestHook): void {
  const byType = handlers(local);
  app.post<{ Body: Record<string, unknown> }>(
    "/v1/internal/local/events",
    { schema: schemas.localEvent, onRequest: authenticate, preValidation: requireAnyClient },
    async ({ body }) => {
      const { type } = body;
      const handle = typeof type === "string" && Object.hasOwn(byType, type) ? byType[type] : undefined;
      if (handle === undefined) throw new ValidationFailed([{ field: "type", message: "is not an event type trading consumes" }]);
      return handle(body);
    },
  );
}
