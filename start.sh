#!/usr/bin/env bash
# E_2 wallet agent: build and start everything with one command.
#
#   ./start.sh            build (first run: models are baked in, takes a while) and start, then follow the logs
#   ./start.sh down       stop everything (data is kept)
#   ./start.sh reset      stop and DELETE all data, keys and the RAG corpus (asks first)
#   ./start.sh logs       follow the logs
#   ./start.sh status     show the services
#
# Nothing to configure: open the app, sign in with your wallet, and add your own API keys in
# Settings → Developer → API keys. Optional overrides go in docker/local.env (e.g. your own RPC URLs).
set -euo pipefail
cd "$(dirname "$0")"

WEB_PORT="${WEB_PORT:-8080}"
export WEB_PORT PUBLIC_ORIGIN="${PUBLIC_ORIGIN:-http://localhost:${WEB_PORT}}" PUBLIC_HOST="${PUBLIC_HOST:-localhost:${WEB_PORT}}"
export DOCKER_BUILDKIT=1 COMPOSE_DOCKER_CLI_BUILD=1

say()  { printf '\033[1;34m[e2]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[e2]\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31m[e2]\033[0m %s\n' "$*" >&2; exit 1; }

compose() { docker compose "$@"; }

require_docker() {
  command -v docker >/dev/null 2>&1 || die "Docker is not installed. Install Docker Desktop or Docker Engine: https://docs.docker.com/get-docker/"
  docker info >/dev/null 2>&1 || die "Docker is installed but not running (or you lack permission). Start Docker, or add yourself to the 'docker' group."
  docker compose version >/dev/null 2>&1 || die "Docker Compose v2 is missing. Install the compose plugin: https://docs.docker.com/compose/install/"
  docker buildx version >/dev/null 2>&1 || warn "docker buildx not found; builds still work but without BuildKit caching."
}

check_disk() {
  local root avail_kb
  root="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || echo /var/lib/docker)"
  avail_kb="$(df -Pk "$root" 2>/dev/null | awk 'NR==2 {print $4}')" || return 0
  [ -n "$avail_kb" ] || return 0
  if [ "$avail_kb" -lt $((12 * 1024 * 1024)) ] && ! docker image inspect e2/core:latest >/dev/null 2>&1; then
    warn "Only $((avail_kb / 1024 / 1024)) GB free for Docker. The first build needs about 12 GB (images ~6 GB + build cache)."
    warn "Free some space (e.g. 'docker system prune') if the build fails with 'no space left on device'."
  fi
}

wait_healthy() { # <service> <timeout-seconds> <label>
  local svc=$1 timeout=$2 label=$3 id state waited=0
  while :; do
    id="$(compose ps -q "$svc" 2>/dev/null || true)"
    state="$( [ -n "$id" ] && docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$id" 2>/dev/null || echo starting)"
    case "$state" in
      healthy) say "$label: ready"; return 0 ;;
      unhealthy|exited|dead) warn "$label: $state. Last logs:"; compose logs --tail 40 "$svc" >&2; return 1 ;;
    esac
    [ "$waited" -ge "$timeout" ] && { warn "$label: still starting after ${timeout}s (state: $state). Check './start.sh logs'."; return 1; }
    sleep 5; waited=$((waited + 5))
    [ $((waited % 30)) -eq 0 ] && say "$label: starting… (${waited}s; first start loads the firewall models and builds the RAG corpus)"
  done
}

cmd="${1:-up}"
case "$cmd" in
  up|start)
    require_docker
    check_disk
    say "Building images (first run downloads and bakes the models: this takes a while; later runs reuse the cache)…"
    compose build
    say "Starting services…"
    compose up -d
    ok=1
    wait_healthy core 900 "core (server, agent, firewall, simulator)" || ok=0
    wait_healthy rag 1800 "rag (contract corpus)" || warn "Contract generation will be unavailable until rag is ready; the rest of the app works."
    wait_healthy web 120 "web" || ok=0
    if [ "$ok" = 1 ]; then
      cat <<EOF

  ✅  E_2 is running:  ${PUBLIC_ORIGIN}

  1. Open it, connect your wallet (Sepolia) and sign in.
  2. Settings → Developer → API keys: add your OpenAI (or compatible) model key.
     Optional: Pinecone (better custom contracts), Etherscan (ABIs and source), CoinGecko (prices).
  No keys are shipped with this app; each user uses their own.

  ./start.sh logs | down | status

EOF
      say "Following logs (Ctrl-C stops following; the app keeps running)…"
      compose logs -f --tail 20 || true
    else
      die "Some services did not start. See the logs above, or run './start.sh logs'."
    fi
    ;;
  down|stop) require_docker; compose down ;;
  logs) require_docker; compose logs -f --tail 100 ;;
  status|ps) require_docker; compose ps ;;
  reset)
    require_docker
    read -r -p "This deletes all chats, settings, saved API keys and database keys. Type 'delete' to continue: " answer
    [ "$answer" = "delete" ] || die "Cancelled."
    compose down -v
    say "All data removed. Run ./start.sh to start fresh."
    ;;
  *) die "Unknown command '$cmd'. Use: up | down | logs | status | reset" ;;
esac
