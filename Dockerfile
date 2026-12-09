ARG NODE_IMAGE=node:24-bookworm-slim
FROM ${NODE_IMAGE} AS build
# China-friendly default; override with
#   --build-arg NPM_REGISTRY=https://registry.npmjs.org
ARG NPM_REGISTRY=https://registry.npmmirror.com
ENV npm_config_registry=$NPM_REGISTRY
ENV COREPACK_NPM_REGISTRY=$NPM_REGISTRY
# ffmpeg-static's postinstall downloads a release binary from GitHub and hangs
# behind the GFW. Its install.js only checks that FFMPEG_BIN exists, so point it
# at /bin/true for the build stage; the runtime stage installs real ffmpeg.
ENV FFMPEG_BIN=/bin/true
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# Cache the pnpm content-addressable store across builds. A changed lockfile
# still reuses already-downloaded tarballs.
RUN --mount=type=cache,id=muse-pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm config set registry "$NPM_REGISTRY" \
 && pnpm install --frozen-lockfile --registry "$NPM_REGISTRY"
COPY tsconfig.json ./
COPY src ./src
RUN pnpm build

FROM ${NODE_IMAGE} AS run
# The runtime stage is a separate image; install real ffmpeg here.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && corepack enable \
 && mkdir -p /app/data
ENV FFMPEG_PATH=/usr/bin/ffmpeg
ENV FFMPEG_BIN=/usr/bin/ffmpeg
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# Runtime state (mastra.db, duckdb files) is written here and mounted as a volume.
WORKDIR /app/data
CMD ["node", "/app/dist/index.js"]
