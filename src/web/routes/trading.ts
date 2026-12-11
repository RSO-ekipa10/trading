import type { FastifyInstance } from "fastify";
import type { Fill } from "../../domain/ledger.js";
import type { FundedMarket, OrderResult, PayoutEntry, Portfolio, PortfolioPosition, Quote, TradeEntry, TradingUseCases } from "../../usecases/use-cases.js";
import { memberHook, traderHook } from "../auth.js";
import type { RequestHook } from "../auth.js";
import { actorOf, idempotencyKeyOf } from "../context.js";
import { schemas } from "../schemas.js";

interface QuoteQuery {
  marketId: string;
  side: string;
  amount: number;
}

interface OrderBody extends QuoteQuery {
  maxAveragePriceMicro?: number;
}

const fillBody = ({ priceMicro, sharesMicro, costMicro }: Fill) => ({ priceMicro, sharesMicro, costMicro });

/** A quote as `Quote` in contracts/openapi.yaml, the date as ISO text. */
const quoteBody = (quote: Quote) => ({ ...quote, fills: quote.fills.map(fillBody), quotedAt: quote.quotedAt.toISOString() });

/** An executed order as `Order` in contracts/openapi.yaml. */
const orderBody = (order: OrderResult) => ({ ...order, fills: order.fills.map(fillBody), executedAt: order.executedAt.toISOString() });

const positionBody = (position: PortfolioPosition) => ({ ...position, closeTime: position.closeTime?.toISOString() ?? null });
const tradeBody = (trade: TradeEntry) => ({ ...trade, executedAt: trade.executedAt.toISOString() });
const payoutBody = (payout: PayoutEntry) => ({ ...payout, paidAt: payout.paidAt.toISOString() });
const fundedMarketBody = (market: FundedMarket) => ({ ...market, settledAt: market.settledAt?.toISOString() ?? null });

/** The portfolio as `Portfolio` in contracts/openapi.yaml; `fundedMarkets` stays null for a trader. */
const portfolioBody = (portfolio: Portfolio) => ({
  ...portfolio,
  positions: portfolio.positions.map(positionBody),
  recentTrades: portfolio.recentTrades.map(tradeBody),
  payouts: portfolio.payouts.map(payoutBody),
  fundedMarkets: portfolio.fundedMarkets?.map(fundedMarketBody) ?? null,
});

/**
 * The routes of the caller's trading. Authentication is an onRequest hook (401 first) and the role check runs before
 * validation, so a caller without rights learns nothing from the answers to a bad query or body. The tenant is never
 * read from the request, only from the token (`actorOf`).
 */
export function registerTradingRoutes(app: FastifyInstance, useCases: TradingUseCases, authenticate: RequestHook): void {
  app.get<{ Querystring: QuoteQuery }>(
    "/v1/trading/quote",
    { schema: schemas.getQuote, onRequest: authenticate, preValidation: memberHook },
    async (request) => {
      const { marketId, side, amount } = request.query;
      return quoteBody(await useCases.getQuote.execute({ actor: actorOf(request), marketId: marketId.toLowerCase(), side, amount }));
    },
  );

  // 201 when this call bought, 200 when the key had completed before with the same body and nothing was bought again.
  app.post<{ Body: OrderBody }>(
    "/v1/trading/orders",
    { schema: schemas.placeOrder, onRequest: authenticate, preValidation: traderHook },
    async (request, reply) => {
      const { marketId, side, amount, maxAveragePriceMicro } = request.body;
      const { result, replayed } = await useCases.placeOrder.execute({
        actor: actorOf(request),
        idempotencyKey: idempotencyKeyOf(request),
        marketId: marketId.toLowerCase(),
        side,
        amount,
        maxAveragePriceMicro,
      });
      return reply.code(replayed ? 200 : 201).send(orderBody(result));
    },
  );

  app.get<{ Querystring: { limit?: number } }>(
    "/v1/trading/portfolio",
    { schema: schemas.getPortfolio, onRequest: authenticate, preValidation: memberHook },
    async (request) => portfolioBody(await useCases.getPortfolio.execute({ actor: actorOf(request), limit: request.query.limit })),
  );
}
