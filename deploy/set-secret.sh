#!/usr/bin/env bash
# =================================================================
# Puts one secret into a settings file without it ever showing on screen,
# in shell history or on a command line (GO_LIVE.md 2.11).
#
#   deploy/set-secret.sh NAME                 → deploy/.env.app
#   deploy/set-secret.sh NAME .env.backup     → deploy/.env.backup
#
# Asks twice with a hidden prompt (paste works), then writes NAME=value,
# replacing an existing NAME line. The file is kept chmod 600.
# =================================================================
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
NAME=${1:-}
FILE="$HERE/${2:-.env.app}"
[[ $NAME =~ ^[A-Z][A-Z0-9_]*$ ]] || { echo "Use: set-secret.sh NAME [file in deploy/]  (NAME in CAPITALS)"; exit 1; }
case "$(basename "$FILE")" in .env | .env.app | .env.backup | .env.restore) ;; *) echo "Only .env, .env.app, .env.backup or .env.restore"; exit 1 ;; esac
[ -t 0 ] || { echo "Run it in a terminal (it asks for the value)"; exit 1; }

read -r -s -p "$NAME: " v1; echo
read -r -s -p "$NAME again: " v2; echo
[ -n "$v1" ] || { echo "Empty; nothing written."; exit 1; }
[ "$v1" = "$v2" ] || { echo "The two didn't match; nothing written."; exit 1; }
[[ $v1 != *$'\n'* && $v1 != *' '* ]] || { echo "Has spaces or line breaks; nothing written."; exit 1; }
unset v2

umask 077
touch "$FILE"
chmod 600 "$FILE"
tmp=$(mktemp "$FILE.XXXXXX")
grep -v -E "^$NAME=" "$FILE" > "$tmp" || true
printf '%s=%s\n' "$NAME" "$v1" >> "$tmp"
unset v1
mv "$tmp" "$FILE"
chmod 600 "$FILE"
echo "$NAME saved in deploy/$(basename "$FILE") (value not shown)."
