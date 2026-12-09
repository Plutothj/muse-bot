ARG NODE_IMAGE=node:24-bookworm-slim
FROM ${NODE_IMAGE} AS build
# China-friendly default; override with
#   --build-arg NPM_REGISTRY=https://registry.npmjs.org
ARG NPM_REGISTRY=https://registry.npmmirror.com
ENV npm_config_registry=$NPM_REGISTRY
ENV COREPACK_NPM_REGISTRY=$NPM_REGISTRY
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm config set registry "$NPM_REGISTRY" \
 && pnpm install --frozen-lockfile --registry "$NPM_REGISTRY"
COPY tsconfig.json ./
COPY src ./src
RUN pnpm build

FROM ${NODE_IMAGE} AS run
RUN corepack enable && mkdir -p /app/data
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# Runtime state (mastra.db, duckdb files) is written here and mounted as a volume.
WORKDIR /app/data
CMD ["node", "/app/dist/index.js"]
