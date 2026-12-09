#!/usr/bin/env bash
# Local TP-Link Omada software controller for testing the Omada import.
#
# Runs the community image mbentley/omada-controller (the real controller, not a
# mock). It starts empty: no adopted devices and no clients, so it exercises the
# Open API auth, site lookup, error paths and an empty import. Adopting real gear
# needs UDP discovery, which Docker Desktop's bridge does not pass; set the
# device's "Controller Hostname/IP" to this host instead.
#
# Usage: scripts/omada-test-controller.sh up|setup|down|purge|status|logs
#
#   up     start (first run pulls ~1 GB and boots for a few minutes)
#   setup  headless wizard + client-mode Open API app (scripts/omada-test-setup.py);
#          prints the URL, Omada ID, client ID and secret for Import > Omada
#   down   stop, keeping the data;  purge  remove container and volumes
#
# In Homelable use Import > Omada with URL https://localhost:8043 (Verify TLS off).
# Web UI: https://localhost:8043, admin/password as in omada-test-setup.py.
# If the Homelable backend runs in Docker, use https://host.docker.internal:8043.
set -euo pipefail

NAME="${OMADA_CONTAINER:-homelable-omada-test}"
IMAGE="${OMADA_IMAGE:-mbentley/omada-controller:latest}"
HTTPS_PORT="${OMADA_HTTPS_PORT:-8043}"
HTTP_PORT="${OMADA_HTTP_PORT:-8088}"
VOL_DATA="${NAME}-data"
VOL_LOGS="${NAME}-logs"

wait_ready() {
  printf 'Waiting for the controller on https://localhost:%s ' "$HTTPS_PORT"
  for _ in $(seq 1 120); do
    if curl -ksf "https://localhost:${HTTPS_PORT}/api/info" >/dev/null 2>&1; then
      echo " ready."
      curl -ks "https://localhost:${HTTPS_PORT}/api/info"; echo
      return 0
    fi
    printf '.'; sleep 5
  done
  echo " timed out (10 min). Check: $0 logs"; return 1
}

case "${1:-}" in
  up)
    if grep -qx "$NAME" < <(docker ps -a --format '{{.Names}}'); then
      docker start "$NAME" >/dev/null
    else
      docker run -d --name "$NAME" \
        -p "${HTTPS_PORT}:8043" -p "${HTTP_PORT}:8088" \
        -p 29810:29810/udp -p 29811-29817:29811-29817 \
        -e TZ="${TZ:-Etc/UTC}" \
        -e MANAGE_HTTPS_PORT=8043 -e MANAGE_HTTP_PORT=8088 \
        -v "${VOL_DATA}:/opt/tplink/EAPController/data" \
        -v "${VOL_LOGS}:/opt/tplink/EAPController/logs" \
        "$IMAGE" >/dev/null
    fi
    wait_ready
    ;;
  setup)  python3 "$(dirname "$0")/omada-test-setup.py" ;;
  down)   docker stop "$NAME" ;;
  purge)  docker rm -f "$NAME" 2>/dev/null || true
          docker volume rm "$VOL_DATA" "$VOL_LOGS" 2>/dev/null || true ;;
  status) docker ps -a --filter "name=^${NAME}$" --format '{{.Names}}\t{{.Status}}\t{{.Image}}'
          curl -ks "https://localhost:${HTTPS_PORT}/api/info" && echo ;;
  logs)   docker logs --tail 100 -f "$NAME" ;;
  *) echo "Usage: $0 up|setup|down|purge|status|logs"; exit 1 ;;
esac
