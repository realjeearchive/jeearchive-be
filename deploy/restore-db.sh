#!/usr/bin/env bash
# =================================================================
# Proves a backup can be restored (GO_LIVE.md 2.15). Runs on the VM.
#
#   deploy/restore-db.sh /var/backups/jeearchive/jeearchive-<stamp>.sql.gz
#
# Loads the dump into a scratch database `jeearchive_restore` on the same
# server, compares the row count of every table with the live database,
# then drops the scratch database. The live database is only read.
#
# Needs an admin login that may create databases, in deploy/.env.restore
# (chmod 600; delete it after the test):
#   RESTORE_ADMIN_USER=...
#   RESTORE_ADMIN_PASSWORD=...
# Host, port and TLS come from DATABASE_URL in deploy/.env.app.
# Nothing secret is printed or put on a command line.
# =================================================================
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
FILE=${1:-}
SCRATCH=jeearchive_restore
MYSQL_IMAGE=mysql:8.4

[ -n "$FILE" ] && [ -f "$FILE" ] || { echo "Use: restore-db.sh <backup .sql.gz>"; exit 1; }
gzip -t "$FILE" || { echo "$FILE is not a complete gzip file"; exit 1; }
for f in .env.app .env.restore; do [ -f "$HERE/$f" ] || { echo "deploy/$f is missing"; exit 1; }; done
umask 077
TMP=$(mktemp -d)
cleanup() { rm -rf "$TMP"; }
trap cleanup EXIT

DATABASE_URL=$(grep -E '^DATABASE_URL=' "$HERE/.env.app" | tail -1 | cut -d= -f2-)
ADMIN_USER=$(grep -E '^RESTORE_ADMIN_USER=' "$HERE/.env.restore" | cut -d= -f2-)
ADMIN_PASSWORD=$(grep -E '^RESTORE_ADMIN_PASSWORD=' "$HERE/.env.restore" | cut -d= -f2-)
[ -n "$DATABASE_URL" ] && [ -n "$ADMIN_USER" ] && [ -n "$ADMIN_PASSWORD" ] || { echo "login settings missing"; exit 1; }
DATABASE_URL="$DATABASE_URL" ADMIN_USER="$ADMIN_USER" ADMIN_PASSWORD="$ADMIN_PASSWORD" python3 - "$TMP" <<'PY'
import os, sys, urllib.parse
u = urllib.parse.urlparse(os.environ["DATABASE_URL"].strip().strip('"').strip("'"))
tls = urllib.parse.parse_qs(u.query).get("ssl", ["true"])[0] != "false"
q = lambda v: '"' + v.replace("\\", "\\\\").replace('"', '\\"') + '"'
out = sys.argv[1]
with open(f"{out}/my.cnf", "w") as f:
    f.write(f"[client]\nhost={u.hostname}\nport={u.port or 3306}\n")
    f.write(f"user={q(os.environ['ADMIN_USER'])}\npassword={q(os.environ['ADMIN_PASSWORD'])}\n")
    f.write("ssl-mode=VERIFY_IDENTITY\nssl-ca=/ca.pem\n" if tls else "ssl-mode=DISABLED\n")
open(f"{out}/db", "w").write(u.path.lstrip("/"))
open(f"{out}/net", "w").write("compose" if u.hostname == "mysql" else "host")
open(f"{out}/tls", "w").write("1" if tls else "0")
PY
LIVE=$(cat "$TMP/db")
[ "$LIVE" != "$SCRATCH" ] || { echo "DATABASE_URL points at $SCRATCH itself; stopping."; exit 1; }
RUN_ARGS=(-v "$TMP/my.cnf:/my.cnf:ro")
[ "$(cat "$TMP/net")" = compose ] && RUN_ARGS+=(--network jeearchive_default)
[ "$(cat "$TMP/tls")" = 1 ] && RUN_ARGS+=(-v /etc/ssl/certs/ca-certificates.crt:/ca.pem:ro)
sql() { docker run --rm -i "${RUN_ARGS[@]}" "$MYSQL_IMAGE" mysql --defaults-extra-file=/my.cnf "$@"; }

# From here on, always drop the scratch database on exit.
cleanup() { sql -e "DROP DATABASE IF EXISTS \`$SCRATCH\`" 2>/dev/null || true; rm -rf "$TMP"; }

echo "Loading $(basename "$FILE") into $SCRATCH ..."
sql -e "DROP DATABASE IF EXISTS \`$SCRATCH\`; CREATE DATABASE \`$SCRATCH\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"
start=$(date +%s)
gzip -dc "$FILE" | sql "$SCRATCH"
echo "Loaded in $(($(date +%s) - start)) s. Comparing every table with $LIVE ..."

# For every table in both databases: exact COUNT(*) (information_schema's counts
# are estimates) and CHECKSUM TABLE (the contents; same server, so comparable).
counts() {
  local db=$1 tables t
  tables=$(sql -N -e "SELECT table_name FROM information_schema.tables WHERE table_schema='$db' AND table_type='BASE TABLE' ORDER BY table_name")
  {
    for t in $tables; do
      printf 'SELECT "%s", COUNT(*) FROM `%s`.`%s`;\n' "$t" "$db" "$t"
      printf 'CHECKSUM TABLE `%s`.`%s`;\n' "$db" "$t"
    done
  } | sql -N | awk -v db="$db." '{ if (NR % 2) { name = $1; n = $2 } else { sub("^" db, "", $1); print name, n, $2 } }'
}
counts "$SCRATCH" > "$TMP/restored"
counts "$LIVE" > "$TMP/live"

if diff "$TMP/live" "$TMP/restored" > "$TMP/diff"; then
  echo "OK: $(wc -l < "$TMP/live" | tr -d ' ') tables, $(awk '{s+=$2} END {print s}' "$TMP/live") rows; counts and contents (checksums) all equal."
  status=0
else
  echo "Tables differ (table, rows, checksum; < live, > restored). Expected only for tables written since the backup:"
  cat "$TMP/diff"
  status=2
fi
echo "Dropping $SCRATCH."
exit $status
