import { Counter } from "prom-client";
import type { Registry } from "prom-client";
import { MARKET_STATUSES } from "../../domain/market-state.js";
import { UseCaseError } from "../../usecases/errors.js";
import type { TradingUseCases, UseCase } from "../../usecases/use-cases.js";
import { databaseUnavailable } from "../postgres/unavailable.js";

// Trades and refusals of orders and sales, on the registry of the request metrics. Every label takes values from a
// fixed set: a market, a user or a tenant never becomes one.

const KINDS = ["buy", "sale"] as const;
type Kind = (typeof KINDS)[number];

/** The status of the market that a market_not_open refusal names; "none" for every other refusal. */
function marketStatusOf(error: unknown): string {
  if (!(error instanceof UseCaseError) || error.code !== "market_not_open") return "none";
  return MARKET_STATUSES.find((status) => status === error.details["marketStatus"]) ?? "none";
}

/** `useCases` with orders and sales counted; their results and errors pass through unchanged. */
export function countTrades(useCases: TradingUseCases, registry: Registry): TradingUseCases {
  const trades = new Counter({
    name: "trading_trades_total",
    help: "Executed trades by kind: buy (an order) or sale. An answer repeated from its Idempotency-Key is not one.",
    labelNames: ["kind"],
    registers: [registry],
  });
  const refusals = new Counter({
    name: "trading_orders_refused_total",
    help: "Refused orders and sales by kind, error code and, for market_not_open, the status of the market.",
    labelNames: ["kind", "reason", "market_status"],
    registers: [registry],
  });
  // Both exist from the start, so that rate() has something to read before the first trade.
  for (const kind of KINDS) trades.inc({ kind }, 0);

  const counted = <Input, Placed extends { replayed: boolean }>(kind: Kind, useCase: UseCase<Input, Placed>): UseCase<Input, Placed> => ({
    execute: async (input) => {
      try {
        const placed = await useCase.execute(input);
        if (!placed.replayed) trades.inc({ kind });
        return placed;
      } catch (error) {
        // Whether it was executed is not known then: the answer to the commit may be what got lost.
        if (databaseUnavailable(error)) throw error;
        // Anything else that is no use-case error is a fault of the service, which the answer calls internal_error.
        const reason = error instanceof UseCaseError ? error.code : "internal_error";
        refusals.inc({ kind, reason, market_status: marketStatusOf(error) });
        throw error;
      }
    },
  });

  return { ...useCases, placeOrder: counted("buy", useCases.placeOrder), sellShares: counted("sale", useCases.sellShares) };
}
