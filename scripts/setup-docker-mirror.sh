#!/usr/bin/env bash
#
# Configure Docker Hub registry mirrors on a Linux host.
#
# Run as root:
#   sudo ./scripts/setup-docker-mirror.sh --replace
#   sudo ./scripts/setup-docker-mirror.sh --replace https://docker.m.daocloud.io https://docker.1ms.run
#
# This edits /etc/docker/daemon.json (backing it up first) and restarts Docker.
# Restarting Docker restarts containers that have a restart policy and can break
# unrelated projects on the same host. Prefer `./deploy.sh --cn`, which uses
# fully-qualified image names and does not touch the Docker daemon at all.
#
# A change requires --replace on purpose: silently swapping a working mirror for
# a broken one makes every Docker Hub pull on the host fail.
#
# Mirrors only affect Docker Hub (`docker.io`). GHCR images such as
# ghcr.io/agent-infra/sandbox are not covered; if that pull fails, set
# SANDBOX_IMAGE in .env to a reachable mirror and redeploy.

set -Eeuo pipefail

if [[ ${EUID:-$(id -u)} -ne 0 ]]; then
  echo "Run as root: sudo $0 --replace [mirror-url ...]" >&2
  exit 1
fi

REPLACE=0
MIRRORS=()
for arg in "$@"; do
  case "$arg" in
    --replace) REPLACE=1 ;;
    -h|--help)
      sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    -*)
      echo "Unknown option: $arg" >&2
      exit 1
      ;;
    *) MIRRORS+=("$arg") ;;
  esac
done

if [[ ${#MIRRORS[@]} -eq 0 ]]; then
  # DaoCloud public mirror; swap for one your network can reach.
  MIRRORS=("https://docker.m.daocloud.io")
fi

for mirror in "${MIRRORS[@]}"; do
  if [[ ! "$mirror" =~ ^https?:// ]]; then
    echo "Invalid mirror URL: $mirror" >&2
    exit 1
  fi
done

if [[ -f /etc/docker/daemon.json && $REPLACE -ne 1 ]]; then
  echo "/etc/docker/daemon.json already exists." >&2
  echo "This script changes Docker globally for every project on this host." >&2
  echo "Re-run with --replace to continue (a backup is made first)." >&2
  exit 2
fi

mkdir -p /etc/docker
STAMP="$(date +%Y%m%d-%H%M%S)"
if [[ -f /etc/docker/daemon.json ]]; then
  cp /etc/docker/daemon.json "/etc/docker/daemon.json.bak-$STAMP"
  echo "[mirror] backed up /etc/docker/daemon.json -> daemon.json.bak-$STAMP"
fi

if command -v python3 >/dev/null 2>&1; then
  python3 - "${MIRRORS[@]}" <<'PY'
import json
import sys

path = "/etc/docker/daemon.json"
try:
    with open(path, "r", encoding="utf-8") as handle:
        data = json.load(handle)
except Exception:
    data = {}

data["registry-mirrors"] = sys.argv[1:]
with open(path, "w", encoding="utf-8") as handle:
    json.dump(data, handle, ensure_ascii=False, indent=2)
    handle.write("\n")
print(json.dumps(data, ensure_ascii=False, indent=2))
PY
else
  # Minimal fallback; preserves nothing else, hence the backup above.
  {
    printf '{\n  "registry-mirrors": ['
    first=1
    for mirror in "${MIRRORS[@]}"; do
      if [[ $first -eq 0 ]]; then printf ', '; fi
      printf '"%s"' "$mirror"
      first=0
    done
    printf ']\n}\n'
  } > /etc/docker/daemon.json
  cat /etc/docker/daemon.json
fi

echo "[mirror] restarting Docker"
systemctl daemon-reload
systemctl restart docker

for _ in $(seq 1 20); do
  if docker info >/dev/null 2>&1; then break; fi
  sleep 1
done

echo "[mirror] active registry mirrors:"
docker info 2>/dev/null | sed -n '/Registry Mirrors/,+6p' || true

echo
echo "Next: cd $(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd) && ./deploy.sh --domain <domain> --proxy nginx"
