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

On the VPS, fill `.env` (`BOT_DOMAIN`, `TENCENT_TOKENHUB_API_KEY`, `AIO_SANDBOX_API_KEY`,
optionally `BOT_API_TOKEN`) and run:

```bash
docker compose up -d --build
```

Compose starts the production app, AIO Sandbox and Caddy (TLS + reverse proxy) with
`restart: unless-stopped` and health checks. Runtime state lives in the `app_data`,
`sandbox_data`, `caddy_data` and `caddy_config` volumes. If `BOT_API_TOKEN` is set, call the
API with `Authorization: Bearer <token>` (file links also accept `?token=`).

## Endpoints

- Hono app: http://localhost:3000
- Mastra API: http://localhost:3000/api
- Mastra Studio: http://localhost:4111
