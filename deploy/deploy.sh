#!/usr/bin/env bash
# =================================================================
# Deploy the checked-out commit with no downtime (plan step 9.1).
#
#   ./deploy/deploy.sh              build this commit, migrate, roll out
#   ./deploy/deploy.sh --rollback   list the images you can go back to
#   TAG=<commit> ./deploy/deploy.sh --no-build   go back to an older image
#                                   (migrations are not undone)
#
# Order: build image → run DB migrations → api1 (wait until ready) →
# api2 (wait) → worker. Caddy sends traffic to whichever API copy is ready,
# so students never hit a stopped server.
# =================================================================
set -euo pipefail
cd "$(dirname "$0")"
[ -f .env ] || { echo "deploy/.env is missing (copy .env.example)"; exit 1; }
[ -f .env.app ] || { echo "deploy/.env.app is missing (the app's settings)"; exit 1; }

if [ "${1:-}" = "--rollback" ]; then
  echo "Images on this VM (newest first); deploy one with TAG=<tag> ./deploy/deploy.sh --no-build"
  live=$(docker inspect -f '{{.Config.Image}}' "$(docker compose ps -q api1)" 2>/dev/null || true)
  echo "Live now: ${live:-unknown}"
  docker image ls jeearchive-be --format '{{.CreatedAt}}\t{{.Tag}}' | sort -r | cut -f2 | grep -vx -e latest -e '<none>'
  exit 0
fi

export TAG="${TAG:-$(git rev-parse --short HEAD)}"
echo "== Deploying jeearchive-be:$TAG"

if [ "${1:-}" != "--no-build" ]; then
  docker compose build api1
  echo "== Database migrations"
  # --profile: without it Compose skips env_file for this profile-only service.
  docker compose --profile tools run --rm migrate
fi

echo "== Checking the Caddyfile"
if ! out=$(docker compose run --rm --no-deps -T caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1); then
  echo "$out" | tail -5; echo "!! Caddyfile is invalid; nothing was changed."; exit 1
fi

# Redis, RabbitMQ and Caddy: started if not running, left alone otherwise.
docker compose up -d valkey rabbitmq
docker compose up -d --no-deps caddy
# Pick up Caddyfile edits without dropping connections.
docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile 2>/dev/null

wait_ready() {
  local svc=$1 cid st
  for _ in $(seq 1 60); do
    cid=$(docker compose ps -q "$svc")
    st=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$cid" 2>/dev/null || echo missing)
    [ "$st" = healthy ] && return 0
    sleep 2
  done
  echo "!! $svc did not become ready in 2 minutes. Logs:"; docker compose logs --tail 50 "$svc"
  echo "!! The other API copy is still serving. Fix, or roll back with --rollback."
  exit 1
}

for svc in api1 api2; do
  echo "== Restarting $svc"
  docker compose up -d --no-deps "$svc"
  wait_ready "$svc"
  sleep 6 # let Caddy's health check (every 5 s) see it before stopping the other
done

echo "== Restarting worker"
docker compose up -d --no-deps worker

# Keep the live image and the 2 newest others for rollback; untag the rest.
docker image ls jeearchive-be --format '{{.CreatedAt}}\t{{.Tag}}' | sort -r | cut -f2 \
  | grep -vx -e "$TAG" -e latest -e '<none>' | tail -n +3 \
  | xargs -r -I{} docker image rm "jeearchive-be:{}" >/dev/null 2>&1 || true
docker image prune -f >/dev/null
echo "== Done: jeearchive-be:$TAG is live"
docker compose ps --format 'table {{.Service}}\t{{.Status}}'
