# trading

The trading service of **Chance**: it keeps the credits, positions and trades of each tenant (an organization). So far
the service is a process that reads its configuration, writes JSON logs, answers the three health probes and shuts
down gracefully.

## Configuration

Settings are environment variables, read once at startup. A bad value stops the start with a message that names every
problem; values are never printed. The source of truth is [`src/config.ts`](src/config.ts) with `tests/config.test.ts`.

| Variable | Default | Meaning |
|---|---|---|
| `APP_ENV` | `production` | Lowercase letters, digits and dashes. `local` is a development run |
| `PORT` | `8080` | Port of the HTTP server (1 to 65535) |
| `LOG_LEVEL` | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent` |
| `SHUTDOWN_DELAY_MS` | `5000` (`0` when `APP_ENV=local`) | Drain time after SIGTERM (0 to 15000), see "Shutdown" |

## API

The contracts are written first, in [`contracts/`](contracts): [`openapi.yaml`](contracts/openapi.yaml) (public API),
[`internal.openapi.yaml`](contracts/internal.openapi.yaml) (internal API for markets, payments and the market maker),
both OpenAPI 3.1, and [`asyncapi.yaml`](contracts/asyncapi.yaml) (the events trading publishes and reads), AsyncAPI 3.0.
The tests check the code against them; so far the health answers are checked against the public contract.

## Health probes

On the public port, without a token:

| Path | Answers 200 when | Otherwise |
|---|---|---|
| `GET /health/startup` | the service listens | |
| `GET /health/ready` | the service is not shutting down | 503 `shutting_down`, or 503 `not_ready` when the readiness check fails |
| `GET /health/live` | the process runs | |

Errors are problem details (RFC 9457, `application/problem+json`). Every answer under `/v1/` carries
`Cache-Control: private, no-store`; the probes do not.

## Shutdown

On SIGTERM (Kubernetes) or SIGINT the service shuts down in two steps, so that a rolling deploy does not fail requests
that were already on their way:

1. **Drain.** `GET /health/ready` answers 503 from this moment. The service keeps serving for `SHUTDOWN_DELAY_MS`, the
   time the load balancer needs to stop sending requests.
2. **Close.** The HTTP server stops accepting requests and finishes the ones in flight, then the process exits with
   `0`. If this takes more than 10 seconds after the delay, it exits with `1`.

The delay is limited to 15 seconds so that delay plus close ends inside the 30 second grace period of Kubernetes.

## Run locally

Node.js 24 is required.

```bash
npm ci
npm run build
APP_ENV=local npm start
```

## Tests

```bash
npm run lint         # ESLint, including the layer rules below
npm run typecheck
npm test             # npm test -- --coverage for the coverage report (80 % threshold)
```

## Layout

| Path | Holds | May import |
|---|---|---|
| `src/usecases` | The ports (interfaces) the other layers share | nothing outside itself |
| `src/web` | The Fastify application, problem details, the health routes | use cases |
| `src/main.ts` | Composition root: configuration, application, shutdown | everything |
| `src/config.ts`, `src/shutdown.ts` | Typed configuration and the shutdown sequence (its steps are passed in, so it is tested with fake timers) | the logger port |
| `src/logger.ts` | JSON logs with redaction | |
| `helm` | Chart with dev and prod values and a `helm test` smoke test | |

The lint fails when an inner layer imports an outer one.

## Delivery

Pull requests run the organization's shared pipeline: workflow lint, lint, type check, tests with coverage, chart checks
and an image build. A merge to `main` also pushes the image to Docker Hub; the deploy is switched off in the workflow (`deploy: false`). The workflow is
[`.github/workflows/ci-cd.yml`](.github/workflows/ci-cd.yml).

The image holds `dist/` and the production dependencies, exposes port 8080, and runs as a non-root user on a read-only
file system. `docker build -t trading .` builds it.

The chart (`helm`) creates a Deployment, a Service (`http` 8080), a ConfigMap with the startup settings and a
`helm test` smoke test that asks the readiness probe through the Service. The probes use the public port. The chart's
schema bounds `SHUTDOWN_DELAY_MS`, as `src/config.ts` does, and refuses `APP_ENV=local`, so a bad value fails
`helm lint` and not the rollout. The chart takes `image.digest`; with it the
Pod pulls the image by digest.

The chart is checked with `helm lint` and `kubeconform` on the dev and the prod values:

```bash
helm lint helm -f helm/values-prod.yaml
helm template trading helm -f helm/values-prod.yaml | kubeconform -strict -summary -ignore-missing-schemas -
```
