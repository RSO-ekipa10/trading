import type { FastifyInstance, FastifyRequest } from "fastify";
import { InsufficientCredits } from "../../usecases/errors.js";
import type { ServiceClient } from "../../usecases/ports.js";
import type { InternalUseCases } from "../../usecases/use-cases.js";
import type { RequestHook } from "../auth.js";
import { schemas } from "../schemas.js";
import { serviceCallerOf } from "../service-auth.js";

/** The Idempotency-Key header as the caller sent it; the use case checks what it has to equal. */
function idempotencyKeyOf(request: FastifyRequest): string | undefined {
  const header = request.headers["idempotency-key"];
  return typeof header === "string" ? header : undefined;
}

interface Guards {
  authenticate: RequestHook;
  requireClient: (client: ServiceClient) => RequestHook;
}

/**
 * The routes of the internal port. A request is authenticated first (401), and each route admits one service, which is
 * checked before the body is validated (403). The tenant comes from the request body: these callers are trusted.
 */
export function registerInternalRoutes(app: FastifyInstance, useCases: InternalUseCases, { authenticate, requireClient }: Guards): void {
  // Both answers are final and stored under the withdrawal id: 200 for a debit, 409 for too few credits.
  app.post<{ Body: { withdrawalId: string; tenantId: string; userId: string; amount: number } }>(
    "/v1/internal/debits",
    { schema: schemas.debitCredits, onRequest: authenticate, preValidation: requireClient("payments") },
    async (request, reply) => {
      const { body } = request;
      const result = await useCases.debitWithdrawal.execute({
        caller: serviceCallerOf(request),
        idempotencyKey: idempotencyKeyOf(request),
        withdrawalId: body.withdrawalId,
        tenantId: body.tenantId,
        userId: body.userId,
        amount: body.amount,
      });
      if (result.kind === "insufficient_credits") throw new InsufficientCredits("The user's credits are too few for this withdrawal");
      return reply.code(200).send({ withdrawalId: result.withdrawalId, status: "debited" });
    },
  );
}
