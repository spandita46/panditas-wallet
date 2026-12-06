#!/bin/bash
# Run by launchd at login (see install-autostart.sh). Starts Docker Desktop,
# the database, then the web+API server on port 80 — no sudo needed (macOS
# lets normal users bind port 80 on 0.0.0.0).
set -uo pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"
cd "$(dirname "$0")/.."

echo "[$(date)] autostart: begin"

if ! docker info >/dev/null 2>&1; then
  echo "autostart: launching Docker Desktop"
  open -ga Docker
  for _ in $(seq 1 90); do
    docker info >/dev/null 2>&1 && break
    sleep 2
  done
fi
docker info >/dev/null 2>&1 || { echo "autostart: Docker never came up"; exit 1; }

docker compose up -d db
# Wait for Postgres to accept connections
for _ in $(seq 1 30); do
  [ "$(docker inspect -f '{{.State.Health.Status}}' panditas-db 2>/dev/null)" = "healthy" ] && break
  sleep 2
done

# Rebuild the web app only if there's no build yet (run start-panditas.command
# or `pnpm --filter @panditas/web build` after pulling changes).
[ -f packages/web/dist/index.html ] || pnpm --filter @panditas/web build

echo "autostart: starting server on :80"
# exec so launchd supervises the server itself; KeepAlive restarts it on crash.
# caffeinate -s keeps the Mac awake while it runs.
SERVE_WEB=true API_PORT=80 API_HOST=0.0.0.0 \
  exec caffeinate -s pnpm --filter @panditas/api serve
