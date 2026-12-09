# muse-bot

A Mastra + Hono app. Mastra Studio runs at http://localhost:4111.

## Setup

```bash
pnpm install
cp .env.example .env   # fill in OPENAI_API_KEY / OPENAI_BASE_URL and AIO_SANDBOX_API_KEY
pnpm run dev
```

Open http://localhost:3000 (Hono) or http://localhost:4111 (Mastra Studio).

## Model

Both agents default to `tencent-tokenhub/hy4-flash` using Mastra's official Tencent TokenHub
provider, with `TENCENT_TOKENHUB_API_KEY` from `.env`. Override the model with `MASTRA_MODEL`.

## AIO Sandbox MCP

The backend connects to the AIO Sandbox MCP Hub with `@mastra/mcp`. One container gives the
`muse-agent` Bash, file management, browser automation and web preview tools.

Start the container (Docker daemon must be running):

```bash
docker compose up -d
```

Or directly:

```bash
docker run --security-opt seccomp=unconfined --rm -it \
  -e SANDBOX_API_KEY=your-secret-key \
  -p 127.0.0.1:8080:8080 \
  ghcr.io/agent-infra/sandbox:latest
```

- MCP endpoint: `http://localhost:8080/mcp` (Streamable HTTP), configurable with `AIO_SANDBOX_MCP_URL`.
- Auth: `AIO_SANDBOX_API_KEY` is sent as both `X-AIO-API-Key` and `Authorization: Bearer`; the same value configures the container via `docker-compose.yml`.
- Tool names are discovered from the running container at startup (typically prefixed `sandbox_`). If the container is not running, the agent starts with an empty toolset — start the container and restart `pnpm run dev` to load its tools.
- Web preview: a dev server inside the sandbox on port `N` is viewable at `http://localhost:8080/absproxy/N/`.

## Workspace file links

Files written by the agent under the sandbox workspace are served through the Hono app:

- Preview: `http://localhost:3000/files/report.md`
- Download: `http://localhost:3000/files/report.md?download=1`

The route proxies AIO Sandbox's own `/v1/file/download` endpoint and only allows paths inside
`AIO_SANDBOX_WORKSPACE` (default `/home/gem/workspace`). The `muse-agent` is instructed to
return this link after producing a file.

## Uploads

`POST /uploads` (multipart field `file`) stores an upload and mirrors it into the sandbox
workspace. With `S3_*` configured it writes an immutable object `uploads/<fileId>/v1` plus a
`meta.json` version record; without it, uploads fall back to the sandbox workspace only.

The response contains `{ fileId, name, version, url, sandboxPath, storage }`.

- `GET /uploads/:fileId` redirects to a 15-minute presigned URL (`?download=1` forces download).
- `GET /uploads/:fileId/versions` lists the version history.

## Personal knowledge base

`Knowledge` stores uploaded text/markdown files and notes in `knowledge.db` (LibSQL store +
vector). Embeddings use `KNOWLEDGE_EMBEDDING_MODEL` through Mastra's model router. The
`muse-agent` is attached with the `docs:personal` scope and receives `knowledge_search`,
`knowledge_read` and note tools automatically. Text uploads are ingested at upload time; binary
files need conversion to text first.

## 7x24 service

On the VPS (Docker Engine + compose plugin installed), point an A/AAAA record at the
server. `deploy.sh` supports two reverse-proxy modes; without `--proxy` it auto-detects
nginx, otherwise it defaults to the bundled Caddy.

### A. Existing nginx already owns :80/:443

```bash
./deploy.sh --domain api.example.com --proxy nginx
```

The app container is published on `127.0.0.1:${APP_PORT:-13000}` only, so it cannot
conflict with nginx. The script generates `deploy/nginx-muse.conf`; install it and issue
the certificate:

```bash
sudo cp deploy/nginx-muse.conf /etc/nginx/conf.d/muse.conf
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d api.example.com      # apt install certbot python3-certbot-nginx
```

The generated block disables response/request buffering for SSE and forwards
`Upgrade`/`Connection` for `/v1/ws`. If nginx itself runs in Docker, change the upstream
from `127.0.0.1` to the host gateway and attach a shared network.

### B. Bundled Caddy (only when :80/:443 are free)

```bash
./deploy.sh --domain api.example.com --proxy caddy
```

Caddy obtains/renews TLS automatically, proxies WebSockets and disables SSE buffering
(`flush_interval -1`). The compose `caddy` service is behind a profile, so a plain
`docker compose up -d` will not start it; use `docker compose --profile caddy up -d` or
this script.

### Common behaviour

- creates `.env` from `.env.example` on first run and stops so you can fill
  `TENCENT_TOKENHUB_API_KEY`;
- generates `BOT_API_TOKEN`, `AIO_SANDBOX_API_KEY` and a MinIO root password when they are
  empty/placeholders, and stores them in `.env` (chmod 600);
- builds and starts app + AIO Sandbox + MinIO (when its image is reachable), waits for
  `/health`, then checks the public URL (nginx mode will warn until the block/certificate is
  installed);
- MinIO is optional: `--no-minio` (or an unreachable MinIO image) disables object storage and
  uploads fall back to the AIO sandbox workspace, which is already persisted in a volume;
- keeps SQLite state in the `app_data` volume, with `./deploy.sh --backup` for a
  stop-consistent snapshot and `./deploy.sh --logs` / `--down` for operations.

### Mainland China mirrors

Docker Hub/GHCR access can return 403, rate-limit or time out, and `pnpm install` can stall.
The simplest path is `--cn`, which writes fully-qualified DaoCloud/npmmirror image names into
`.env` so neither Docker Hub nor GHCR needs to be reachable:

```bash
./deploy.sh --domain api.example.com --proxy nginx --cn
```

It fills these when empty:

```env
NPM_REGISTRY=https://registry.npmmirror.com
NODE_IMAGE=docker.m.daocloud.io/library/node:24-bookworm-slim
SANDBOX_IMAGE=ghcr.m.daocloud.io/agent-infra/sandbox:latest
MINIO_IMAGE=docker.m.daocloud.io/minio/minio:latest
CADDY_IMAGE=docker.m.daocloud.io/library/caddy:2-alpine
```

If `docker manifest inspect` cannot reach the configured MinIO image, `deploy.sh` automatically
switches to `--no-minio` behaviour and prints a warning; uploads still work through the sandbox
workspace. Set `MINIO_IMAGE` to a reachable mirror to keep object storage/versioning.

Alternatively configure Docker Hub mirrors once (edits `/etc/docker/daemon.json`, backs it
up and restarts Docker):

```bash
sudo ./scripts/setup-docker-mirror.sh --replace https://docker.m.daocloud.io https://docker.1ms.run
docker info | grep -A5 "Registry Mirrors"
```

This script changes Docker **globally** for every project on the host and restarts Docker; it
refuses to overwrite an existing `daemon.json` without `--replace`. On a shared server prefer
`--cn` above, which never touches the daemon.

Tencent Cloud CVM can also use `https://mirror.ccs.tencentyun.com` when that hostname
resolves inside the VPC. If a mirror returns 403 or fails DNS, remove it — a broken first
mirror makes every Docker Hub pull fail.

`registry-mirrors` only covers Docker Hub. `SANDBOX_IMAGE` (GHCR) and the other image
variables are the escape hatch for blocked registries; `deploy.sh --cn` sets them for you.

If `BOT_API_TOKEN` is set, call the API with `Authorization: Bearer <token>` (file links
also accept `?token=`) and enter the same token in Muse → 设置 → 系统与诊断 → 服务器.

## Endpoints

- Hono app: http://localhost:3000
- Mastra API: http://localhost:3000/api
- Mastra Studio: http://localhost:4111
