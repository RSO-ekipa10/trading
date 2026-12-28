# Trading contracts

This folder holds the machine-readable description of everything the trading service exposes or exchanges with other
services. The contracts are the reference: the code is changed to match them, and the tests below fail when the two
drift apart.

| File | Describes |
|---|---|
| `openapi.yaml` | OpenAPI 3.1 for the public port, served through the gateway under `/v1/trading`: quotes, orders and sales (both with `Idempotency-Key`), a quote for either, the portfolio and the health probes. |
| `internal.openapi.yaml` | OpenAPI 3.1 for the internal port (8081), which the gateway does not route: market funding for markets, debits for payments, and the book and offers endpoints for the market maker. |
| `trading-debit.proto` | Protocol Buffers 3, the gRPC service `chance.trading.v1.Debits` on port 8082 (not routed by the gateway): the debit of a withdrawal for payments, the same operation as `POST /v1/internal/debits`. |
| `health.proto` | The standard gRPC health service `grpc.health.v1.Health`, unchanged from the gRPC project, served on the same port. |
| `asyncapi.yaml` | AsyncAPI 3.0 for the NATS JetStream events: four published on the stream `TRADING`, eight consumed from `TENANTS`, `MARKETS` and `PAYMENTS`. |

## How they are checked

- `tests/support/contracts.ts` loads the three files and the copies below and compiles their schemas with Ajv, using
  JSON Schema 2020-12 for the OpenAPI documents and draft-07 for AsyncAPI. String formats such as `uuid` and
  `date-time` are enforced.
- Every request and answer body in the two OpenAPI files has an example. `tests/contracts/contracts.test.ts` checks
  each one against its schema, and that a problem carries the `type` and `title` of its code and status.
- The HTTP tests pass every answer of the real applications through `expectPublicContract` or
  `expectInternalContract` (in `tests/support/harness.ts`). An answer fails if its status is not declared for that
  operation or its body does not match the declared schema.
- `tests/contracts/grpc-contract.test.ts` checks the proto: the field numbers, the fields of the REST debit and the
  table of status codes. The server is built from the file, and `tests/web/grpc-debits.test.ts` calls it with a client
  that loads it too.
- `tests/contracts/contracts.test.ts` makes the applications answer every status the two OpenAPI files document and
  checks each body against its schema. It also writes every event of the outbox through the AsyncAPI file, and calls
  the funding and the debit endpoints the way markets and payments describe them.
- `tests/domain/events.test.ts` validates each event the service builds against its schema in `asyncapi.yaml`, and
  confirms that the validation rejects a wrong event.

Run `npm test` to execute all of this. Edits to the contracts that only touch prose (summaries, descriptions, titles)
cannot change the result.

## Copies of the other services' contracts

`external/` holds the files of the services that call trading or exchange events with it, so that the tests run in this
repository alone. They are byte copies of the `main` branch of their repository and are never edited here.

| Copy | Origin | SHA-256 |
|---|---|---|
| `external/markets-trading-market-funding.openapi.yaml` | `markets`, `contracts/outgoing/trading-market-funding.openapi.yaml` | `6c937d068e10f15c52624d72f52408be40535a3f5306c74fd4e73aaf96861415` |
| `external/payments-trading-debit.openapi.yaml` | `payments`, `contracts/trading-debit.openapi.yaml` | `370a9ab969581bd1e102a6376d7352f5a7f26a117c4c824025cd1c118f4d9fdb` |
| `external/payments-asyncapi.yaml` | `payments`, `contracts/asyncapi.yaml` | `10e5ad19d87402ae5e76b39baf8a4d7fed527758f2e774c2130db3152b4a59ea` |
| `external/tenants-asyncapi.yaml` | `tenants`, `contracts/asyncapi.yaml` | `6322c5d38f51cc21a485ec9508228761d7d9af036b89bc4d047fedbadeb4d54e` |

To refresh a copy, download the file again, for example
`gh api -H "Accept: application/vnd.github.raw" repos/RSO-ekipa10/payments/contents/contracts/trading-debit.openapi.yaml`,
and replace the checksum. The tests fail when trading and a copy disagree, which is the signal to change one side.

## Units

- `amount` is a whole number of credits, the way payments and markets count them. One credit is one EUR cent, and an
  amount is between 1 and 1 000 000. It appears on deposits, withdrawals, funding, orders, `MarketFunded` and
  `WithdrawalRefunded`.
- Everything else is an exact integer in micro-units, and the field name ends in `Micro`. Money is in microcredits
  (1 credit = 1 000 000), quantities of shares are in microshares (1 share = 1 000 000, and a winning share pays one
  credit), and prices are microcredits per share on a 0.01 grid, from `10000` (0.01) to `990000` (0.99). All values
  fit in a JSON safe integer. Divide by 1 000 000 to show credits, shares or a price.
- A buy spends exactly its `amount`. When a conversion cannot be exact, the remainder goes to the market's bot account
  (which hands its holdings back to the market's creator), never to the person trading, and it is below one
  micro-unit per fill. Withdrawals take whole credits only; `withdrawableCredits` in the portfolio says how many.

## Events

- **Transport.** NATS JetStream, stream `TRADING`, subjects `chance.trading.>`. Retention is 30 days by default and
  the duplicate window is 2 minutes. Each event has its own subject per tenant:
  `chance.trading.<Event>.<tenantId>`.
- **Envelope.** CloudEvents 1.0, structured JSON mode, with the extensions `tenantid`, `correlationid` and
  `causationid`. The type is `si.chance.trading.<Event>.v1`, the source is `/chance/trading`, and the subject is
  `market/<marketId>` or `withdrawal/<withdrawalId>`.
- **Delivery.** At least once. Consumers deduplicate on the event `id` (a UUIDv7, also sent as the NATS header
  `Nats-Msg-Id`), in the same transaction as their own change.
- **Ordering.** The outbox relay publishes in the order the events were written, so one market's events stay in order.
  `TradeExecuted.tradeSequence` numbers the trades of a market from 1; readers that need price order should use it.
- **Evolution.** New fields are added as optional, so consumers should ignore fields they do not know. A breaking
  change gets a new type version.
- **Privacy.** Events carry ids and numbers only, no personal data.

| Event | Used by | Fields |
|---|---|---|
| `TradeExecuted` | market-data (price point and volume), market-maker (only as a signal to re-read the book), audit | `tradeId`, `marketId`, `userId`, `side`, `sharesMicro`, `costMicro`, `averagePriceMicro`, `lastPriceMicro`, `yesPriceMicro`, `tradeSequence`, `executedAt`, optional `kind` (`buy` or `sale`; a sale is described as the buy of the other side it makes) |
| `MarketFunded` | audit | `marketId`, `creatorId`, `amount`, `fundedAt` |
| `MarketSettled` | audit | `marketId`, `outcome` (`YES`, `NO` or `INVALID`), `creatorId`, `payoutTotalMicro`, `payoutCount`, `returnedToCreatorMicro`, `settledAt`. For `INVALID` the payout fields count the traders' refunds |
| `WithdrawalRefunded` | payments (marks the withdrawal `refunded`), audit | `withdrawalId`, `userId`, `amount`, `refundedAt` (the shape payments proposed, plus `refundedAt`) |

## Internal port

The port is 8081 of the Kubernetes service `trading` (`http://trading:8081`). The NetworkPolicy admits only pods of
markets, payments and market-maker. Callers present a client-credentials token from the identity provider with the
audience `chance`, and its client id (`azp`) has to be the one the endpoint accepts: `markets` for
`/v1/internal/market-funding`, `payments` for `/v1/internal/debits`, and `market-maker` for `/v1/internal/markets...`.

- **markets** follows `contracts/outgoing/trading-market-funding.openapi.yaml` in the markets repository. Answers
  are `201` for a new funding, `200` for a repeat, `409 insufficient_credits` (not stored, so it is decided again on
  a later call), `409 market_closed` and `422 idempotency_key_reused`. A repeat that arrives while the first call is
  running waits for it, so `idempotency_in_progress` is never sent. A tenant that trading has not seen yet is
  provisioned by this call. `503 tenant_not_ready`, which markets allows for, is rare: it comes for a known tenant whose
  tables are still being brought up to date after an update of trading, and the repeat is served.
- **payments** follows `contracts/trading-debit.openapi.yaml` in the payments repository. The answer is
  `200 {withdrawalId, status: "debited"}` or `409 insufficient_credits`; both are final and stored under
  `withdrawalId`. Anything that is not final is `503`. There is no refund call: trading consumes `WithdrawalFailed`
  and publishes `WithdrawalRefunded`. The same debit is also offered over gRPC (next section); a call may be repeated
  over the other transport.
- **market-maker** uses `GET /v1/internal/markets?status=open` (all tenants), `GET .../{marketId}/bot-book` and
  `PUT .../{marketId}/bot-orders` with `{basedOnSequence, offers}`. `basedOnSequence` is the book's `tradeSequence`,
  not its `offersPricedOnSequence`. `409 stale_sequence` means a trade happened since, so the caller reads the book
  again and retries (ADR-041). Offers are accepted while the market's copy is `funded` or `open`, because the first
  ones can arrive before trading has processed MarketOpened. `409 market_not_open` means the caller should stop
  quoting that market. The tenant is taken from the market, not from the token. For each side, the offers may not
  exceed the bot account's holding plus its credits (each credit can become a share pair), and the cheapest YES plus
  the cheapest NO must cost at least 1 credit.

## gRPC debit (payments)

`trading-debit.proto` is the contract: metadata, deadlines, status codes and field bounds are written there.

- **Where.** `dns:///trading-grpc.<namespace>.svc.cluster.local:8082` with the `round_robin` policy, plain HTTP/2
  without TLS, like the internal port. The NetworkPolicy admits only the pods of payments.
- **Client.** Keep a copy of the proto and load it with `@grpc/proto-loader`. `keepCase: true` keeps the field names as
  written (`withdrawal_id`), and `enums: String` gives the status by name (`DEBIT_STATUS_DEBITED`).
- **Token.** The one of the client `payments` that also serves REST, as `authorization: Bearer <token>`.

## Changing the proto

A client keeps its own copy of `trading-debit.proto`, so a newer server has to stay readable for an older copy.

- Never renumber a field or give its number to another one. New fields get new numbers.
- Never remove a field within v1: mark it `deprecated` and keep it.
- A change that breaks this is a new package version, `chance.trading.v2`, served beside v1 until payments has moved.
- `buf breaking` checks every pull request against the base branch ([`buf.yaml`](../buf.yaml), the `proto` workflow).
