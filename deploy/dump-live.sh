#!/usr/bin/env bash
# =================================================================
# Read-only copy of the LIVE database (GO_LIVE.md 3.1 rehearsal, 4.3 switch night).
# Runs on the Mac, which can reach the old TiDB database.
#
#   deploy/dump-live.sh [env-file]      default env file: ~/jeearchive-move/db.env
#
# The env file holds LIVE_DB_URL (or OLD_DB_URL), e.g. mysql://user:pw@host:4000/db.
# Writes, next to the env file (chmod 600):
#   live-<UTC time>.sql.gz    the dump
#   live-<UTC time>.counts    "table<TAB>rows" for every table, read right after
# Only reads from live: one mysqldump (no locks) and COUNT(*) per table.
# TiDB rejects mysqldump's --single-transaction (ROLLBACK TO SAVEPOINT), so the
# dump is only exact while nothing writes: on switch night the old API is
# stopped first (4.2). Nothing secret is printed or put on a command line.
# Then: scp both files to the VM and run deploy/load-dump.sh there.
# =================================================================
set -euo pipefail
ENV_FILE=${1:-$HOME/jeearchive-move/db.env}
[ -r "$ENV_FILE" ] || { echo "Can't read $ENV_FILE"; exit 1; }
OUT_DIR=${OUT_DIR:-$(cd "$(dirname "$ENV_FILE")" && pwd)}
command -v mysqldump >/dev/null || { echo "mysqldump is missing (brew install mysql-client)"; exit 1; }
CA=/etc/ssl/cert.pem
[ -r "$CA" ] || CA=/etc/ssl/certs/ca-certificates.crt

umask 077
TMP=$(mktemp -d); part=""
trap 'rm -rf "$TMP"; [ -n "$part" ] && rm -f "$part"' EXIT

# --- Login → a client options file (never on a command line) ---------------
URL=$(set -a; . "$ENV_FILE"; printf '%s' "${LIVE_DB_URL:-${OLD_DB_URL:-}}")
[ -n "$URL" ] || { echo "Set LIVE_DB_URL (or OLD_DB_URL) in $ENV_FILE"; exit 1; }
URL="$URL" CA="$CA" python3 - "$TMP" <<'PY'
import os, sys, urllib.parse
u = urllib.parse.urlparse(os.environ["URL"].strip().strip('"').strip("'"))
q = lambda v: '"' + v.replace("\\", "\\\\").replace('"', '\\"') + '"'
with open(f"{sys.argv[1]}/my.cnf", "w") as f:
    f.write("[client]\n")
    f.write(f"host={u.hostname}\nport={u.port or 4000}\n")
    f.write(f"user={q(urllib.parse.unquote(u.username or ''))}\n")
    f.write(f"password={q(urllib.parse.unquote(u.password or ''))}\n")
    f.write(f"ssl-mode=VERIFY_IDENTITY\nssl-ca={os.environ['CA']}\n")
with open(f"{sys.argv[1]}/db", "w") as f: f.write(u.path.lstrip("/"))
with open(f"{sys.argv[1]}/host", "w") as f: f.write(u.hostname or "")
PY
DB=$(cat "$TMP/db"); HOST=$(cat "$TMP/host")
[ -n "$DB" ] || { echo "The URL names no database"; exit 1; }
live() { mysql --defaults-extra-file="$TMP/my.cnf" -N "$@"; }

stamp=$(date -u +%Y%m%d-%H%M%S)
out="$OUT_DIR/live-$stamp.sql.gz"
counts="$OUT_DIR/live-$stamp.counts"
echo "Live database: $HOST / $DB (read only)"
SECONDS=0

# --- 1. Dump ------------------------------------------------------------------
part="$out.part"
mysqldump --defaults-extra-file="$TMP/my.cnf" \
  --skip-lock-tables --set-gtid-purged=OFF --column-statistics=0 \
  --no-tablespaces --hex-blob --skip-triggers --default-character-set=utf8mb4 \
  "$DB" | gzip -6 > "$part"
gzip -t "$part"
gzip -dc "$part" | tail -1 | grep -q "Dump completed" || { echo "The dump is incomplete"; exit 1; }
mv "$part" "$out"; part=""
t_dump=$SECONDS

# --- 2. Row counts ----------------------------------------------------------------
: > "$counts"
for t in $(live -e "SELECT table_name FROM information_schema.tables WHERE table_schema='$DB' AND table_type='BASE TABLE' ORDER BY 1"); do
  printf '%s\t%s\n' "$t" "$(live -e "SELECT COUNT(*) FROM \`$DB\`.\`$t\`")" >> "$counts"
done
chmod 600 "$out" "$counts"

tables=$(wc -l < "$counts" | tr -d ' ')
rows=$(awk -F'\t' '{s+=$2} END {print s+0}' "$counts")
users=$(awk -F'\t' '$1=="user" {print $2}' "$counts")
echo "Dump:   $out ($(du -h "$out" | cut -f1), ${t_dump}s)"
echo "Counts: $counts ($tables tables, $rows rows, ${users:-?} users, $((SECONDS - t_dump))s)"
echo "Next:   scp both to the VM, then deploy/load-dump.sh --replace-database <dump> <counts>"
