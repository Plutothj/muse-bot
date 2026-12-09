#!/usr/bin/env bash
#
# Muse backend production deploy.
#
# Runs on the cloud server from this repository directory. It brings up the
# docker-compose stack (app + AIO Sandbox + MinIO) and can optionally run the
# bundled Caddy for TLS. On servers that already run nginx on :80/:443, use
# --proxy nginx: the app is published on 127.0.0.1:APP_PORT and a ready
# nginx server block is generated under deploy/nginx-muse.conf.
#
# Usage:
#   ./deploy.sh --domain api.example.com --proxy nginx   # existing nginx
#   ./deploy.sh --domain api.example.com --proxy caddy   # bundled Caddy
#   ./deploy.sh --domain api.example.com                 # auto-detect
#   ./deploy.sh --domain api.example.com --cn            # use DaoCloud/npmmirror images
#   ./deploy.sh --domain api.example.com --no-minio      # sandbox-workspace uploads
#   ./deploy.sh                             # redeploy after git pull
#   ./deploy.sh --no-build                  # restart without rebuilding
#   ./deploy.sh --logs                      # tail app (+ caddy) logs
#   ./deploy.sh --backup                    # stop app, archive data + .env
#   ./deploy.sh --down                      # stop the stack (volumes kept)
#
# Requirements on the server:
#   - Docker Engine + the `docker compose` plugin
#   - DNS A/AAAA record for BOT_DOMAIN pointing at this server
#   - caddy mode: ports 80/443 free (Caddy owns them)
#   - nginx mode: nginx already owns 80/443; APP_PORT (default 13000) is free
#
# Secrets live in ./.env (chmod 600). The script never prints an existing
# BOT_API_TOKEN; only a newly generated one is shown once.

set -Eeuo pipefail
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

ENV_FILE="$ROOT/.env"
BACKUP_DIR="$ROOT/backups"
COMPOSE=()
ACTION="deploy"
DOMAIN_ARG=""
PROXY_MODE="auto"
CN_MIRRORS=0
NO_MINIO=0
NO_BUILD=0
ALLOW_LOCALHOST=0
PULL_CODE=0
GENERATED_TOKEN=""
GENERATED_MARKERS=()

log()  { printf '\033[1;34m[deploy]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[deploy]\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31m[deploy]\033[0m %s\n' "$*" >&2; exit 1; }

usage() {
  awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain)
      [[ $# -ge 2 ]] || die "--domain needs a value"
      DOMAIN_ARG="$2"
      shift 2
      ;;
    --domain=*)
      DOMAIN_ARG="${1#*=}"
      shift
      ;;
    --proxy)
      [[ $# -ge 2 ]] || die "--proxy needs caddy, nginx or auto"
      PROXY_MODE="$2"
      shift 2
      ;;
    --proxy=*)
      PROXY_MODE="${1#*=}"
      shift
      ;;
    --nginx) PROXY_MODE="nginx"; shift ;;
    --caddy) PROXY_MODE="caddy"; shift ;;
    --cn) CN_MIRRORS=1; shift ;;
    --no-minio) NO_MINIO=1; shift ;;
    --no-build) NO_BUILD=1; shift ;;
    --allow-localhost) ALLOW_LOCALHOST=1; shift ;;
    --pull) PULL_CODE=1; shift ;;
    --logs) ACTION="logs"; shift ;;
    --backup) ACTION="backup"; shift ;;
    --down) ACTION="down"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "Unknown option: $1 (use --help)" ;;
  esac
done

case "$PROXY_MODE" in
  auto|caddy|nginx) ;;
  *) die "Invalid --proxy '$PROXY_MODE' (expected caddy, nginx or auto)" ;;
esac

# ---------------------------------------------------------------------------
# Docker
# ---------------------------------------------------------------------------
command -v docker >/dev/null 2>&1 || die \
  "Docker is not installed. Install Docker Engine + compose plugin first: https://docs.docker.com/engine/install/"
docker info >/dev/null 2>&1 || die \
  "Docker daemon is not reachable. Start it (sudo systemctl start docker) or add this user to the docker group."

if docker compose version >/dev/null 2>&1; then
  COMPOSE=(docker compose)
elif command -v docker-compose >/dev/null 2>&1; then
  COMPOSE=(docker-compose)
else
  die "The 'docker compose' plugin is missing. Install docker-compose-plugin."
fi

COMPOSE_EXTRA=()
compose() {
  "${COMPOSE[@]}" "${COMPOSE_EXTRA[@]}" "$@"
}

if [[ "$ACTION" == "down" ]]; then
  log "Stopping the stack (volumes are kept)"
  "${COMPOSE[@]}" --profile caddy --profile minio down --remove-orphans
  exit 0
fi

if [[ "$ACTION" == "logs" ]]; then
  "${COMPOSE[@]}" --profile caddy --profile minio logs -f --tail=200 app caddy minio
  if command -v nginx >/dev/null 2>&1; then
    printf '\n[deploy] nginx logs are outside Docker: sudo journalctl -u nginx -f\n' >&2
  fi
  exit 0
fi

# ---------------------------------------------------------------------------
# .env helpers
# ---------------------------------------------------------------------------
env_get() {
  local key="$1"
  [[ -f "$ENV_FILE" ]] || return 0
  awk -F= -v k="$key" '$1 == k { sub(/^[^=]*=/, ""); print; exit }' "$ENV_FILE" | tr -d '\r'
}

env_set() {
  local key="$1" value="$2" tmp
  tmp="$(mktemp)"
  awk -v k="$key" -v v="$value" '
    BEGIN { found = 0 }
    $0 ~ "^" k "=" { print k "=" v; found = 1; next }
    { print }
    END { if (!found) print k "=" v }
  ' "$ENV_FILE" > "$tmp"
  mv "$tmp" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
}

is_placeholder() {
  local value="$1"
  [[ -z "$value" || "$value" == your-* || "$value" == change-me* || "$value" == "<"* ]]
}

generate_secret() {
  local bytes="${1:-32}"
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex "$bytes"
  else
    head -c "$bytes" /dev/urandom | od -An -tx1 | tr -d ' \n'
  fi
}

assert_real_env() {
  local key="$1" value
  value="$(env_get "$key")"
  if is_placeholder "$value"; then
    die "$key is not configured in .env (currently: '${value}')"
  fi
}

if [[ ! -f "$ENV_FILE" ]]; then
  cp "$ROOT/.env.example" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  warn "Created .env from .env.example."
  warn "Fill TENCENT_TOKENHUB_API_KEY and AIO_SANDBOX_API_KEY, then run:"
  warn "  ./deploy.sh --domain api.example.com"
  exit 1
fi
chmod 600 "$ENV_FILE" 2>/dev/null || true
# A .env edited on Windows can carry CRLF; BOT_DOMAIN would then never match.
if grep -q $'\r' "$ENV_FILE" 2>/dev/null; then
  sed -i 's/\r$//' "$ENV_FILE"
fi

# ---------------------------------------------------------------------------
# Domain + required settings
# ---------------------------------------------------------------------------
if [[ -n "$DOMAIN_ARG" ]]; then
  DOMAIN="${DOMAIN_ARG#http://}"
  DOMAIN="${DOMAIN#https://}"
  DOMAIN="${DOMAIN%%/*}"
  [[ "$DOMAIN" =~ ^[A-Za-z0-9.-]+$ ]] || die "Invalid domain: $DOMAIN_ARG"
  env_set BOT_DOMAIN "$DOMAIN"
fi

DOMAIN="$(env_get BOT_DOMAIN)"
[[ -n "$DOMAIN" ]] || die "BOT_DOMAIN is empty. Run: ./deploy.sh --domain api.example.com"
NORMALIZED="${DOMAIN#http://}"
NORMALIZED="${NORMALIZED#https://}"
NORMALIZED="${NORMALIZED%%/*}"
if [[ "$NORMALIZED" != "$DOMAIN" ]]; then
  DOMAIN="$NORMALIZED"
  env_set BOT_DOMAIN "$DOMAIN"
fi
if [[ "$DOMAIN" == "localhost" && $ALLOW_LOCALHOST -ne 1 ]]; then
  die "BOT_DOMAIN is still localhost. Pass --domain api.example.com, or --allow-localhost for a local test."
fi

assert_real_env TENCENT_TOKENHUB_API_KEY

SANDBOX_KEY="$(env_get AIO_SANDBOX_API_KEY)"
if is_placeholder "$SANDBOX_KEY"; then
  SANDBOX_KEY="$(generate_secret 32)"
  env_set AIO_SANDBOX_API_KEY "$SANDBOX_KEY"
  GENERATED_MARKERS+=("AIO_SANDBOX_API_KEY (passed to both app and sandbox)")
fi

TOKEN="$(env_get BOT_API_TOKEN)"
if is_placeholder "$TOKEN"; then
  TOKEN="$(generate_secret 32)"
  env_set BOT_API_TOKEN "$TOKEN"
  GENERATED_TOKEN="$TOKEN"
fi

CORS="$(env_get CORS_ORIGINS)"
case ",$CORS," in
  *",https://$DOMAIN,"*) ;;
  *)
    if [[ -n "$CORS" ]]; then
      env_set CORS_ORIGINS "$CORS,https://$DOMAIN"
    else
      env_set CORS_ORIGINS "https://$DOMAIN"
    fi
    ;;
esac

if [[ "$(env_get MUSE_TEST_ENDPOINTS)" == "1" ]]; then
  env_set MUSE_TEST_ENDPOINTS 0
  warn "MUSE_TEST_ENDPOINTS was 1; forced to 0 for a public deploy."
fi

if [[ -z "$(env_get MUSE_TIMEZONE)" ]]; then
  env_set MUSE_TIMEZONE "Asia/Shanghai"
fi

MINIO_PASS="$(env_get MINIO_ROOT_PASSWORD)"
if [[ -z "$MINIO_PASS" || "$MINIO_PASS" == "museadmin123" ]]; then
  env_set MINIO_ROOT_PASSWORD "$(generate_secret 24)"
  GENERATED_MARKERS+=("MINIO_ROOT_PASSWORD (internal object storage only)")
fi

if [[ $CN_MIRRORS -eq 1 ]]; then
  # Fully-qualified mirrors bypass docker.io entirely, so a broken daemon
  # registry-mirror (or blocked GHCR) cannot stop the deploy.
  [[ -z "$(env_get NODE_IMAGE)" ]] && \
    env_set NODE_IMAGE "docker.m.daocloud.io/library/node:24-bookworm-slim"
  [[ -z "$(env_get MINIO_IMAGE)" ]] && \
    env_set MINIO_IMAGE "docker.m.daocloud.io/minio/minio:latest"
  [[ -z "$(env_get SANDBOX_IMAGE)" ]] && \
    env_set SANDBOX_IMAGE "ghcr.m.daocloud.io/agent-infra/sandbox:latest"
  [[ -z "$(env_get CADDY_IMAGE)" ]] && \
    env_set CADDY_IMAGE "docker.m.daocloud.io/library/caddy:2-alpine"
  [[ -z "$(env_get NPM_REGISTRY)" ]] && \
    env_set NPM_REGISTRY "https://registry.npmmirror.com"
  log "Enabled CN image mirrors (DaoCloud + npmmirror)"
fi

# ---------------------------------------------------------------------------
# Reverse proxy mode + app port
# ---------------------------------------------------------------------------
if [[ "$PROXY_MODE" == "auto" ]]; then
  if { command -v pgrep >/dev/null 2>&1 && pgrep -x nginx >/dev/null 2>&1; } \
    || { command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet nginx 2>/dev/null; }; then
    PROXY_MODE="nginx"
  elif command -v ss >/dev/null 2>&1 && ss -ltn '( sport = :80 or sport = :443 )' 2>/dev/null | grep -q LISTEN; then
    if "${COMPOSE[@]}" --profile caddy ps --services --filter status=running 2>/dev/null | grep -qx caddy; then
      PROXY_MODE="caddy"
    else
      PROXY_MODE="nginx"
    fi
  else
    PROXY_MODE="caddy"
  fi
fi
log "Reverse proxy: $PROXY_MODE"
if [[ "$PROXY_MODE" == "caddy" ]]; then
  COMPOSE_EXTRA=(--profile caddy)
fi

APP_PORT="$(env_get APP_PORT)"
APP_PORT="${APP_PORT:-13000}"
[[ "$APP_PORT" =~ ^[0-9]+$ ]] || die "APP_PORT must be numeric"
if [[ "$APP_PORT" == "3000" ]]; then
  APP_PORT=13000
  env_set APP_PORT "$APP_PORT"
  warn "APP_PORT was 3000 (commonly occupied); switched to 13000. Edit .env if you need another port."
else
  env_set APP_PORT "$APP_PORT"
fi

if command -v ss >/dev/null 2>&1 && ss -ltn "sport = :$APP_PORT" 2>/dev/null | grep -q LISTEN; then
  if ! "${COMPOSE[@]}" ps --services --filter status=running 2>/dev/null | grep -qx app; then
    die "APP_PORT $APP_PORT is already in use. Set another free APP_PORT in .env and rerun."
  fi
fi

if [[ "$PROXY_MODE" == "caddy" ]]; then
  if command -v ss >/dev/null 2>&1 && ss -ltn '( sport = :80 or sport = :443 )' 2>/dev/null | grep -q LISTEN; then
    if ! "${COMPOSE[@]}" --profile caddy ps --services --filter status=running 2>/dev/null | grep -qx caddy; then
      die "Ports 80/443 are occupied. Use --proxy nginx (existing nginx) or stop the other proxy."
    fi
  fi
fi

# ---------------------------------------------------------------------------
# MinIO is optional; uploads fall back to the sandbox workspace when its image
# cannot be reached. This keeps the deploy alive on networks where several
# Docker Hub mirrors return 403.
# ---------------------------------------------------------------------------
USE_MINIO=1
if [[ $NO_MINIO -eq 1 ]]; then
  USE_MINIO=0
fi
if [[ $USE_MINIO -eq 1 ]]; then
  MINIO_IMAGE_VALUE="$(env_get MINIO_IMAGE)"
  MINIO_IMAGE_VALUE="${MINIO_IMAGE_VALUE:-minio/minio:latest}"
  if ! timeout 25 docker manifest inspect "$MINIO_IMAGE_VALUE" >/dev/null 2>&1; then
    warn "MinIO image '$MINIO_IMAGE_VALUE' is unreachable; uploads will use the sandbox workspace."
    USE_MINIO=0
  fi
fi

if [[ $USE_MINIO -eq 1 ]]; then
  env_set MUSE_MINIO_ENDPOINT "http://minio:9000"
  COMPOSE_EXTRA+=(--profile minio)
  log "Object storage: MinIO enabled"
else
  env_set MUSE_MINIO_ENDPOINT ""
  log "Object storage: disabled (uploads stored in the AIO sandbox workspace)"
fi

# ---------------------------------------------------------------------------
# Pre-flight
# ---------------------------------------------------------------------------
if [[ $PULL_CODE -eq 1 ]]; then
  if git -C "$ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    log "Pulling latest code (git pull --ff-only)"
    git -C "$ROOT" pull --ff-only
  else
    warn "--pull ignored: this directory is not a git checkout."
  fi
fi

if [[ "$DOMAIN" != "localhost" ]] && command -v getent >/dev/null 2>&1; then
  if ! getent hosts "$DOMAIN" >/dev/null 2>&1; then
    warn "DNS for $DOMAIN does not resolve yet. Add the A/AAAA record; Caddy will keep retrying TLS."
  fi
fi

if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
  if ! ufw status 2>/dev/null | grep -Eq '(^|[[:space:]])80/tcp|443/tcp'; then
    warn "ufw is active. Allow HTTPS before expecting the domain to work: ufw allow 80,443/tcp"
  fi
fi

log "Validating compose configuration"
compose config -q

# ---------------------------------------------------------------------------
# Backup
# ---------------------------------------------------------------------------
if [[ "$ACTION" == "backup" ]]; then
  PROJECT_NAME="${COMPOSE_PROJECT_NAME:-$(env_get COMPOSE_PROJECT_NAME)}"
  if [[ -z "$PROJECT_NAME" ]]; then
    PROJECT_NAME="$(basename "$ROOT" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9_-')"
  fi
  VOLUME="${PROJECT_NAME}_app_data"
  docker volume inspect "$VOLUME" >/dev/null 2>&1 || die \
    "Volume $VOLUME not found. Start the stack once before backing up."
  mkdir -p "$BACKUP_DIR"
  chmod 700 "$BACKUP_DIR"
  STAMP="$(date +%Y%m%d-%H%M%S)"
  cp "$ENV_FILE" "$BACKUP_DIR/env-$STAMP"
  chmod 600 "$BACKUP_DIR/env-$STAMP"

  log "Stopping app for a consistent SQLite snapshot"
  compose stop app >/dev/null 2>&1 || true
  docker run --rm \
    -v "$VOLUME:/data:ro" \
    -v "$BACKUP_DIR:/backup" \
    alpine:3.20 \
    sh -c "tar czf /backup/app-data-$STAMP.tar.gz -C /data ."
  log "Restarting app"
  compose up -d app >/dev/null
  log "Backup written: $BACKUP_DIR/app-data-$STAMP.tar.gz (+ env-$STAMP)"
  exit 0
fi

# ---------------------------------------------------------------------------
# Deploy
# ---------------------------------------------------------------------------
UP_ARGS=(up -d --remove-orphans)
if [[ $NO_BUILD -eq 0 ]]; then
  UP_ARGS+=(--build)
fi

PULL_SERVICES=(sandbox)
if [[ $USE_MINIO -eq 1 ]]; then
  PULL_SERVICES+=(minio)
fi
if [[ "$PROXY_MODE" == "caddy" ]]; then
  PULL_SERVICES+=(caddy)
fi
log "Pulling runtime images: ${PULL_SERVICES[*]}"
if ! compose pull "${PULL_SERVICES[@]}"; then
  warn "Image pull failed. For a restricted network:"
  warn "  rerun with --cn to use fully-qualified DaoCloud/npmmirror images, or"
  warn "  rerun with --no-minio if only the MinIO image is blocked, or"
  warn "  sudo ./scripts/setup-docker-mirror.sh --replace https://docker.m.daocloud.io https://docker.1ms.run"
  warn "  or set NODE_IMAGE/MINIO_IMAGE/SANDBOX_IMAGE/CADDY_IMAGE in .env"
  exit 1
fi

if [[ $USE_MINIO -eq 1 ]]; then
  log "Starting MinIO first"
  compose up -d minio
  MINIO_CID="$(compose ps -q minio || true)"
  MINIO_HEALTHY=0
  if [[ -n "$MINIO_CID" ]]; then
    for _ in $(seq 1 45); do
      STATUS="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$MINIO_CID" 2>/dev/null || echo missing)"
      case "$STATUS" in
        healthy) MINIO_HEALTHY=1; break ;;
        unhealthy|exited|dead)
          compose logs --tail=80 minio
          die "MinIO became $STATUS."
          ;;
      esac
      sleep 2
    done
  fi
  if [[ $MINIO_HEALTHY -ne 1 ]]; then
    warn "MinIO health check did not turn healthy; continuing, but uploads may fall back/fail."
  fi
fi

log "Starting stack: compose ${UP_ARGS[*]}"
if ! compose "${UP_ARGS[@]}"; then
  warn "Build or start failed. Check:"
  warn "  CN images:       ./deploy.sh ... --cn (NODE/MINIO/SANDBOX/CADDY mirrors)"
  warn "  Docker Hub:      sudo ./scripts/setup-docker-mirror.sh --replace <mirror-url> (global!)"
  warn "  pnpm registry:   NPM_REGISTRY=https://registry.npmmirror.com in .env"
  warn "  GHCR sandbox:    SANDBOX_IMAGE=<reachable-ghcr-mirror>/agent-infra/sandbox:latest"
  exit 1
fi

log "Waiting for the app health check"
APP_CID="$(compose ps -q app || true)"
[[ -n "$APP_CID" ]] || die "The app container did not start. Run: ./deploy.sh --logs"

HEALTHY=0
for _ in $(seq 1 90); do
  STATUS="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$APP_CID" 2>/dev/null || echo missing)"
  case "$STATUS" in
    healthy)
      HEALTHY=1
      break
      ;;
    unhealthy|exited|dead)
      compose logs --tail=120 app
      die "App became $STATUS. Fix the log above and redeploy."
      ;;
  esac
  sleep 2
done

if [[ $HEALTHY -ne 1 ]]; then
  compose logs --tail=120 app
  die "App did not become healthy within 3 minutes."
fi

NGINX_CONF=""
if [[ "$PROXY_MODE" == "nginx" ]]; then
  [[ -f "$ROOT/deploy/nginx-muse.conf.template" ]] || die "Missing deploy/nginx-muse.conf.template"
  mkdir -p "$ROOT/deploy"
  sed -e "s/__DOMAIN__/$DOMAIN/g" -e "s/__APP_PORT__/$APP_PORT/g" \
    "$ROOT/deploy/nginx-muse.conf.template" > "$ROOT/deploy/nginx-muse.conf"
  NGINX_CONF="$ROOT/deploy/nginx-muse.conf"
fi

if command -v curl >/dev/null 2>&1; then
  if curl -fsS --max-time 5 "http://127.0.0.1:$APP_PORT/health" >/dev/null 2>&1; then
    log "App is reachable on 127.0.0.1:$APP_PORT"
  else
    warn "App health is not answering on 127.0.0.1:$APP_PORT; check the app port mapping."
  fi
fi

if [[ "$DOMAIN" != "localhost" ]] && command -v curl >/dev/null 2>&1; then
  log "Checking https://$DOMAIN/health"
  DOMAIN_OK=0
  for _ in $(seq 1 30); do
    if curl -fsS --max-time 5 "https://$DOMAIN/health" >/dev/null 2>&1; then
      DOMAIN_OK=1
      break
    fi
    sleep 2
  done
  if [[ $DOMAIN_OK -eq 1 ]]; then
    log "HTTPS is live."
  elif [[ "$PROXY_MODE" == "nginx" ]]; then
    warn "HTTPS is not live yet. Install the generated nginx block and certificate:"
    warn "  sudo cp $NGINX_CONF /etc/nginx/conf.d/muse.conf"
    warn "  sudo nginx -t && sudo systemctl reload nginx"
    warn "  sudo certbot --nginx -d $DOMAIN"
  else
    warn "HTTPS is not answering yet. Check the DNS A/AAAA record and: ./deploy.sh --logs"
  fi
fi

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------
cat <<EOF

=== Muse backend deployed ===

  API:      https://$DOMAIN
  Health:   https://$DOMAIN/health
  WS:       wss://$DOMAIN/v1/ws?deviceId=...
  App env:  EXPO_PUBLIC_API_URL=https://$DOMAIN
  Proxy:    $PROXY_MODE (upstream 127.0.0.1:$APP_PORT)
  Storage:  $([[ $USE_MINIO -eq 1 ]] && echo "MinIO" || echo "sandbox workspace (MinIO disabled)")

  Auth:     BOT_API_TOKEN is set. Enter the same value in
            Muse → 设置 → 系统与诊断 → 服务器.

  Logs:     ./deploy.sh --logs
  Backup:   ./deploy.sh --backup
  Stop:     ./deploy.sh --down

EOF

if [[ "$PROXY_MODE" == "nginx" ]]; then
  cat <<EOF
  Nginx is the public TLS terminator. Install the generated block:
    sudo cp $NGINX_CONF /etc/nginx/conf.d/muse.conf
    sudo nginx -t && sudo systemctl reload nginx
    sudo certbot --nginx -d $DOMAIN
  (If certbot is missing: sudo apt install certbot python3-certbot-nginx)
  The template streams SSE and upgrades /v1/ws without buffering.

EOF
fi

if [[ -n "$GENERATED_TOKEN" ]]; then
  cat <<EOF
  New BOT_API_TOKEN (shown once; also stored in .env):
  $GENERATED_TOKEN

EOF
fi

if [[ ${#GENERATED_MARKERS[@]} -gt 0 ]]; then
  printf '  Generated secrets: %s\n' "${GENERATED_MARKERS[*]}"
  printf '  They are stored in %s (chmod 600).\n\n' "$ENV_FILE"
fi
