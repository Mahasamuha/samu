# Build from the repo root: docker build -f mcp/Dockerfile .
# The image mirrors the repo layout (/app/server-kit, /app/mcp) because mcp consumes server-kit through a link: dependency.
FROM node:24.21.0-alpine3.24 AS build
RUN corepack enable
WORKDIR /app/server-kit
COPY server-kit/package.json server-kit/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY server-kit/tsconfig.json ./
COPY server-kit/src ./src
RUN pnpm build

WORKDIR /app/mcp
COPY mcp/package.json mcp/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY mcp/tsconfig.json ./
COPY mcp/src ./src
RUN pnpm build && pnpm prune --prod

# The runtime needs server-kit's compiled code and production dependencies only: no test helpers, no declarations.
WORKDIR /app/server-kit
RUN pnpm prune --prod && rm -rf dist/testing && find dist -name '*.d.ts' -delete

FROM node:24.21.0-alpine3.24
ARG VERSION=dev
ENV SAMU_VERSION=$VERSION
ENV NODE_ENV=production
COPY --from=build /app/server-kit/package.json /app/server-kit/package.json
COPY --from=build /app/server-kit/node_modules /app/server-kit/node_modules
COPY --from=build /app/server-kit/dist /app/server-kit/dist
WORKDIR /app/mcp
COPY --from=build /app/mcp/package.json ./
COPY --from=build /app/mcp/node_modules ./node_modules
COPY --from=build /app/mcp/dist ./dist
# The capability manifest and skills live at the repo root, so the build context is the repo root (-f mcp/Dockerfile).
# loadCatalog looks for them under /app first.
COPY capabilities /app/capabilities
COPY skills /app/skills
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
CMD ["node", "dist/index.js"]
