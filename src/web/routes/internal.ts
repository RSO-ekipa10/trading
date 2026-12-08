import type { FastifyInstance, FastifyRequest } from "fastify";
import { InsufficientCredits } from "../../usecases/errors.js";
import type { ServiceClient } from "../../usecases/ports.js";
import type { BotBook, BotMarket, InternalUseCases } from "../../usecases/use-cases.js";
import type { RequestHook } from "../auth.js";
import { schemas } from "../schemas.js";
import { serviceCallerOf } from "../service-auth.js";

interface Guards {
  authenticate: RequestHook;
  requireClient: (client: ServiceClient) => RequestHook;
}

interface FundingBody {
  marketId: string;
  tenantId: string;
  creatorId: string;
  amount: number;
}

interface DebitBody {
  withdrawalId: string;
  tenantId: string;
  userId: string;
  amount: number;
}

interface MarketPath {
  marketId: string;
}

interface ReplaceOrdersBody {
  basedOnSequence: number;
  offers: unknown[];
}

const botMarketBody = (market: BotMarket) => ({ ...market, closeTime: market.closeTime?.toISOString() ?? null });

const botBookBody = (book: BotBook) => ({ ...book, market: botMarketBody(book.market) });

/** The Idempotency-Key header as sent; each use case says what it has to equal. */
function headerKey(request: FastifyRequest): string | undefined {
  const value = request.headers["idempotency-key"];
  return typeof value === "string" ? value : undefined;
}

/**
 * The routes of the internal port. Authentication comes first (401), then the check that the route's one service is
 * calling (403), and only then is the body validated. These callers are trusted, so funding and debits name the tenant
 * in the body, and the market maker's endpoints take it from the market.
 */
export function registerInternalRoutes(app: FastifyInstance, useCases: InternalUseCases, guards: Guards): void {
  const { authenticate, requireClient } = guards;

  // 201 when the market was funded by this call, 200 when the stored funding answers a repeat.
  app.post<{ Body: FundingBody }>(
    "/v1/internal/market-funding",
    { schema: schemas.fundMarket, onRequest: authenticate, preValidation: requireClient("markets") },
    async (request, reply) => {
      const { marketId, tenantId, creatorId, amount } = request.body;
      const outcome = await useCases.fundMarket.execute({ caller: serviceCallerOf(request), idempotencyKey: headerKey(request), marketId, tenantId, creatorId, amount });
      const { funding } = outcome;
      return reply.code(outcome.created ? 201 : 200).send({ marketId: funding.marketId, amount: funding.amount, fundedAt: funding.fundedAt.toISOString() });
    },
  );

  // The debit and the refusal for too few credits are both stored under the withdrawal id, so a repeat repeats the answer.
  app.post<{ Body: DebitBody }>(
    "/v1/internal/debits",
    { schema: schemas.debitCredits, onRequest: authenticate, preValidation: requireClient("payments") },
    async (request, reply) => {
      const { withdrawalId, tenantId, userId, amount } = request.body;
      const debit = await useCases.debitWithdrawal.execute({ caller: serviceCallerOf(request), idempotencyKey: headerKey(request), withdrawalId, tenantId, userId, amount });
      if (debit.kind === "insufficient_credits") throw new InsufficientCredits("The user's credits are too few for this withdrawal");
      return reply.code(200).send({ withdrawalId: debit.withdrawalId, status: "debited" });
    },
  );

  app.get<{ Querystring: { status: "open"; limit?: number; cursor?: string } }>(
    "/v1/internal/markets",
    { schema: schemas.listOpenMarkets, onRequest: authenticate, preValidation: requireClient("market-maker") },
    async (request) => {
      const { limit, cursor } = request.query;
      const page = await useCases.listOpenMarkets.execute({ caller: serviceCallerOf(request), limit, cursor });
      return { items: page.items.map(botMarketBody), nextCursor: page.nextCursor };
    },
  );

  // The market id of a path may come in upper case; the use cases work with it in lower case.
  app.get<{ Params: MarketPath }>(
    "/v1/internal/markets/:marketId/bot-book",
    { schema: schemas.getBotBook, onRequest: authenticate, preValidation: requireClient("market-maker") },
    async (request) => {
      const book = await useCases.getBotBook.execute({ caller: serviceCallerOf(request), marketId: request.params.marketId.toLowerCase() });
      return botBookBody(book);
    },
  );

  app.put<{ Params: MarketPath; Body: ReplaceOrdersBody }>(
    "/v1/internal/markets/:marketId/bot-orders",
    { schema: schemas.replaceBotOrders, onRequest: authenticate, preValidation: requireClient("market-maker") },
    async (request) => {
      const { basedOnSequence, offers } = request.body;
      const book = await useCases.replaceBotOrders.execute({ caller: serviceCallerOf(request), marketId: request.params.marketId.toLowerCase(), basedOnSequence, offers });
      return botBookBody(book);
    },
  );
}
