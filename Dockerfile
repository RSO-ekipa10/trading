# Image of the trading service. Three stages share one pinned base: "build" compiles TypeScript, "prod-deps" installs
# the production dependencies, and "runtime" takes the compiled code and those dependencies and nothing else.
# The base is pinned by tag and digest; its Node.js major matches "engines" in package.json.
ARG NODE_IMAGE=node:24.24.0-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6

FROM ${NODE_IMAGE} AS build
WORKDIR /app
# The manifests come first: the install layer stays cached while only the source changes.
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM ${NODE_IMAGE} AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
# The commit the image is built from; the traces name it as the version of the service.
ARG VERSION=""
ENV SERVICE_VERSION=$VERSION
# The service runs on node alone: npm, npx, corepack and yarn stay out of the image that runs.
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
  /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*
WORKDIR /app
COPY package.json ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# Read at start, from next to dist/: the SQL files of the migrator and the gRPC definitions.
COPY migrations ./migrations
COPY contracts/*.proto ./contracts/
# `node dist/seed-credits.js`, `node dist/replay.js` and `node dist/parked.js` run from inside the image, against the same
# DATABASE_URL.

# The unprivileged user of the base image; the chart also requires non-root and a read-only file system.
USER node
# 8080 serves the public API and the health probes (the gateway routes /v1/trading). 8081 serves the internal API of
# markets and payments and 8082 the gRPC debit of payments; 9464 serves GET /metrics. The gateway routes only 8080.
EXPOSE 8080 8081 8082 9464
CMD ["node", "dist/main.js"]
