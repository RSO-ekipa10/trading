# trading

The trading service of **Chance**: it keeps the credits, positions and trades of each tenant (an organization). So far
the service reads its configuration, writes JSON logs, answers the three health probes, shuts down gracefully, keeps
tenants, credits and the ledger in PostgreSQL (one schema per tenant), lets traders quote and buy shares from the market
maker's offers and sell them back while the market is open, and shows each user their portfolio. Payments takes a
withdrawal's credits over REST or gRPC. Every change that other services care about leaves through a transactional outbox
to the NATS stream `TRADING`.

## Configuration

Settings are environment variables, read once at startup. A bad value stops the start with a message that names every
problem; values are never printed. The source of truth is [`src/config.ts`](src/config.ts) with `tests/config.test.ts`.

A setting can come from a file instead (ADR-064), which is meant for the secrets: with `SECRETS_DIR` set, every file in
that directory is a setting, its name the variable and its content the value, without a line break at the end. A file
wins over a variable of the same name. The files are read at start only, by the service and by the three commands, and a
directory or a file that cannot be read stops the start. [`src/secret-files.ts`](src/secret-files.ts) does this and is
the same in every Node service of the platform.

| Variable | Default | Meaning |
|---|---|---|
| `APP_ENV` | `production` | Lowercase letters, digits and dashes. `local` is a development run |
| `PORT` | `8080` | Port of the public HTTP server (1 to 65535) |
| `INTERNAL_PORT` | `8081` (`8091` when `APP_ENV=local`) | Port of the internal API (1 to 65535), different from `PORT`, `GRPC_PORT` and `METRICS_PORT`. A local identity provider listens on 8081, hence 8091 |
| `GRPC_PORT` | `8082` | Port of the gRPC debit (1 to 65535), different from `PORT`, `INTERNAL_PORT` and `METRICS_PORT`, see "gRPC debit" |
| `METRICS_PORT` | `9464` | Port of the listener that serves `GET /metrics` (1 to 65535), different from the three above, see "Metrics" |
| `SERVICE_VERSION` | `unknown` | The running version, in the metric `service_info` and in the traces. The image sets it itself, from its build argument `VERSION` (the commit) |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | none | Where the traces go, e.g. `http://tempo:4318`: the base address of a receiver of OTLP over HTTP. Without it none are sent, see "Traces" |
| `AUTH_JWKS_URL` | required (local: `http://localhost:8081/realms/chance/protocol/openid-connect/certs`) | Where the identity provider publishes its signing keys |
| `AUTH_ISSUER` | required (local: `http://localhost:8081/realms/chance`) | The issuer (`iss`) tokens must carry |
| `AUTH_AUDIENCE` | required (local: `chance`) | The audience (`aud`) tokens must carry |
| `AUTH_ROLES_CLAIM` | `realm_access.roles` | Where a user token carries the realm roles (a dot path); only `platform-admin` is read from it |
| `AUTH_TENANT_CLAIM` | `organization` | Where a user token carries its organizations (a dot path): an object keyed by organization alias, which is the tenant id, whose entry holds the `groups` that give the caller's role |
| `INTERNAL_AUTH_AUDIENCE` | `AUTH_AUDIENCE` | The audience tokens of services must carry |
| `INTERNAL_CLIENT_CLAIM` | `azp` | The claim of a service token that holds the client id |
| `MARKETS_CLIENT_ID`, `PAYMENTS_CLIENT_ID`, `MARKET_MAKER_CLIENT_ID` | `markets`, `payments`, `market-maker` | The client id of each calling service at the identity provider; the three must differ |
| `SECRETS_DIR` | none | The directory with the secret settings as files, one per key; the chart sets it to where it mounts the Secret. Without it all settings come from the environment, as in a local run |
| `DATABASE_URL` | required (local: none, the data stays in memory) | The PostgreSQL connection string, login included: `postgres://user:password@host:5432/trading`. It is a secret and never goes into the chart's ConfigMap |
| `DATABASE_POOL_MAX` | `5` | Most connections one process opens (1 to 50) |
| `NATS_URL` | required (local: none, events are only logged) | The NATS server with JetStream, `nats://host:4222` or `tls://host:4222` |
| `OUTBOX_POLL_MS` | `300` | Wait between two polls of the outbox while it is empty (50 to 60 000) |
| `STREAM_MAX_AGE_DAYS` | `30` | How long the stream `TRADING` keeps a message, and the relay a published outbox row (1 to 365). Every service should run with the same value, see "Events" |
| `LOG_LEVEL` | `info` | Runtime key. `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent`. At `trace`, a request that cannot be parsed is logged without its bytes |
| `ORDER_AMOUNT_MAX` | `100000` | Runtime key. The largest amount of one order, in credits (1 to 1 000 000) |
| `MAX_OFFERS_PER_SIDE` | `10` | Runtime key. The most offers the market maker may rest on one side of a market (1 to 50) |
| `ORDERS_ENABLED` | `true` | Runtime key. `false` pauses new orders and sales; quotes and the internal API keep working |
| `USER_TRADES_PER_DAY_MAX` | `300` | Runtime key. The most trades, buys and sales together, one trader makes in 24 hours (1 to 1 000 000) |
| `TENANT_TRADES_PER_DAY_MAX` | `1000` | Runtime key. The most trades of a whole organization in 24 hours (1 to 1 000 000) |
| `RUNTIME_CONFIG_FILE` | none | Path of the watched runtime file (the chart sets `/etc/trading/runtime/runtime.env`); without it no file is watched |
| `RUNTIME_CONFIG_POLL_MS` | `10000` | How often that file is read again (1000 to 3 600 000) |
| `SHUTDOWN_DELAY_MS` | `5000` (`0` when `APP_ENV=local`) | Drain time after SIGTERM (0 to 15000), see "Shutdown" |
| `SEED_CREDITS` | empty | Local runs only: test credits to grant at startup, comma-separated `<tenantId>/<userId>=<credits>` (UUID tenant, 1 to 1 000 000 credits). Each entry is granted once. Refused unless `APP_ENV=local` |

### Runtime configuration

Six keys (`LOG_LEVEL`, `ORDER_AMOUNT_MAX`, `MAX_OFFERS_PER_SIDE`, `ORDERS_ENABLED`, `USER_TRADES_PER_DAY_MAX`,
`TENANT_TRADES_PER_DAY_MAX`) change without a restart. The order is: defaults, then the watched file, then environment variables. A key set in the environment always wins, and the
file's value for it is ignored and logged. A key that comes from a file in `SECRETS_DIR` is only the value at start: the
watched file wins over it.

- The file holds `KEY=value` lines; blank lines and lines starting with `#` are skipped, and the last of a repeated key
  counts. The service reads it at start and then every `RUNTIME_CONFIG_POLL_MS`.
- A key the file leaves out takes its startup value, so deleting a line undoes an override.
- A value that is invalid (`ORDERS_ENABLED=flase`, `ORDER_AMOUNT_MAX=5O`) keeps the value in force, not the startup
  value, so a typo never lifts a pause. At startup nothing is in force yet: an invalid `ORDERS_ENABLED` then counts as
  `false` and is logged, and the other keys take their startup value. In the environment an invalid value stops the
  start. A misspelled key name is only logged.
- A missing or unreadable file never stops the service: it keeps its settings and logs the problem once.

In the chart the six keys are the `runtime` block of the values. They are rendered into a second ConfigMap,
`<release>-runtime`, which the Pods mount as the directory `/etc/trading/runtime` (never as a `subPath`, which would not
update). The Deployment's checksum annotation leaves it out on purpose: a change reaches the running Pods within about a
minute and does not restart them. The six keys live only there, so a value never has two sources.
`ORDERS_ENABLED=false` pauses trading in an incident without a deploy.

**Changing a runtime key in the cluster.** Argo CD runs the chart, so a key changes in Git: a pull request in the
repository [`deployments`](https://github.com/RSO-ekipa10/deployments) sets `runtime.<KEY>` under `settings` of `trading` in
`apps/values.yaml`, with the value in quotes. A change made by hand in the cluster is undone.

## API

The contracts are written first, in [`contracts/`](contracts): [`openapi.yaml`](contracts/openapi.yaml) (public API),
[`internal.openapi.yaml`](contracts/internal.openapi.yaml) (internal API for markets, payments and the market maker),
both OpenAPI 3.1, and [`asyncapi.yaml`](contracts/asyncapi.yaml) (the events trading publishes and reads), AsyncAPI 3.0.
The tests check the code against them: every answer of the web tests of both ports is passed through the contract of its port.

## Units

- **`amount` is whole credits**, as payments and markets carry it (1 credit = 1 EUR cent, 1 to 1 000 000): deposits,
  withdrawals, funding and the amount of an order.
- **Every other quantity is an exact integer in micro-units**, and its field ends in `Micro`: microcredits (1 credit =
  1 000 000), microshares (1 share = 1 000 000; a winning share pays exactly 1 credit) and prices in microcredits per
  share, `10000` (0.01) to `990000` (0.99) in steps of `10000`. All of them fit in a JSON safe integer. Money and
  shares are never floating point (ADR-055).
- A buy **spends exactly its `amount`**. A conversion that cannot be exact rounds in favour of the market's bot account,
  never in favour of the person asking, by less than one microunit per fill. Withdrawals take whole credits.
- Credits and shares live in a ledger of event streams, one per user account and one per market's bot account. A pure
  `evolve` folds the events of a stream and refuses any balance or holding below zero (ADR-056).

## Public API

Port 8080 (`PORT`), reached through the gateway under the prefix `/v1/trading`. Every endpoint needs a user's bearer
token; the contract is [`contracts/openapi.yaml`](contracts/openapi.yaml).

| Endpoint | Who | Answers |
|---|---|---|
| `GET /v1/trading/quote?marketId=&side=&amount=` | trader, tenant admin | What `amount` credits would buy now: shares, cost, average and worst price, the fills and the `tradeSequence` the quote was made on. `409 market_not_open`, `409 insufficient_liquidity` with the largest whole `maxAmount` the offers can take |
| `POST /v1/trading/orders` | trader | Buys `side` (`YES` or `NO`) of `marketId` for exactly `amount` credits from the cheapest offers, all or nothing. `Idempotency-Key` is required (8 to 128 visible ASCII characters). `201` bought, `200` a repeat of a key that completed before |
| `GET /v1/trading/sale-quote?marketId=&side=&sharesMicro=` | trader, tenant admin | What a sale of `sharesMicro` microshares of `side` would return now: the `proceedsMicro`, the price per share and the cost and fills of the other side. `409 market_not_open`, `409 insufficient_liquidity` with the most shares `maxSharesMicro` |
| `POST /v1/trading/sales` | trader | Sells `sharesMicro` microshares of `side` held in `marketId`, all or nothing. `Idempotency-Key` as for an order, from the same keys of the caller. `201` sold, `200` a repeat |
| `GET /v1/trading/portfolio?limit=` | trader, tenant admin | The caller's `balanceMicro`, the `withdrawableCredits` a withdrawal could take now, the `positions` with the market's question, status and close time, the `recentTrades` (buys and sales, told apart by `kind`) and `payouts` (newest first, at most `limit` each, 1 to 100, default 20) and, for a tenant admin, the `fundedMarkets` with what each returned at settlement (`null` for a trader). A user without an account sees zeros |

The body of an order is `{marketId, side, amount, maxAveragePriceMicro?}`, and unknown fields are `400`. With
`maxAveragePriceMicro` the order is refused with `409 price_limit_exceeded`, carrying a fresh `quote`, when its average
price would be higher.

The body of a sale is `{marketId, side, sharesMicro, minProceedsMicro?}`. Selling S shares of one side buys S shares of
the other side from the bot's offers and redeems the S pairs for 1 credit each, so the proceeds are S less what those
shares cost. With `minProceedsMicro` the sale is refused with `409 proceeds_below_minimum`, carrying a fresh `quote`,
when it would return less; a sale that would return nothing is always refused.

The user token follows token contract v2, where a user may belong to several organizations (the tenants):

- **Tenant.** The claim `AUTH_TENANT_CLAIM` names exactly one organization, and its alias is the tenant id (a UUID). A
  token that names several is `401`; one that names none, or an alias that is no UUID, is `403`.
- **Role.** The role is the caller's group in that organization: exactly one entry, `/trader` or `/tenant-admin`. No
  group, both, an unknown one or a claim of another shape is `403`. The realm roles `trader` and `tenant-admin` are not
  read; a token that has only those is `403`.
- **Platform admin.** `platform-admin` stays a realm role (`AUTH_ROLES_CLAIM`). It is `403` on every trading endpoint,
  also when the token names an organization.

A tenant admin may ask for quotes but never orders or sells (`403`). The tenant always comes from the token, never
from the request.

- `401`: the token is missing or wrong (expired, bad signature, wrong issuer or audience, unknown key).
- `409` on an order: `market_not_open` (not open, not funded or past its close time), `insufficient_credits`,
  `insufficient_liquidity`, `price_limit_exceeded`. On a sale: `market_not_open`, `insufficient_shares` (with
  `heldMicro`), `insufficient_liquidity`, `proceeds_below_minimum`. A refused request is not stored under its key,
  so the key can be used again once the cause is gone.
- `403 tenant_suspended` on an order or a sale: the organization is suspended (see "Suspended organizations").
- `422 idempotency_key_reused`: the same key with another body. A key belongs to its user.
- `429 too_many_trades` with `Retry-After` on an order or a sale: the trader or the whole organization has made the
  trades that 24 hours allow (`USER_TRADES_PER_DAY_MAX`, `TENANT_TRADES_PER_DAY_MAX`; see "How the ledger works").
- `503` with `Retry-After`: the request may simply be repeated. The token's signing key is not at hand and cannot be fetched
  (`identity_provider_unavailable`; keys once fetched stay in use for an hour while the identity provider is away), the tenant is still being set up here (`tenant_not_ready`), the ledger kept
  changing under the request (`concurrent_update`), trading is paused (`orders_paused`, runtime key `ORDERS_ENABLED`) or
  the database is out of reach or too busy (`database_unavailable`). After the last one an order or a sale may have been
  executed, because the answer to its commit can be what got lost: the repeat with the same `Idempotency-Key` gets the
  result and never trades twice.
- An amount above `ORDER_AMOUNT_MAX` is `400`; the setting does not limit sales. A retry of an order or a sale that
  already went through answers `200` with the stored result, even after the maximum was lowered, trading was paused, a
  limit of trades was reached or the organization was suspended.

## Suspended organizations

The platform admin can suspend an organization. The tenants service then publishes `TenantSuspended`, and
`TenantReactivated` when it works again; trading keeps each tenant's status from them (see "Consumed events").

While a tenant is suspended, `POST /v1/trading/orders` and `POST /v1/trading/sales` answer `403` with the code
`tenant_suspended` (`urn:chance:problem:tenant-suspended`) and nothing is traded. The refused request stores no key, so
it can be sent again after the reactivation. A key that completed before still answers `200` with its stored result:
nothing is traded a second time.

Everything else keeps working, so members can still see their credits and withdraw them: quotes and the portfolio,
deposits, the debit and the refund of a withdrawal, settlement of a resolved market, funding a market, and the market
maker's routes on the internal port. The status is read when a request arrives, so a suspension holds from the next
request on and a reactivation lifts it the same way.

## Internal API

Markets, payments and the market maker call the internal API on its own port (8081, `INTERNAL_PORT`); the gateway never routes to it. It is
described in [`contracts/internal.openapi.yaml`](contracts/internal.openapi.yaml).

Callers present the token of the identity provider's client-credentials grant. It is checked like every bearer token
(signature, issuer, expiry) against `INTERNAL_AUTH_AUDIENCE`, and the claim `INTERNAL_CLIENT_CLAIM` names the service.
Each endpoint admits exactly one service, and the tenant is never read from the token. `401` is a token that is missing
or wrong (with `WWW-Authenticate`), `403` another service or a token of a user, `503` with `Retry-After` when the signing
keys cannot be fetched or the database cannot be used (`database_unavailable`). The latter is never a refusal: a funding
or a debit may have been committed, and the repeat under the same id gets the stored result. New offers may have been
stored as well. They have no key but can be sent again as they are: the whole list is replaced, and after a trade in
between the answer is `409 stale_sequence`, so the bot reads the book first.

| Endpoint | Client | Answers |
|---|---|---|
| `POST /v1/internal/market-funding` | `markets` | `201` funded, `200` for a repeat, `409 insufficient_credits` or `market_closed`, `422` for a market funded before with other values, `400` |
| `POST /v1/internal/debits` | `payments` | `200` debited, `409 insufficient_credits`, `422` for a withdrawal id used with other values or for another tenant, `400` |
| `GET /v1/internal/markets?status=open&limit=&cursor=` | `market-maker` | The open markets of every tenant, by tenant id and then market id; cursor paging, 100 by default and at most 500. A tenant whose schema cannot be read is left out, with an error in the log |
| `GET /v1/internal/markets/{marketId}/bot-book` | `market-maker` | The bot account's holdings, its resting offers, `tradeSequence`, `offersPricedOnSequence` and `maxOffersPerSide` (the `MAX_OFFERS_PER_SIDE` in force, so the bot quotes no more levels than trading accepts) |
| `PUT /v1/internal/markets/{marketId}/bot-orders` | `market-maker` | Replaces the bot's offers, `{basedOnSequence, offers}`. `409 stale_sequence` after a trade (read the book again), `409 market_not_open` (stop quoting), `409 insufficient_holdings`, `400` for an invalid book or `crossed_offers` |

A funding takes `amount` credits from the creator and turns them into pairs held by the market's bot account. The
`Idempotency-Key` is required and must equal the market id. Only a completed funding is stored under it: a refusal leaves
nothing behind, and the same request may be made again once the credits are there. `MarketFunded` goes to the outbox.

A debit is idempotent by its `withdrawalId`; the optional `Idempotency-Key` must equal it. Both answers, the debit and the
refusal for too few credits, are final and stored under the id. Payments' events are applied too: a deposit is credited
once per deposit id, and a failed withdrawal is refunded with exactly what the debit took, announced by
`WithdrawalRefunded`.

The bot's offers are the only ones traders can buy from. The market is named in the path, and its tenant comes from the
market directory, never from the token. `basedOnSequence` is the `tradeSequence` of the book the offers were priced on,
the number of trades of the market; `offersPricedOnSequence` is for information only, because a fill leaves it as it
was. Offers are accepted while the market's copy is `funded` or `open`: markets funds a market before it announces
`MarketOpened`, so the market maker may quote before this service has handled that event. Per side, the offered shares
may not exceed the bot's holding plus its credits (each credit can become a pair), so a book can always be filled, and
the cheapest YES and the cheapest NO together must cost at least one credit. At most `MAX_OFFERS_PER_SIDE` offers rest on
a side, a limit read again on every call. An empty list cancels every offer.

## gRPC debit

Payments can make the debit of a withdrawal over gRPC as well: `chance.trading.v1.Debits/DebitCredits` on `GRPC_PORT`
(8082), plain HTTP/2 inside the cluster. [`contracts/trading-debit.proto`](contracts/trading-debit.proto) is the
contract, and the server loads that file at start. The call runs the same use case as `POST /v1/internal/debits`, so
both share one idempotency store keyed by the withdrawal id: a call that got no answer over one may be repeated over the
other and debits nothing twice.

- The caller sends the service token of `payments` as `authorization: Bearer <token>` metadata. It is checked as on the
  internal port, and every other client is refused.
- Clients dial `dns:///trading-grpc.<namespace>.svc.cluster.local:8082` with the `round_robin` policy. `trading-grpc` is
  a headless Service, so the name resolves to every ready Pod, in prod to both, and `round_robin` spreads the debits over
  them. Through `trading`, one long-lived HTTP/2 connection would pin all calls of a client to one Pod. The server ends a
  connection after about five minutes (`grpc.max_connection_age_ms`; calls in flight get 30 seconds more), so a client
  resolves the name again and finds the new Pods after a rollout.
- The server also has the standard `grpc.health.v1.Health` service ([`contracts/health.proto`](contracts/health.proto)),
  without a token. `Check` answers `SERVING`, and `NOT_SERVING` from the start of the drain on SIGTERM: the Pod still
  answers calls, but new ones belong elsewhere. `Watch` and `List` answer `UNIMPLEMENTED`.
- The status codes follow the REST answers and are listed in the proto, with the trailing metadata
  `chance-problem-code` (the `code` of the problem), `retry-after` and `x-correlation-id`. A database that cannot be used
  is `UNAVAILABLE` with `database_unavailable`: whether the credits were taken is not known, and payments asks again.
- A caller should set a deadline. A call that is cancelled or past its deadline before the debit starts does nothing; a
  debit that has started is finished.

A local run can be called with [grpcurl](https://github.com/fullstorydev/grpcurl), from the repository's root and with
`TOKEN` holding a service token of `payments`:

```bash
grpcurl -plaintext -import-path contracts -proto trading-debit.proto -H "authorization: Bearer $TOKEN" \
  -d '{"withdrawal_id":"018f3c1e-7a00-7000-8000-000000000001","tenant_id":"018f3c1e-7a00-7000-8000-0000000000aa","user_id":"user-1","amount":100}' \
  localhost:8082 chance.trading.v1.Debits/DebitCredits
grpcurl -plaintext -import-path contracts -proto health.proto localhost:8082 grpc.health.v1.Health/Check
```

## How the ledger works

Credits and shares are not stored as numbers that change. Every movement is an event appended to a ledger, and balances
and positions are a projection of those events that can be rebuilt from them.

- **Streams.** `account:<userId>` holds a user's credits and positions. `bot:<marketId>` is the account of a market's
  bot; its owner is the market's creator. A stream's events have the versions 1, 2, 3 and so on, and an append names the
  version it expects the stream to be at.
- **Event types.** On user streams: `CreditsGranted` (test credits), `DepositCredited`, `WithdrawalDebited`,
  `WithdrawalRefunded`, `MarketFundingPaid`, `SharesBought`, `SharesSold`, `PositionSettled`, `PositionRefunded`,
  `HoldingsReturned`, `PairsRedeemed`. On bot streams: `BotFunded`, `BotSharesSold`, `BotSettled`, `BotVoided`,
  `BotHoldingsReturned`, `PairsRedeemed`. These types stay inside the service; the events other services read are
  separate ones.
- **Append-only.** The ledger table refuses `UPDATE`, `DELETE` and `TRUNCATE` with a trigger, whichever statement or tool
  sends it. The trigger is a guard against mistakes and against the service's own code paths: the one database
  role owns the table and could drop the trigger, so someone who holds the credentials is not stopped (ADR-056). A
  migration owner role next to a login role that may only `SELECT` and `INSERT` would close that gap.
- **No double booking.** A version can be taken once per stream, and an event type with a business key (a grant id, a
  deposit id, a withdrawal id, a market id) can be written once. An append that loses either race fails with a
  conflict and the request is decided again from the new state; after three tries it answers
  `concurrent_update` (503).
- **Buying.** A buy takes the cheapest offers of a side up to exactly `amount` credits, all or nothing, and first makes
  the pairs the bot account lacks from its credits. One order is one trade: a `SharesBought` on the trader's stream, a
  `BotSharesSold` on the bot's, the market's trade sequence plus one and one `TradeExecuted` in the outbox. The locks
  are taken in one order (the market's row, the bot account, then the trader's account), so two orders never sell one
  offer twice or overdraw an account. A refused order leaves nothing behind, its `Idempotency-Key` included.
- **Selling.** A sale is one `SharesSold` on the trader's stream and a `BotSharesSold` of the other side on the bot's,
  in one transaction with the same locks as a buy. One event covers the purchase and the redemption, so a trader without
  credits can sell: a purchase recorded on its own would take the balance below zero.
- **Limits per day.** Every trade is an event in the stream `TRADING`, which all organizations share, so a flood of tiny
  trades of one of them would hold up the events of all. A trader and an organization therefore have a limit of trades in
  any 24 hours, checked for a new key. The trader's are counted under the lock of the trader's account, which every trade of
  that user takes anyway. The organization's are counted without a lock, so trades in different markets do not wait for each
  other; only when at most 100 are left does a trade take an advisory lock of its organization until it commits, so that
  the last ones take turns, in one Pod or in two. A trade that counted before that and commits late is not seen, so an
  organization can pass its limit by the few trades that were running at that moment. A user's limit is exact.
- **Replay.** Folding the events of a stream gives its balance and positions; the stored projections must equal that.
  `ReplayLedger` compares them, or rebuilds them from the ledger, and the use-case tests check the comparison after
  every scenario. `npm run replay` does it for the database (see "Commands").

## Storage

PostgreSQL 18 holds everything. The schema `shared` has what no tenant owns: the tenant registry, the outbox, the inbox,
the directories that tell which tenant a market or a withdrawal belongs to, and the parked events. Every tenant has a
schema of its own, `tenant_<32 hex digits of its id>`, with the ledger, the accounts and positions, the market copies,
the bot's offers and the idempotency keys, so a query that forgets its tenant cannot reach another tenant's rows.
Constraints repeat the rules of the code as the last guard: a negative balance, a second booking of one business
key, a bot event on a user stream or an off-grid price is refused by the database as well.

The SQL files are in [`migrations/`](migrations), `shared/` and `tenant/`, numbered `001_`, `002_`, ... and run in that
numeric order. Nothing runs in an existing file twice: each schema records every applied file with a checksum in its own
`schema_migrations` table, and a file that was edited after it ran stops the start. Changes go into a new file.
A file waits at most 2 seconds for a lock (`lock_timeout`), because an `ALTER TABLE` that waits for a table also blocks
every query that comes after it, those of the version still serving included; its schema then stays as it was.

- **At start** the service migrates `shared` and then every registered tenant schema, all under one advisory lock, so
  several Pods that start together take turns and the later ones find nothing to do. The public port listens first
  and the probes answer 503 until the migrations are done. A run that fails, because the database is not up yet or a
  file did not get its lock, is tried again, twenty tries in all, three seconds apart, and then the start fails. A
  try waits up to 3 seconds to connect and up to 25 for the lock while another Pod migrates, so all of them can take
  almost 11 minutes, and the startup probe of the chart waits longer than that. What fails for one tenant holds up no
  other: the rest are migrated first. A registered tenant whose schema is gone gets no empty one, since the loss has to
  show: one line of level error with `needsPerson: true` names it.
  All schemas are looked through again 30 seconds, 2 minutes and 10 minutes after the start, because a Pod of the older
  version may have made a new tenant during the update. The internal and the
  gRPC port and the background work (relay, consumers) start after the migrations.
- **A new tenant** (`TenantCreated`, or the first call of a trusted service that names it) gets its schema, its tables
  and its registry row in one transaction under the same lock; if the transaction fails, no schema is left behind. A
  funding or a debit whose tenant could not be set up in time is answered with `database_unavailable`.
- **A removed tenant.** The registry is read at every use of a tenant, so one that an operator removed while the service
  runs is `503 tenant_not_ready` in every Pod. An event that was handled before and is read again does not bring it back,
  since the inbox still knows it. A new event or a call of a trusted service that names it does set it up again, empty and
  active: nothing here tells it from a tenant whose `TenantCreated` is still on its way.
- **On first use** a process also brings the schema of a tenant it has not touched yet up to date, because a Pod of an
  older version may have provisioned that tenant during a rollout. It reads the schema's `schema_migrations` first and
  takes the migration lock only for a schema that is behind. When a missing file does not get its lock, the caller is
  told to try again (`503`, gRPC `UNAVAILABLE`).
- **Connections.** Every connection of the pool has an error listener from the moment it opens, and one that failed while
  it was checked out is destroyed instead of returned, so a database that drops a connection costs a request and never
  the process.
- **Limits.** The database ends a statement after 5 seconds, a wait for a row lock included. When it says nothing at all
  (it hangs, or the network is gone), the service gives up a second later and closes the connection. A transaction
  nobody goes on with ends after 10 seconds. The caller gets `database_unavailable`. A file of the migrations may take 5
  minutes and a wait for the migration lock 25 seconds, so a long migration is not cut off.

## The market copy

The service keeps its own row for each market, filled from what the markets service announces. `MarketOpened`,
`MarketClosed` and `MarketResolved` each carry the market's version, and the copy changes only for a version higher than
its own, so repeats, late events and any order of arrival leave the same result. A funding may create the row before
`MarketOpened` does, and the opening then fills in the question and the times. A market belongs to one tenant for good:
the first tenant seen for a market id is the owner, and another tenant naming it is refused.

Closing or resolving a market cancels the bot's offers. Every event is recorded in the inbox in the same transaction as
its effect, so a repeated delivery is answered `duplicate` and does nothing.

## Settlement

When `MarketResolved` arrives, the market is settled in the same transaction. The ledger's business keys and the copy's
`settledAt` both turn a second settlement away, and `MarketSettled` goes to the outbox with the totals.

- **YES or NO.** Each winning share pays one microcredit to its holder, the bot account's shares included, and what the
  bot account then holds goes back to the creator. Losing shares are worth nothing.
- **INVALID.** The market is cancelled: every share is voided, the bot account's included, each trader gets back what it
  paid into the market and has not taken out (from the ledger: the cost of its buys less the proceeds of its sales,
  never below zero) and the creator gets the rest. A trader who sold part of a position is refunded the difference, not
  the price of the shares it still holds; one who sold everything at a loss is refunded the loss. Before anything is
  written the market has to add up: the bot account's credits plus one microcredit per share pair equal the funding plus
  the traders' net payments. If they do not, nothing changes and the event is parked after its deliveries.
- **Shortfall (ADR-060).** A trader who took out more than it paid keeps the profit. If that leaves the market with less
  than the other traders are owed, each refund is cut in proportion and rounded down, and the creator gets only the
  microcredits the rounding leaves over.

## Events

Trading publishes to the JetStream stream `TRADING` (subjects `chance.trading.<Event>.<tenantId>`), as CloudEvents 1.0 in
structured JSON. [`contracts/asyncapi.yaml`](contracts/asyncapi.yaml) has the payloads.

| Event | Written when |
|---|---|
| `MarketFunded` | the creator's funding became share pairs in the bot's account |
| `TradeExecuted` | a trader bought from the bot's offers, or sold (`kind`); a sale is described as the buy of the other side it makes |
| `MarketSettled` | a resolved market paid its winners (or refunded its traders) and returned the bot's holdings |
| `WithdrawalRefunded` | the credits of a failed withdrawal went back to the user |

An event is written to the table `shared.outbox` in the same transaction as the ledger entries it reports, so it exists
if and only if they do. The relay in the service reads the outbox and publishes it, which has these consequences:

- **Order.** Rows go out in the order they were written, one instance at a time. The relay takes an advisory lock on a
  connection of its own for the poll and reads a batch (50 rows) with no transaction open, so a slow broker holds nothing
  in the database. It marks each row after its publish; the first refusal ends the batch, counts an attempt on that row
  (`attempts`, `last_error`) and makes the relay wait longer, up to 30 seconds. A second Pod that does not get the lock
  does nothing in that poll.
- **At least once.** A crash between the publish and the mark sends the row again. The event id is the message id, which
  the broker drops inside its two minute duplicate window, and it is the id every consumer keeps in its inbox.
- **Broker down.** The service starts and serves without NATS: the connection is made on first use and again after a
  failure, and the events wait in the outbox. A stream that is gone (a broker that came back with an empty disk) is made
  again: the publish that finds nobody gives the connection up, and the next try opens one.
- **Size.** The stream holds at most 384 MiB, which the broker sets aside from its store of 1 GiB, so a flood of trades
  takes no room from the other services. A full stream refuses new messages: the events wait in the outbox, and the relay
  tries again until older messages have passed the max age.
- **Retention.** The stream is created, or brought to its size and `STREAM_MAX_AGE_DAYS`, on every connection (a shorter
  age deletes older messages). Once an hour the relay deletes published rows older than that, inbox entries older than it plus a day,
  and the idempotency keys of orders older than seven days in every tenant; funding and debit keys stay. Each of the
  three deletions fails on its own, with a warning in the log, and the others still run.

Without `NATS_URL` (a local run) the events are logged and not kept.

### Consumed events

Three durable pull consumers, all named `trading`, read the streams of the other services from their first message.
Each acknowledges a message only after the use case has committed, so a crash repeats the message and never loses it;
the inbox entry (`shared.inbox`) is written in the same transaction, so a repeat changes nothing.

| Stream | Subjects | What trading does |
|---|---|---|
| `TENANTS` | `chance.tenants.TenantCreated.*`, `chance.tenants.TenantSuspended.*`, `chance.tenants.TenantReactivated.*` | `TenantCreated` registers the tenant and creates and migrates its schema; the other two set its status |
| `MARKETS` | `chance.markets.>` | `MarketOpened`, `MarketClosed` and `MarketResolved` update the market copy; a resolution also settles the market. Other types are acknowledged and skipped |
| `PAYMENTS` | `chance.payments.DepositSucceeded.*`, `chance.payments.WithdrawalFailed.*` | A deposit credits the user once, a failed withdrawal refunds the debit once |

- **Unknown tenants.** The senders are trusted services, so an event for a tenant trading has not seen provisions it on
  the spot, whether or not `TenantCreated` came first. `TenantCreated` later finds it provisioned.
- **Tenant status.** `TenantSuspended` and `TenantReactivated` carry `data.statusVersion`, which counts the tenant's status
  changes. The registry (`shared.tenant_registry`) keeps `status` and `status_version`, and an event applies only when
  its version is above the stored one, so a late or repeated event changes nothing. A tenant no event has touched is
  `active` at version 0. The event is noted in the inbox under the name `tenant-status`. One without a whole
  `statusVersion` above 0 is skipped as malformed.
- **Poison messages.** A body that is not JSON, not a CloudEvent 1.0 or not usable is logged and acknowledged; a second
  delivery would change nothing.
- **Lines for a person.** What only a person can put right is one line of level error with `needsPerson: true`, on which
  an alert can listen: a poison message, a parked event, a `WithdrawalFailed` for a withdrawal that was never debited or
  that differs from its debit, a `MarketResolved` that contradicts the stored outcome, and a tenant whose schema is gone.
  It comes once for each case, not at each try, and names no user: the ids in it lead to the rest. Only the lost schema is
  named by every Pod, and again after every start, until it is back. A poison message is kept nowhere else, so its line has
  `streamSequence` and `subject`, by which it can be read from the stream while the stream still holds it.
- **Failures.** A use case that fails is delivered again after five seconds. The broker never drops a message (no
  delivery limit), so the consumer parks the one that fails at its twentieth delivery or later: it stores the body in
  `shared.parked_events` with the reason and acknowledges it, and the rest of the stream goes on. An event that fails
  only because the service is busy is never parked and stays on the broker until it passes: the database is out of reach
  or too slow, a lock is taken (by `replay`, for example), or the tenant is still being set up.
- **One at a time.** A consumer asks for the next message only when it is done with the one before. One that waited here
  behind a slow message would run out of its 30 seconds and be delivered again.
- **Parked events.** `npm run parked` lists them and `npm run parked -- --retry` runs each again through the handler of its
  consumer, deleting the ones that are then acknowledged (see "Commands").
- **Consumer settings.** The consumer is declared again at every connect, so a durable consumer that an older version made
  with fewer subjects gets all of them. It keeps its position, though: run this version before the first suspension, or
  a `TenantSuspended` published while an older one was running is not delivered.
- **Start order.** The service serves without the broker. A stream that does not exist yet (its owner starts later), a
  refused connection or a consumer that cannot be made is logged and tried again every five seconds.
- **A vanished stream or consumer.** The reading ends, and the consumer is made again as at the start. It then reads the
  stream from its first message once more, and the inbox turns away what was handled before.
- **A refused consumer.** While the broker refuses a consumer that has not read since the start (its settings clash with
  what the broker holds), the Pod is not ready, so a rollout stops there and the version before goes on. A broker that
  is away or busy, a missing stream and a consumer that has read before do not count. Until the first attempt of every
  consumer has ended, in whatever way, the Pod is not ready either.

## Two replicas

In prod two Pods run the same process, and no use case keeps a state or a lock of its own in memory: what has to be
exclusive is decided in the database.

- **Requests and gRPC debits**: any Pod takes any of them. Row locks, the versions of the ledger and the idempotency keys
  decide between two Pods as they do between two requests of one.
- **Outbox relay**: both poll, and a session advisory lock lets one read and publish at a time, which keeps the order.
  The lock ends with its connection, so the other Pod goes on when one is lost. After the loss of a whole node the
  database notices only when TCP keepalive gives up on the connection; until then events are late, not lost.
- **Consumers**: both pull from the same durable consumers and the broker gives a message to one of them. The inbox and
  the ledger's business keys make a second delivery change nothing.
- **Housekeeping**: both delete what is past its age once an hour, in batches; the second finds nothing left.
- **Migrations and new tenants**: one advisory lock, so the Pods take turns.
- **Runtime file**: each Pod reads its own mount, so after a change the two may differ for up to about a minute, for
  example with `ORDERS_ENABLED=false`: one still takes orders while the other refuses them.

## Health probes

On the public port, without a token:

| Path | Answers 200 when | Otherwise |
|---|---|---|
| `GET /health/startup` | the migrations are done | 503 `starting` |
| `GET /health/ready` | the migrations are done, the service is not shutting down, its consumers were tried once and none is refused (see "Consumed events") and the store answers | 503 `starting`, 503 `shutting_down`, or 503 `not_ready` when a consumer is refused or not tried yet or the store does not answer |
| `GET /health/live` | the process runs | |

Errors are problem details (RFC 9457, `application/problem+json`). Every answer under `/v1/` carries
`Cache-Control: private, no-store`; the probes do not.

## Metrics

`GET /metrics` answers in the Prometheus text format on `METRICS_PORT` (9464), a listener of its own that answers 404 to
every other path. No API port serves it, so the gateway has nothing to route there.
[`src/adapters/metrics/metrics.ts`](src/adapters/metrics/metrics.ts) is the same module in every Node service of the
platform (prom-client 15).

| Series | Type | Labels |
|---|---|---|
| `http_requests_total` | counter | `method`, `route`, `status_code`, `tenant` |
| `http_request_duration_seconds` | histogram, prom-client's default buckets | `method`, `route`, `status_code` |
| `service_info` | gauge, always 1 | `version`: the commit that runs, or `unknown` |
| `trading_trades_total` | counter | `kind` |
| `trading_orders_refused_total` | counter | `kind`, `reason`, `market_status` |
| `outbox_oldest_event_age_seconds` | gauge | none |
| `db_pool_connections` | gauge | `state`: `total` (all the pool holds, at most `DATABASE_POOL_MAX`) or `idle` |
| `db_pool_waiting_clients` | gauge | none |
| `process_*`, `nodejs_*` | prom-client's default process metrics | |

- `status_code` `499` is a request whose connection closed before its answer was complete, with the time until then: the
  user closed the page, or the gateway or a calling service stopped waiting. The work goes on: an order whose client is
  gone is executed all the same, and a repeat with the same `Idempotency-Key` gets its answer.
- The HTTP series cover the public and the internal port. **gRPC calls are not in them**: a debit over gRPC shows only
  in the logs.
- `route` is the route's template (`/v1/trading/orders`), or `unmatched` when no route matched, so an id or a raw URL
  never becomes a label value. A URL that
  Fastify cannot route (400 for a broken percent-encoding, 414 for a path parameter over 512 characters) is answered
  before any hook and counts as `unmatched` too.
- `tenant` is the organization of the user token the service verified, or `none`: no token, a rejected one, one without
  an organization, or a service's token on the internal port. It is never read from a header or the body.
- The duration histogram has no `tenant` label. A histogram is 14 series for each combination of labels, and anybody can
  create a tenant.
- `trading_trades_total` counts executed trades: `kind` is `buy` (`POST /v1/trading/orders`) or `sale`
  (`POST /v1/trading/sales`). An answer repeated from its `Idempotency-Key` trades nothing and is not counted.
- `trading_orders_refused_total` counts refused orders and sales, both by `kind`. `reason` is the `code` of the problem
  the caller got (`insufficient_credits`, `orders_paused`, ...), `internal_error` for a fault of the service, and
  `market_status` is the market's status (`funded`, `open` past its close time, `closed`, `resolved`) when `reason` is
  `market_not_open` and the refusal is about the status, else `none`. A trade that ended with `503 database_unavailable`
  is in neither counter, because it may have been executed; it is in the HTTP series. A request refused before the use case runs (no
  token, not a trader, a body the schema rejects) is only in the HTTP series.
- `outbox_oldest_event_age_seconds` says whether the events get out: how long the first unpublished one has waited, 0 or
  below a second as a rule. While it grows, the other services hear nothing of trades, settlements and refunds. The
  database is asked at every scrape, also while the relay hangs; when it does not answer within a second, the series is
  missing from that scrape and the others are there. Every Pod reports the same outbox.
- The two pool series are read at every scrape and exist only with a database.

In the chart the port is `metrics.port`: it becomes `METRICS_PORT`, the container port `metrics` and the Pod annotations
`prometheus.io/scrape`, `prometheus.io/port` and `prometheus.io/path`. The Service does not expose it, and rendering
fails when it equals a port of the Service.

## Traces

A trace shows one request on its way through the services and where its time went. The service takes part with
OpenTelemetry (ADR-072); the folder [`src/adapters/tracing`](src/adapters/tracing/tracing.ts) is shared by the Node
services of the platform. Of the shared files only [`database.ts`](src/adapters/tracing/database.ts) differs here: it
leaves out a schema in quotes, which would name the tenant.

| Span | Made for | Attributes besides the status |
|---|---|---|
| `POST /v1/trading/orders` | each request of the two APIs, from its arrival to the end of its answer; one that Fastify refuses before it looks for a route (a URL that does not decode, an id that is too long) is named `POST` alone | `http.request.method`, `http.route`, `http.response.status_code`, `tenant.id` (of a user's checked token) |
| `GET identity` | each attempt of an HTTP call: the signing keys of the identity provider | `http.request.method`, `server.address`, `server.port`, `http.response.status_code` |
| `chance.trading.v1.Debits/DebitCredits` | each debit over gRPC | `rpc.system`, `rpc.service`, `rpc.method`, `rpc.grpc.status_code` |
| `process si.chance.markets.MarketOpened.v1` | each delivery of a consumed event, in the trace that the message names; one in which there is no event trading acts on is named `process` alone | `messaging.system`, `messaging.operation.name`, `messaging.operation.type`, `messaging.destination.name` (the subject), `messaging.message.id` (the event's) |
| `INSERT shared.outbox`, `SELECT accounts`, `COMMIT` | each statement: what it does and to which table (a tenant's without its schema), or which function it calls | `db.system.name`, `db.operation.name`, `db.collection.name` |
| `pool.connect` | the wait for a connection of the pool before a transaction; long ones mean that the pool is the bottleneck | `db.system.name` |
| `publish si.chance.trading.TradeExecuted.v1` | each attempt to publish an event, in the trace of the work that wrote it | as for `process` |

- **Where they go.** To `OTEL_EXPORTER_OTLP_ENDPOINT` with OTLP over HTTP, in batches every 2 s and beside the requests.
  Without it nothing is sent and the SDK is not loaded, but the trace of a caller (the W3C header `traceparent`) still
  goes on to the next service, so trading leaves no hole between two others.
- **A debit** goes on with the trace of payments over both transports, from the header or from the call's metadata; the
  proto and the messages know nothing of it.
- **An order is one trace**, from the caller through this service to whoever consumes its `TradeExecuted`. The table
  `shared.outbox` keeps the `traceparent` of the work that wrote an event, and the relay publishes the event in that trace,
  whenever it gets to it. The message has a `traceparent` of its own as a header beside `Nats-Msg-Id`, never in the event.
  It is one more value in an `INSERT` that is made anyway: the order's transaction has no statement more and holds its
  lock no longer. An event written without a trace, or by a version before the column, goes out without the header.
- **Consumed events** are handled in the trace that the message's header `traceparent` names. An event that comes again has
  a span for each delivery. A message without the header, or with one that cannot be read, is handled without a span.
- **From the log to the trace.** Every log line written inside a trace has `trace_id` and `span_id`; the logger adds them,
  not the code that logs.
- **What counts as failed.** An answer of `5xx`, a call that got none or `4xx` and up, a caller that hung up, an event that is
  given back or cannot be used. Over gRPC it is the statuses that are the server's failure, such as `UNAVAILABLE`; not a
  refusal like `FAILED_PRECONDITION`, and not `CANCELLED`, a caller that hung up. An order or a sale refused by
  `ORDERS_ENABLED=false` has its `503` in the span but no failure: somebody meant it.
- **All are kept**, unless the caller's `traceparent` says that its trace is not (the sampled flag). A request whose
  `traceparent` cannot be read, or comes twice, starts a new trace.
- **A store that is slow or gone** costs no request anything: at most 2048 spans wait, a batch is given up after 5 s and
  the shutdown waits 2 s for the last one. The log has one line when it starts and one when it is over, with the number of
  spans in the batches that were lost.
- **What is left out.** A failed span has the code or the class of the error (`error.type`), never its message:
  PostgreSQL repeats the value it could not read. No span has a statement or its values, a URL, a header, a user, an
  amount or an idempotency key. The ready-made instrumentations record some of these by themselves, which is why the few
  hooks here are the service's own.
- **No span** for the probes, the gRPC health check among them, for `/metrics` and for the polls of the background loops, and none
  from the three commands: an event that `npm run parked` runs again is handled without its trace.
- **In the chart** the address is the value `tracing.endpoint`, empty by default and rendered as
  `OTEL_EXPORTER_OTLP_ENDPOINT` when it is not. With it the NetworkPolicy lets the Pods reach
  `networkPolicy.egress.tempo`, by default the port 4318 of the namespace `monitoring`; the chart refuses a port that is
  not the endpoint's. The store may need a rule of its own that lets this namespace in.

## Shutdown

On SIGTERM (Kubernetes) or SIGINT the service shuts down in two steps, so that a rolling deploy does not fail requests
that were already on their way:

1. **Drain.** `GET /health/ready` answers 503 and the gRPC health check `NOT_SERVING` from this moment. The service
   keeps serving for `SHUTDOWN_DELAY_MS`, the time the load balancer needs to stop sending requests.
2. **Close.** The HTTP and gRPC servers stop accepting requests and finish the ones in flight (a gRPC call still running
   after 5 seconds is cut off), then the runtime file watcher and the metrics listener stop, the three consumers finish the message in hand, the
   relay finishes the batch it is publishing, the NATS connection is flushed and closed, the database pool ends, the
   last traces are sent and the process exits with `0`. If this takes more than 10 seconds after the delay, it exits with `1`.

The delay is limited to 15 seconds so that delay plus close ends inside the 30 second grace period of Kubernetes.

A signal during the start, for example while the service waits for the database, ends the process at once with `0`: no
Pod gets requests before it is ready, and a migration that is cut off is rolled back.

## Run locally

Node.js 24 is required. Without `DATABASE_URL` (a local run only) the service keeps all of its data in memory and registers
a tenant on its first use. With it, the service migrates the database at start and keeps its data there. Tokens are
verified in every environment, so a local run needs an identity provider on port 8081 (see "What it needs"); the
internal API listens on 8091 and gRPC on 8082:

```bash
npm ci
npm run build
APP_ENV=local SEED_CREDITS=018f3c1e-7a00-7000-8000-0000000000aa/user-1=5000 npm start
```

`SEED_CREDITS` grants test credits when the process starts; the data is gone when it stops.

To run against the real dependencies, [`compose.yaml`](compose.yaml) starts PostgreSQL 18 and NATS with JetStream, both on
the loopback address, with their data in volumes:

```bash
docker compose up -d
npm run build
APP_ENV=local DATABASE_URL=postgres://trading@localhost:5432/trading NATS_URL=nats://localhost:4222 npm start
docker compose --profile app up --build   # or the service itself in a container, on 8080, 8091 and 8082
```

With a database a tenant's schema appears when its `TenantCreated` event arrives, so run the tenants service against the
same NATS, or give `SEED_CREDITS` (or `npm run seed:credits`), which make the schema themselves. A user of a tenant that is
not there yet gets `503 tenant_not_ready`. The compose database has no password and is not published beyond the host.

Without `NATS_URL` the events trading writes are only logged and nothing consumes the events of other services, so the internal API takes them (with a broker the consumers do, and the route is gone): `POST /v1/internal/local/events` with one
CloudEvent in structured JSON (`TenantCreated`, `TenantSuspended`, `TenantReactivated`, `MarketOpened`, `MarketClosed`, `MarketResolved`,
`DepositSucceeded` or `WithdrawalFailed`) applies it as the consumer would and answers `{kind, result}`, for example
`{"kind":"deposit_succeeded","result":"credited"}`. A token of `markets`, `payments` or `market-maker` is enough. An
event the consumer would skip is answered `400` with the reason. The route does not exist outside a local run and is
not in the contracts.

## Commands

Three commands work on the database named by `DATABASE_URL`, the same one the service uses. They migrate it first, so they
run against a fresh database too. After `npm run build`, `npm run seed:credits`, `npm run replay` and `npm run parked` run
on the compiled code; inside the image the same commands are `node dist/seed-credits.js`, `node dist/replay.js` and
`node dist/parked.js`.

```bash
# Test credits for one user. The tenant's schema is made if it does not exist yet.
npm run seed:credits -- --tenant 018f3c1e-7a00-7000-8000-0000000000aa --user user-1 --amount 5000 --grant-id first-grant

# Compare every tenant's balances and positions with a replay of its ledger; --tenant limits it to one tenant,
# --rebuild replaces the stored projections with the replayed ones.
npm run replay
npm run replay -- --tenant 018f3c1e-7a00-7000-8000-0000000000aa --rebuild

# The events a consumer parked after twenty failed deliveries; --retry runs them again, --consumer picks one of
# tenant-created, market-events and payment-events.
npm run parked
npm run parked -- --consumer payment-events --retry
```

`seed:credits` grants once per grant id, so repeating a command with the same `--grant-id` prints `duplicate` and changes
nothing; without `--grant-id` every run grants again. It exits `0` when done and `2` for a bad argument or an invalid
tenant, user or amount (an amount is plain digits, and a bad one is refused before the database is touched).

`parked` prints one entry per parked event (consumer, stream sequence, subject, deliveries and the last error), or `No parked
events.`. With `--retry` each event runs through the handler of its consumer again and its row is deleted once the handler
acknowledges it; one that still fails, or whose consumer is unknown, stays. It exits `0` when nothing is left parked after
a retry or when it only lists, `1` when something is, and `2` for a bad argument.

`replay` prints one line per tenant (`tenant <id>: <events> events, <streams> streams, <n> differences`) and one line for
each difference. It exits `0` when every projection equals its replay and `1` when one differs or a tenant could not be
replayed, so it can run as a check. A difference is reported even when `--rebuild` then repairs it. While a stream's
events cannot be folded, nothing is rebuilt.

## What it needs

- An **identity provider** (Keycloak) whose realm issues the user tokens of contract v2 (the organization claim with its
  groups) and the service tokens: one client for each of `markets`, `payments` and `market-maker`, with the audience
  `INTERNAL_AUTH_AUDIENCE`.
- **Markets**, which funds each market on the internal port and announces `MarketOpened`, `MarketClosed` and
  `MarketResolved` on its stream `MARKETS`.
- **Payments**, which debits withdrawals over the internal port or gRPC and announces `DepositSucceeded` and
  `WithdrawalFailed` on `PAYMENTS`.
- **Tenants**, whose stream `TENANTS` carries `TenantCreated`, `TenantSuspended` and `TenantReactivated`.
- The **market maker**, which lists the open markets and reads and replaces the bot's book.
- **NATS** with JetStream, whose address is `NATS_URL`. Trading creates its stream `TRADING` itself.
- **PostgreSQL 18** with a database `trading` and a role that owns it, whose connection string is `DATABASE_URL`.
- The **API gateway**, which routes `/v1/trading` to the public port. The health paths and the internal API are not
  routed.

The organization secret `TRADING_ENV` has `DATABASE_URL` as its content; `deployments` turns it into the Secret
`trading-env`. The ledger's write protection is what the trigger gives (see "How the ledger works"); a migration owner
role and a login role with `SELECT` and `INSERT` only would add the rest.

The prod values install the NetworkPolicy, which the cluster enforces. When a Pod it names is renamed, check the labels
the policy selects by against the real Pods
(`networkPolicy.gatewayNamespaceLabels`, `gatewayPodLabels`, `internal.allowedApps`, `grpc.allowedApps` and the `egress`
block for PostgreSQL, NATS, the identity provider and DNS): a label that matches nothing cuts the service off from what
it needs. A managed PostgreSQL outside the cluster needs an `ipBlock` rule instead of a pod selector.

## Tests

```bash
npm run lint         # ESLint, including the layer rules below
npm run typecheck
npm test             # npm test -- --coverage for the coverage report (80 % threshold)
npm run test:integration   # needs Docker: a real PostgreSQL 18 per test file
```

`npm test` runs the unit tests of every layer, the web tests of both ports (real signed tokens, answers checked against
the OpenAPI files), the tests of the gRPC debit (a real client and server over HTTP/2) and the contract tests: every
documented status is provoked and validated, the published events are validated against the AsyncAPI file, and the
funding and debit calls are checked against the copies of markets' and payments' contracts in
[`contracts/external`](contracts/external). The PostgreSQL adapter, the NATS publisher and the NATS consumer are left
out of the coverage threshold, because only a server can run them; so are the three command line entry points, which
only read their arguments.

`npm run test:integration` starts PostgreSQL 18 and NATS with Testcontainers and is not part of `npm test`. Against NATS
it checks the stream and the consumers as the broker sees them, that three relays on one store put 30 events on the
stream in the order of writing, one at a time and each once, and that two instances share one durable consumer and
credit every deposit once. Against PostgreSQL it covers two relays that poll one outbox, one of them stopped halfway,
the migrations (order by number, checksums, several instances starting at once, a new tenant under load, a failed
provisioning leaving nothing behind), the spans of an order, the constraints of every table, each repository, a connection that dies in a
transaction, and the real use cases called at the same time on one market: orders with repeated keys, funding racing the
market's events, settlement racing orders, refunds racing withdrawals, a replay racing appends, repeated money events,
the market maker's replacement racing orders, and sales racing each other, orders, a replacement and the resolution.
After each race the tests check that no balance or holding is negative, that the credits are conserved, that the replay
finds every projection equal and that the database reported no deadlock.

## Layout

| Path | Holds | May import |
|---|---|---|
| `src/domain` | Units, the ledger's event streams, the market copy, the order book, settlement and the public event envelopes; pure rules, imports nothing outside | nothing outside the domain |
| `src/usecases` | The ports (interfaces) the other layers share, the use cases (provision a tenant, grant credits, replay the ledger, debits, payment events, fund a market, follow market events, list open markets, read and replace the bot's book, quotes, buy orders, sales and the portfolio), their errors and helpers | the domain |
| `src/adapters` | Implementations of the ports: the clock and id generator, the in-memory store, the PostgreSQL store with its migrator, the metrics module and the counters of trades, the traces, the outbox relay, the NATS publisher and consumers (`message-handlers.ts` holds their rules, free of NATS types) and the runtime file watcher | the domain and the ports |
| `migrations` | The SQL of the `shared` schema and of every tenant schema | |
| `src/web` | The two Fastify applications (public and internal), problem details, bearer token checks for users and for services, the routes, and in `grpc/` the server of the gRPC debit | use cases |
| `src/main.ts` | Composition root: configuration, application, shutdown | everything |
| `src/seed-credits.ts`, `src/replay.ts`, `src/replay-run.ts`, `src/parked.ts`, `src/parked-run.ts` | The three commands (see "Commands"); the `-run` files walk the tenants or the parked events and print the report, so they are tested without a database | everything |
| `src/config.ts`, `src/secret-files.ts`, `src/shutdown.ts`, `src/migration-retry.ts` | Typed configuration, the secrets from files, the shutdown sequence (its steps are passed in, so it is tested with fake timers) and the retry of the migrations while the database comes up | the logger port |
| `src/logger.ts` | JSON logs with redaction | |
| `helm` | Chart with dev and prod values and a `helm test` smoke test | |

The lint fails when an inner layer imports an outer one.

## Delivery

Pull requests run the organization's shared pipeline: workflow lint, lint, type check, tests with coverage, chart checks
and an image build. A merge to `main` also pushes the image to Docker Hub and releases the version: the pipeline writes the
commit and the image digest into the repository [`deployments`](https://github.com/RSO-ekipa10/deployments), from where Argo CD brings it
into the namespace `prod` and runs the smoke test of the chart. A version that fails is taken back. To go back by hand,
revert the release commit there, or run the pipeline here with the older commit; neither undoes a migration. The
workflow is [`.github/workflows/ci-cd.yml`](.github/workflows/ci-cd.yml).

The integration tests run in their own workflow,
[`.github/workflows/integration.yml`](.github/workflows/integration.yml), on every pull request and push to `main`.
[`.github/workflows/proto.yml`](.github/workflows/proto.yml) builds the `.proto` files on every pull request and refuses
a breaking change of them (see [`contracts/README.md`](contracts/README.md)).

The image holds `dist/`, the `migrations` the service applies at start, the `.proto` files of `contracts/` and the
production dependencies, exposes ports 8080, 8081, 8082 and 9464, and runs as a non-root user on a read-only file system.
`docker build -t trading .` builds it.

Settings that are secrets reach the Pod through the Secret `trading-env` (`existingSecret`), which `deployments` creates from
the organization secret `TRADING_ENV` and which holds `DATABASE_URL`. The chart mounts it read-only at `/run/secrets/app`,
one file per key, open to root and the service's group only. So no secret is in the environment of the process, where
child processes and anything that prints the environment would get it. The Secret is optional, so the chart renders and
lints without it. The service reads the files only at start: whoever changes the Secret by hand restarts it with
`kubectl rollout restart deployment/trading -n prod`. To see which keys are there, without their values:

```bash
kubectl exec -n prod deploy/trading -- ls /run/secrets/app
```

The readiness probe asks the database with `SELECT 1`; the pool waits at most 3 seconds for a
connection, which is below the probe's timeout of 4 seconds.

In prod two Pods run (ADR-063), so orders, quotes and debits go on while one is lost or replaced. A PodDisruptionBudget
keeps one of them through a node drain; the chart leaves it out with a single replica, where it would block every drain.
The scheduler prefers different machines for the two (`topologySpreadConstraints`); on a single machine both still start.
A rollout replaces one Pod at a time and starts no third (`maxSurge: 0`). The database role has 10 connections: in prod
each Pod opens up to 4 (`DATABASE_POOL_MAX`), which leaves 2 for a command run beside them (see "Commands"). The schema
refuses more than two replicas for the same reason. A Pod that is still stopping can overlap its replacement for a
moment, and with all connections taken the new one tries again until some are free.

The chart (`helm`) creates a Deployment, a PodDisruptionBudget (with two replicas), a Service (`http` 8080, `internal`
8081, `grpc` 8082), the headless Service `trading-grpc` (`grpc` only), a ConfigMap with the startup settings, a ConfigMap with the runtime file mounted into the
Pod, and a `helm test` smoke test that asks the readiness probe through the Service. The probes use the public port. The
chart's schema bounds `SHUTDOWN_DELAY_MS`, `RUNTIME_CONFIG_POLL_MS` and the runtime keys, as `src/config.ts` does, and
refuses `APP_ENV=local`, so a bad value fails `helm lint` and not the rollout. The chart takes `image.digest`; with it
the Pod pulls the image by digest.

With `networkPolicy.enabled` the chart also creates a NetworkPolicy, off by default and on in the prod values. The public port admits the
API gateway (and the smoke test of the release) and the internal port the Pods whose label `app.kubernetes.io/name` is
`markets`, `payments` or `market-maker`; the gateway never reaches it. The gRPC port admits only the Pods of
`networkPolicy.grpc.allowedApps` (`payments`), and the metrics port only the namespace
`networkPolicy.metrics.namespace` (`monitoring`). The Pods may open connections to PostgreSQL, NATS and the identity
provider (which serves the signing keys) and to DNS, with `tracing.endpoint` also to the store of the traces, and to nothing
else. A policy filters by port and not by path,
hence a port for each API and one for the metrics; the chart refuses two that are equal. It needs a network policy engine in the cluster.

The chart is checked with `helm lint` and `kubeconform` on the dev and the prod values:

```bash
helm lint helm -f helm/values-prod.yaml
helm template trading helm -f helm/values-prod.yaml | kubeconform -strict -summary -ignore-missing-schemas -
```
