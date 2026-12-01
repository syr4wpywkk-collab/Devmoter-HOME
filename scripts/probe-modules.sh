#!/usr/bin/env bash
# Probe already-validated module readiness endpoints. Arguments are MODULE=URL.
# A module that does not answer is reported but does not fail HOME's update.
set -Eeuo pipefail

if [ "$#" -eq 0 ]; then
  echo "Usage: bash scripts/probe-modules.sh MODULE=URL [MODULE=URL ...]" >&2
  exit 2
fi

for spec in "$@"; do
  module="${spec%%=*}"
  probe="${spec#*=}"
  if [ "$module" = "$spec" ] || [[ ! "$module" =~ ^(fast|base|agent|wrapper)$ ]] || [[ ! "$probe" =~ ^http://127\.0\.0\.1:[1-9][0-9]{0,4}/(api/health|v1/health|healthz|v1/integration/health)$ ]]; then
    echo "invalid module probe: $spec" >&2
    exit 2
  fi

  code=""
  for _ in $(seq 1 "${DEVMOTER_UP_WAIT_SECONDS:-60}"); do
    code="$(curl -s -o /dev/null --max-time 2 -w '%{http_code}' "$probe" 2>/dev/null || true)"
    # FAST answers 401 until sign-in; any non-5xx HTTP answer means the process is up.
    if [[ "$code" =~ ^[234][0-9][0-9]$ ]]; then break; fi
    sleep 1
  done
  if [[ "$code" =~ ^[234][0-9][0-9]$ ]]; then
    echo "$module: ${probe%/*}/ で起動しました"
  else
    echo "$module: 起動を確認できませんでした (HOME は動いています)。ログ: devmoter logs $module" >&2
  fi
done
