#!/usr/bin/env bash
# Owner-facing compatibility entry point. Use the same canonical provisioning
# code as install-systemd-user.sh, never a second token store or EnvironmentFile.
set -Eeuo pipefail
REPO="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
NODE="${DEVMOTER_HOME_NODE:-$(command -v node || true)}"
if [ -z "$NODE" ]; then
  echo "Node.js is required; set DEVMOTER_HOME_NODE or install Node.js." >&2
  exit 1
fi
exec "$NODE" "$REPO/runtime/src/cli.ts" provision-service-tokens
