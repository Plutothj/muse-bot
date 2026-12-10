ARG NODE_IMAGE=node:24-bookworm-slim
# Static ffmpeg: one ~76 MB layer with no libc dependencies. The runtime stage
# used to `apt-get install ffmpeg`, which pulls ~40 Debian packages and costs
# ~90s every time BuildKit's cache is cold (base image digest changed, builder
# pruned, …). A COPY from this stage is what actually needs to run each time.
# Mirror note: docker.m.daocloud.io 403s this repo; use
# docker.1ms.run/mwader/static-ffmpeg:6.1 instead (deploy.sh --cn does).
ARG FFMPEG_IMAGE=mwader/static-ffmpeg:6.1

FROM ${FFMPEG_IMAGE} AS ffmpeg

FROM ${NODE_IMAGE} AS build
# China-friendly default; override with
#   --build-arg NPM_REGISTRY=https://registry.npmjs.org
ARG NPM_REGISTRY=https://registry.npmmirror.com
ENV npm_config_registry=$NPM_REGISTRY
ENV COREPACK_NPM_REGISTRY=$NPM_REGISTRY
# ffmpeg-static's postinstall downloads a release binary from GitHub and hangs
# behind the GFW. Its install.js only checks that FFMPEG_BIN exists, so point it
# at /bin/true for the build stage; the runtime stage copies a static ffmpeg.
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
# ffmpeg is fully static (no shared libs), and Node's fetch/undici uses its
# bundled CA store, so this image needs neither apt nor ca-certificates.
# Only ffmpeg is copied: the backend never calls ffprobe, and each static
# binary is ~94 MB.
COPY --from=ffmpeg /ffmpeg /usr/bin/ffmpeg
RUN mkdir -p /app/data
ENV FFMPEG_PATH=/usr/bin/ffmpeg
ENV FFMPEG_BIN=/usr/bin/ffmpeg
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# Runtime state (mastra.db, duckdb files) is written here and mounted as a volume.
WORKDIR /app/data
CMD ["node", "/app/dist/index.js"]
