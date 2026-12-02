# Build from the repo root: docker build -f gateway/Dockerfile .
# The image mirrors the repo layout (/app/server-kit, /app/gateway) because gateway consumes server-kit through a link: dependency.
FROM node:24.21.0-alpine3.24 AS build
RUN corepack enable
WORKDIR /app/server-kit
COPY server-kit/package.json server-kit/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY server-kit/tsconfig.json ./
COPY server-kit/src ./src
RUN pnpm build

WORKDIR /app/gateway
COPY gateway/package.json gateway/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY gateway/tsconfig.json ./
COPY gateway/src ./src
RUN pnpm build && pnpm prune --prod

# The runtime needs server-kit's compiled code and production dependencies only: no test helpers, no declarations.
WORKDIR /app/server-kit
RUN pnpm prune --prod && rm -rf dist/testing && find dist -name '*.d.ts' -delete

FROM node:24.21.0-alpine3.24
ARG VERSION=dev
ENV SAMU_VERSION=$VERSION
ENV NODE_ENV=production LOG_DIR=/app/logs
COPY --from=build /app/server-kit/package.json /app/server-kit/package.json
COPY --from=build /app/server-kit/node_modules /app/server-kit/node_modules
COPY --from=build /app/server-kit/dist /app/server-kit/dist
WORKDIR /app/gateway
COPY --from=build /app/gateway/package.json ./
COPY --from=build /app/gateway/node_modules ./node_modules
COPY --from=build /app/gateway/dist ./dist
RUN mkdir -p /app/logs && chown node:node /app/logs
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
CMD ["node", "dist/index.js"]
