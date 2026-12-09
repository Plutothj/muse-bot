#!/usr/bin/env bash
#
# Configure Docker Hub registry mirrors on a Linux host.
#
# Run as root:
#   sudo ./scripts/setup-docker-mirror.sh
#   sudo ./scripts/setup-docker-mirror.sh https://mirror.ccs.tencentyun.com
#   sudo ./scripts/setup-docker-mirror.sh https://docker.m.daocloud.io https://docker.1ms.run
#
# This edits /etc/docker/daemon.json (backing it up first) and restarts Docker.
# Restarting Docker briefly restarts containers that have a restart policy.
#
# Mirrors only affect Docker Hub (`docker.io`). GHCR images such as
# ghcr.io/agent-infra/sandbox are not covered; if that pull fails, set
# SANDBOX_IMAGE in .env to a reachable mirror and redeploy.

set -Eeuo pipefail

if [[ ${EUID:-$(id -u)} -ne 0 ]]; then
  echo "Run as root: sudo $0 [mirror-url ...]" >&2
  exit 1
fi

MIRRORS=("$@")
if [[ ${#MIRRORS[@]} -eq 0 ]]; then
  # Tencent Cloud CVM internal mirror. Replace it if you are on another cloud.
  MIRRORS=("https://mirror.ccs.tencentyun.com")
fi

for mirror in "${MIRRORS[@]}"; do
  if [[ ! "$mirror" =~ ^https?:// ]]; then
    echo "Invalid mirror URL: $mirror" >&2
    exit 1
  fi
done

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
