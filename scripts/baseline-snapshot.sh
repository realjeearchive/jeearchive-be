#!/usr/bin/env bash
# Saves one metrics snapshot from every service into baseline/<timestamp>/.
# Plan step 0.2. Run it at the start and end of a measurement window
# (e.g. 24 h apart) and compare the two "total" sections.
#
# Usage:
#   METRICS_TOKEN=... \
#   METRICS_URLS="api=https://api.example.com worker-update=https://update.example.com" \
#   scripts/baseline-snapshot.sh
#
# Each URL is the service's base URL (no path). Workers expose the same
# /internal/metrics on their health-check port. ?deep=1 adds Redis INFO and
# RabbitMQ queue depths (only needs to be asked from one service).
set -euo pipefail

: "${METRICS_TOKEN:?set METRICS_TOKEN}"
: "${METRICS_URLS:?set METRICS_URLS, e.g. \"api=https://... watchdog=https://...\"}"

out="baseline/$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$out"

first=1
for pair in $METRICS_URLS; do
  name="${pair%%=*}"
  url="${pair#*=}"
  query=""
  if [ "$first" = 1 ]; then query="?deep=1"; first=0; fi
  if curl -fsS --max-time 30 \
      -H "Authorization: Bearer ${METRICS_TOKEN}" \
      "${url%/}/internal/metrics${query}" -o "$out/${name}.json"; then
    echo "saved $out/${name}.json"
  else
    echo "FAILED $name ($url)" >&2
  fi
done
