# Image of the trading service, in two stages: the build stage compiles TypeScript, the runtime stage holds the
# production dependencies and the compiled code. The base image is pinned by tag and digest (same Node.js major as
# "engines" in package.json).

# --- build stage ---------------------------------------------------------------------------------------
FROM node:24.22.2-trixie-slim@sha256:0820eaa85e07d0490446dd01d14707e17e6108a36988cf374899cd057eb3812d AS build
WORKDIR /app

# Dependencies first: this layer stays cached while only the source changes.
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# --- runtime stage -------------------------------------------------------------------------------------
FROM node:24.22.2-trixie-slim@sha256:0820eaa85e07d0490446dd01d14707e17e6108a36988cf374899cd057eb3812d AS runtime
ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY --from=build /app/dist ./dist

# The base image's unprivileged user; the chart also enforces non-root and a read-only file system.
USER node
# 8080: the public API and the health probes (the gateway routes /v1/trading). 8081: the internal API of markets and
# payments, which the gateway never routes.
EXPOSE 8080 8081
CMD ["node", "dist/main.js"]
