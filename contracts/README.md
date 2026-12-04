# Contracts of the trading service

The contracts are written first and the code follows them. Tests fail when the two differ.

| File | What it says |
|---|---|
| `openapi.yaml` | OpenAPI 3.1 of the public port (gateway prefix `/v1/trading`): quote, orders with `Idempotency-Key`, portfolio, health probes |
| `internal.openapi.yaml` | OpenAPI 3.1 of the internal port (8081, never routed by the gateway): market funding (markets), debits (payments), the market maker's book and offers |
| `asyncapi.yaml` | AsyncAPI 3.0: the four events trading publishes on the stream `TRADING` and the six it consumes |

## Units

- **`amount` is whole credits**, exactly as payments and markets carry it (1 credit = 1 EUR cent; 1 to 1 000 000):
  deposits, withdrawals, funding, the amount of an order, `MarketFunded` and `WithdrawalRefunded`.
- **Every other quantity is an exact integer in micro-units**, and its field name ends in `Micro`:
  microcredits (1 credit = 1 000 000), microshares (1 share = 1 000 000; a winning share pays 1 credit) and prices
  in microcredits per share on the 0.01 grid (`10000` = 0.01 ... `990000` = 0.99). All of them fit in a JSON safe
  integer. Divide by 1 000 000 to show credits, shares or a price.
- A buy spends exactly its `amount`. A conversion that cannot be exact rounds in favour of the market's bot account
  (whose holdings return to the market's creator), never in favour of the person asking, by less than one microunit
  per fill. Withdrawals take whole credits; `withdrawableCredits` of the portfolio says how many.

## For the authors of consuming services

- **Where.** NATS JetStream, stream `TRADING` (subjects `chance.trading.>`, 30 days by default, duplicate window
  2 minutes). One subject per event and tenant: `chance.trading.<Event>.<tenantId>`.
- **Format.** CloudEvents 1.0 in structured JSON mode with the extensions `tenantid`, `correlationid`, `causationid`;
  type `si.chance.trading.<Event>.v1`, source `/chance/trading`, subject `market/<marketId>` or
  `withdrawal/<withdrawalId>`.
- **Delivery is at least once.** Deduplicate by the event `id` (UUIDv7, also the NATS header `Nats-Msg-Id`) in the
  same transaction as your change.
- **Order.** The outbox relay publishes in the order of writing, so the events of one market keep their order.
  `TradeExecuted.tradeSequence` counts the trades of a market (1, 2, ...); a reader that needs the order of prices uses it.
- **Ignore unknown fields.** New fields are added as optional ones; a breaking change gets a new type version.
- **No personal data.** Ids and numbers only.

| Event | Who acts on it | What it carries |
|---|---|---|
| `TradeExecuted` | market-data (price point, volume), market-maker (a notification only: re-read the book, EP-1), audit | `tradeId`, `marketId`, `userId`, `side`, `sharesMicro`, `costMicro`, `averagePriceMicro`, `lastPriceMicro`, `yesPriceMicro`, `tradeSequence`, `executedAt` |
| `MarketFunded` | audit | `marketId`, `creatorId`, `amount`, `fundedAt` |
| `MarketSettled` | audit | `marketId`, `outcome` (`YES` or `NO`), `creatorId`, `payoutTotalMicro`, `payoutCount`, `returnedToCreatorMicro`, `settledAt` |
| `WithdrawalRefunded` | payments (marks the withdrawal `refunded`), audit | `withdrawalId`, `userId`, `amount`, `refundedAt` (payments' proposal, unchanged plus `refundedAt`) |

## For the callers of the internal port

- Port 8081 of the Kubernetes service `trading` (`http://trading:8081`); the NetworkPolicy admits only the pods of
  markets, payments and market-maker. A client-credentials token of the identity provider with audience `chance`; the
  client id (`azp`) must be the endpoint's caller: `markets` for `/v1/internal/market-funding`, `payments` for
  `/v1/internal/debits`, `market-maker` for `/v1/internal/markets...`.
- **markets.** As markets' `contracts/outgoing/trading-market-funding.openapi.yaml` expects: `201` funded, `200` a
  repeat, `409 insufficient_credits` (not stored, decided anew later), `409 market_closed`, `422
  idempotency_key_reused`. A concurrent repeat waits for the first call; `idempotency_in_progress` is never sent. A
  tenant trading has not seen yet is provisioned on this call, so `503 tenant_not_ready` (allowed by markets' contract)
  is not sent.
- **payments.** As payments' `contracts/trading-debit.openapi.yaml` proposes: `200 {withdrawalId, status: "debited"}` or
  `409 insufficient_credits`, both definitive and stored under `withdrawalId`; everything else that is not definitive
  is `503`. The refund is not a call: trading consumes `WithdrawalFailed` and publishes `WithdrawalRefunded`.
- **market-maker.** `GET /v1/internal/markets?status=open` (every tenant), `GET .../{marketId}/bot-book` and
  `PUT .../{marketId}/bot-orders {basedOnSequence, offers}` with `basedOnSequence` = the book's `tradeSequence` (not
  its `offersPricedOnSequence`): `409 stale_sequence` means a trade happened since; read the book again and retry
  (ADR-041). Offers are accepted on a `funded` or `open` copy (the first ones may arrive before trading has processed
  MarketOpened); `409 market_not_open` means stop quoting. The tenant comes from the market, never from the token. Offers per side may
  not exceed the bot account's holding plus its credits (each credit can become a pair); the cheapest YES plus the
  cheapest NO must cost at least 1 credit.
