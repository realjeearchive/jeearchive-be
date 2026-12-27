#!/usr/bin/env bash
# =================================================================
# Load a live dump into the server's database (GO_LIVE.md 3.2 rehearsal,
# 4.4 switch night). Runs on the VM as `deploy`, from the repo.
#
#   deploy/load-dump.sh --replace-database live-X.sql.gz [live-X.counts] [--no-backup]
#
# This REPLACES the database named in deploy/.env.app. In order:
#   1. stop api1, api2, worker
#   2. back up the current database (backup-db.sh --no-upload), unless --no-backup
#   3. drop and re-create it (utf8mb4_unicode_ci), load the dump
#   4. compare row counts with the .counts file from dump-live.sh: must be equal
#   5. empty Valkey and every RabbitMQ queue (nothing from before may replay)
#   6. run the migrations with the image api1 is running
#   7. start api1, api2, worker and wait until healthy
# Prints a timetable. Exit 3 if row counts differ. Nothing secret is printed.
# =================================================================
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
MYSQL_IMAGE=mysql:8.4
[ "${1:-}" = --replace-database ] || { sed -n '3,17p' "$0" | sed 's/^# \{0,1\}//'; exit 1; }
shift
DUMP=""; COUNTS=""; BACKUP=1
for a in "$@"; do
  case "$a" in
    --no-backup) BACKUP=0 ;;
    *.sql.gz) DUMP=$a ;;
    *.counts) COUNTS=$a ;;
    *) echo "Unknown argument: $a"; exit 1 ;;
  esac
done
[ -r "$DUMP" ] || { echo "Give the dump (.sql.gz) to load"; exit 1; }
[ -z "$COUNTS" ] || [ -r "$COUNTS" ] || { echo "Can't read $COUNTS"; exit 1; }
[ -f "$HERE/.env.app" ] && [ -f "$HERE/.env" ] || { echo "deploy/.env and .env.app are needed"; exit 1; }
cd "$HERE"

umask 077
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
T0=$SECONDS; last=$SECONDS; steps=()
step() { echo "== $(date -u +%H:%M:%S) $*"; }
done_step() { steps+=("$(printf '%4ss  %s' $((SECONDS - last)) "$1")"); last=$SECONDS; }

# --- Database login → a client options file (as in backup-db.sh) -------------
DATABASE_URL=$(grep -E '^DATABASE_URL=' .env.app | tail -1 | cut -d= -f2-)
DATABASE_URL="$DATABASE_URL" python3 - "$TMP" <<'PY'
import os, sys, urllib.parse
u = urllib.parse.urlparse(os.environ["DATABASE_URL"].strip().strip('"').strip("'"))
tls = urllib.parse.parse_qs(u.query).get("ssl", ["true"])[0] != "false"
q = lambda v: '"' + v.replace("\\", "\\\\").replace('"', '\\"') + '"'
with open(f"{sys.argv[1]}/my.cnf", "w") as f:
    f.write(f"[client]\nhost={u.hostname}\nport={u.port or 3306}\n")
    f.write(f"user={q(urllib.parse.unquote(u.username))}\npassword={q(urllib.parse.unquote(u.password))}\n")
    f.write("default-character-set=utf8mb4\n")
    f.write("ssl-mode=VERIFY_IDENTITY\nssl-ca=/ca.pem\n" if tls else "ssl-mode=DISABLED\n")
open(f"{sys.argv[1]}/db", "w").write(u.path.lstrip("/"))
open(f"{sys.argv[1]}/net", "w").write("compose" if u.hostname == "mysql" else "host")
open(f"{sys.argv[1]}/tls", "w").write("1" if tls else "0")
PY
DB=$(cat "$TMP/db")
RUN_ARGS=(-v "$TMP/my.cnf:/my.cnf:ro")
[ "$(cat "$TMP/net")" = compose ] && RUN_ARGS+=(--network jeearchive_default)
[ "$(cat "$TMP/tls")" = 1 ] && RUN_ARGS+=(-v /etc/ssl/certs/ca-certificates.crt:/ca.pem:ro)
sql() { docker run --rm -i "${RUN_ARGS[@]}" "$MYSQL_IMAGE" mysql --defaults-extra-file=/my.cnf "$@"; }

TAG=$(docker inspect -f '{{.Config.Image}}' jeearchive-api1-1 2>/dev/null | cut -d: -f2)
[ -n "$TAG" ] || TAG=latest
export TAG
echo "Loading $(basename "$DUMP") ($(du -h "$DUMP" | cut -f1)) into '$DB'; app image jeearchive-be:$TAG"

step "Checking the dump"
gzip -t "$DUMP"
gzip -dc "$DUMP" | tail -1 | grep -q "Dump completed" || { echo "The dump is incomplete"; exit 1; }
sql -N -e "SELECT 1" >/dev/null
done_step "check dump + database login"

step "1. Stopping api1, api2, worker"
docker compose stop api1 api2 worker >/dev/null 2>&1
done_step "stop the app"

if [ $BACKUP = 1 ]; then
  step "2. Backing up the current database"
  "$HERE/backup-db.sh" --no-upload | tail -1
  done_step "safety backup"
fi

step "3. Re-creating '$DB' and loading the dump"
sql -e "DROP DATABASE IF EXISTS \`$DB\`; CREATE DATABASE \`$DB\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
gzip -dc "$DUMP" | sql "$DB"
done_step "drop, create, load"

bad=0
if [ -n "$COUNTS" ]; then
  step "4. Comparing row counts with $(basename "$COUNTS")"
  n=0
  while IFS=$'\t' read -r t want; do
    [ -n "$t" ] || continue
    got=$(sql -N -e "SELECT COUNT(*) FROM \`$DB\`.\`$t\`" </dev/null 2>/dev/null || echo missing)
    n=$((n + 1))
    [ "$got" = "$want" ] || { echo "   DIFFERS: $t live=$want here=$got"; bad=1; }
  done < "$COUNTS"
  [ $bad = 0 ] && echo "   all $n tables equal" || echo "   !! ROW COUNTS DIFFER (see above)"
  done_step "row counts"
fi

step "5. Emptying Valkey and the RabbitMQ queues"
pw=$(grep -E '^VALKEY_PASSWORD=' .env | cut -d= -f2-)
printf 'AUTH %s\nFLUSHALL\n' "$pw" | docker compose exec -T valkey valkey-cli >/dev/null 2>&1
for q in $(docker compose exec -T rabbitmq rabbitmqctl list_queues -q name 2>/dev/null | tail -n +2); do
  docker compose exec -T rabbitmq rabbitmqctl purge_queue -q "$q" >/dev/null
done
done_step "empty Valkey + queues"

step "6. Migrations"
before=$(sql -N -e "SELECT COUNT(*) FROM \`$DB\`._prisma_migrations WHERE finished_at IS NOT NULL" 2>/dev/null || echo 0)
docker compose --profile tools run --rm migrate 2>&1 | grep -E "Applying migration|No pending|All migrations|Error|P[0-9]{4}" | sed 's/^/   /'
after=$(sql -N -e "SELECT COUNT(*) FROM \`$DB\`._prisma_migrations WHERE finished_at IS NOT NULL")
echo "   applied $((after - before)) (now $after)"
done_step "migrations"

step "7. Starting api1, api2, worker"
docker compose start api1 api2 worker >/dev/null 2>&1
for _ in $(seq 1 60); do
  s=$(docker inspect -f '{{.State.Health.Status}}' jeearchive-api1-1 jeearchive-api2-1 jeearchive-worker-1 | sort -u | tr '\n' ' ')
  [ "$s" = "healthy " ] && break
  sleep 3
done
echo "   health: $s"
done_step "start + healthy"

echo
echo "Timetable (total $((SECONDS - T0))s):"
printf '  %s\n' "${steps[@]}"
[ $bad = 0 ] || exit 3
