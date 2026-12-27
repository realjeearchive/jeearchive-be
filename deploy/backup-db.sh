#!/usr/bin/env bash
# =================================================================
# Database backup (GO_LIVE.md 2.6 / 2.15). Runs on the VM as `deploy`.
#
#   deploy/backup-db.sh              dump → gzip → keep 7 here → upload to B2
#   deploy/backup-db.sh --no-upload  same, without the upload
#   sudo deploy/backup-db.sh --install   systemd timer, every night 21:00 UTC (02:30 IST)
#
# Azure's own backups (7-day point-in-time restore) are the first line. This
# copy lives outside Azure, so it survives the subscription being disabled,
# and it is what the move to E2E (S9) starts from.
#
# Reads the database login from deploy/.env.app (DATABASE_URL) and the B2
# upload key from deploy/.env.backup (chmod 600):
#   B2_BACKUP_KEY_ID=...    an application key for ONE bucket with writeFiles
#   B2_BACKUP_APP_KEY=...   only (add-only: it can't read or delete backups)
#   B2_BACKUP_BUCKET=jeearchive-db-backups
# Nothing secret is printed or put on a command line.
# =================================================================
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
DIR=${BACKUP_DIR:-/var/backups/jeearchive}
KEEP=7
MYSQL_IMAGE=mysql:8.4

if [ "${1:-}" = --install ]; then
  [ "$(id -u)" = 0 ] || { echo "Run --install with sudo"; exit 1; }
  owner=$(stat -c %U "$HERE")
  install -d -m 750 -o "$owner" -g "$owner" "$DIR"
  cat > /etc/systemd/system/jeearchive-backup.service <<UNIT
[Unit]
Description=JEE Archive database backup
Wants=network-online.target docker.service
After=network-online.target docker.service

[Service]
Type=oneshot
User=$owner
ExecStart=$HERE/backup-db.sh
UNIT
  cat > /etc/systemd/system/jeearchive-backup.timer <<'UNIT'
[Unit]
Description=JEE Archive database backup, nightly

[Timer]
OnCalendar=*-*-* 21:00:00 UTC
RandomizedDelaySec=5m
Persistent=true

[Install]
WantedBy=timers.target
UNIT
  systemctl daemon-reload
  systemctl enable --now jeearchive-backup.timer
  systemctl list-timers jeearchive-backup.timer --no-pager
  exit 0
fi

UPLOAD=1
[ "${1:-}" = --no-upload ] && UPLOAD=0
[ -f "$HERE/.env.app" ] || { echo "deploy/.env.app is missing"; exit 1; }
mkdir -p "$DIR"
umask 077
TMP=$(mktemp -d); out=""
trap 'rm -rf "$TMP"; [ -n "$out" ] && rm -f "$out.part"' EXIT
log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" | tee -a "$DIR/backup.log"; }

# --- Database login → a client options file (never on a command line) --------
DATABASE_URL=$(grep -E '^DATABASE_URL=' "$HERE/.env.app" | tail -1 | cut -d= -f2-)
[ -n "$DATABASE_URL" ] || { echo "DATABASE_URL is missing in .env.app"; exit 1; }
DATABASE_URL="$DATABASE_URL" python3 - "$TMP" <<'PY'
import os, sys, urllib.parse
u = urllib.parse.urlparse(os.environ["DATABASE_URL"].strip().strip('"').strip("'"))
q = urllib.parse.parse_qs(u.query)
tls = q.get("ssl", ["true"])[0] != "false"
host = u.hostname
out = sys.argv[1]
with open(f"{out}/my.cnf", "w") as f:
    f.write("[client]\n")
    f.write(f"host={host}\nport={u.port or 3306}\n")
    q2 = lambda v: '"' + v.replace("\\", "\\\\").replace('"', '\\"') + '"'
    f.write(f"user={q2(urllib.parse.unquote(u.username))}\n")
    f.write(f"password={q2(urllib.parse.unquote(u.password))}\n")
    if tls:
        f.write("ssl-mode=VERIFY_IDENTITY\nssl-ca=/ca.pem\n")
    else:
        f.write("ssl-mode=DISABLED\n")
with open(f"{out}/db", "w") as f: f.write(u.path.lstrip("/"))
with open(f"{out}/net", "w") as f: f.write("compose" if host == "mysql" else "host")
with open(f"{out}/tls", "w") as f: f.write("1" if tls else "0")
PY
DB=$(cat "$TMP/db")
RUN_ARGS=(-v "$TMP/my.cnf:/my.cnf:ro")
# The e2e database lives on the Compose network; Azure's is reached like any host.
[ "$(cat "$TMP/net")" = compose ] && RUN_ARGS+=(--network jeearchive_default)
# The host's CA bundle verifies Azure's certificate (DigiCert / Microsoft roots).
[ "$(cat "$TMP/tls")" = 1 ] && RUN_ARGS+=(-v /etc/ssl/certs/ca-certificates.crt:/ca.pem:ro)

stamp=$(date -u +%Y%m%d-%H%M%S)
name="jeearchive-$stamp.sql.gz"
out="$DIR/$name"
log "dump $DB → $name"
# mysqldump from the official 8.4 image (same version as the server).
docker run --rm -i "${RUN_ARGS[@]}" "$MYSQL_IMAGE" mysqldump --defaults-extra-file=/my.cnf \
  --single-transaction --quick --set-gtid-purged=OFF --no-tablespaces \
  --triggers --hex-blob --default-character-set=utf8mb4 "$DB" \
  | gzip -6 > "$out.part"
gzip -t "$out.part"
gzip -dc "$out.part" | tail -1 | grep -q "Dump completed" || { log "FAILED: dump incomplete"; exit 1; }
mv "$out.part" "$out"
size=$(du -h "$out" | cut -f1)
sha1=$( (sha1sum "$out" 2>/dev/null || shasum -a 1 "$out") | cut -d' ' -f1)
log "ok $name $size sha1 $sha1"

# Keep the newest $KEEP here.
ls -1t "$DIR"/jeearchive-*.sql.gz 2>/dev/null | tail -n +$((KEEP + 1)) | xargs -r rm -f

[ "$UPLOAD" = 1 ] || { log "upload skipped (--no-upload)"; exit 0; }

# --- Upload to Backblaze B2 (native API, add-only key) ------------------------
[ -f "$HERE/.env.backup" ] || { log "FAILED: deploy/.env.backup is missing; backup kept only on the VM"; exit 1; }
B2_BACKUP_KEY_ID=$(grep -E '^B2_BACKUP_KEY_ID=' "$HERE/.env.backup" | cut -d= -f2-)
B2_BACKUP_APP_KEY=$(grep -E '^B2_BACKUP_APP_KEY=' "$HERE/.env.backup" | cut -d= -f2-)
B2_BACKUP_BUCKET=$(grep -E '^B2_BACKUP_BUCKET=' "$HERE/.env.backup" | cut -d= -f2-)
: "${B2_BACKUP_BUCKET:=jeearchive-db-backups}"
[ -n "$B2_BACKUP_KEY_ID" ] && [ -n "$B2_BACKUP_APP_KEY" ] || { log "FAILED: B2 key missing in .env.backup"; exit 1; }

printf 'user = "%s:%s"\n' "$B2_BACKUP_KEY_ID" "$B2_BACKUP_APP_KEY" > "$TMP/auth.curl"
curl -sS --fail-with-body -K "$TMP/auth.curl" https://api.backblazeb2.com/b2api/v3/b2_authorize_account > "$TMP/auth.json" ||
  { log "FAILED: B2 authorize"; exit 1; }
BUCKET="$B2_BACKUP_BUCKET" python3 - "$TMP" <<'PY'
import json, os, sys
d = json.load(open(f"{sys.argv[1]}/auth.json"))
api = d["apiInfo"]["storageApi"]
# A key limited to one bucket names it directly (bucketId/bucketName);
# older replies list it under allowed.buckets.
buckets = api.get("allowed", {}).get("buckets") or []
if api.get("bucketName"):
    buckets.append({"id": api.get("bucketId"), "name": api["bucketName"]})
ids = [b["id"] for b in buckets if b.get("name") == os.environ["BUCKET"]]
if not ids:
    sys.exit("the key is not limited to bucket " + os.environ["BUCKET"])
open(f"{sys.argv[1]}/api", "w").write(api["apiUrl"])
open(f"{sys.argv[1]}/bucket", "w").write(ids[0])
open(f"{sys.argv[1]}/auth.hdr", "w").write("header = \"Authorization: " + d["authorizationToken"] + "\"\n")
PY
curl -sS --fail-with-body -K "$TMP/auth.hdr" -H "Content-Type: application/json" \
  -d "{\"bucketId\":\"$(cat "$TMP/bucket")\"}" "$(cat "$TMP/api")/b2api/v3/b2_get_upload_url" > "$TMP/upload.json" ||
  { log "FAILED: B2 get_upload_url"; exit 1; }
python3 - "$TMP" <<'PY'
import json, sys
d = json.load(open(f"{sys.argv[1]}/upload.json"))
open(f"{sys.argv[1]}/upurl", "w").write(d["uploadUrl"])
open(f"{sys.argv[1]}/up.hdr", "w").write("header = \"Authorization: " + d["authorizationToken"] + "\"\n")
PY
curl -sS --fail-with-body -K "$TMP/up.hdr" \
  -H "X-Bz-File-Name: db/$name" -H "Content-Type: application/gzip" -H "X-Bz-Content-Sha1: $sha1" \
  --data-binary "@$out" "$(cat "$TMP/upurl")" > "$TMP/done.json" ||
  { log "FAILED: B2 upload"; exit 1; }
fileid=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["fileId"])' "$TMP/done.json")
log "uploaded db/$name to $B2_BACKUP_BUCKET (file id ${fileid:0:24}…)"
