#!/usr/bin/env bash
# Explicitly issue and install the least-privilege service credentials used by
# the existing HOME/FAST integration. Token values are never printed or logged
# by this script; Security Agent stores only their digests.
set -Eeuo pipefail

SECURITY_BIN="${DEVMOTER_SECURITY_BIN:-${XDG_DATA_HOME:-$HOME/.local/share}/devmoter-home/bin/devmoter-security}"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/devmoter-home"
ENV_FILE="$CONFIG_DIR/env"
AUTH_ENV="$CONFIG_DIR/integration-service-auth.env"
HOME_OUT="${DEVMOTER_HOME_SERVICE_TOKEN_FILE:-$CONFIG_DIR/home-service-token}"
FAST_OUT="${DEVMOTER_SECURITY_AGENT_TOKEN_FILE:-$CONFIG_DIR/fast-service-token}"

if [ ! -x "$SECURITY_BIN" ]; then
  echo "Security Agent CLI not found: $SECURITY_BIN" >&2
  echo "Run devmoter first so the Security Agent is built." >&2
  exit 1
fi

setting() {
  local key="$1" fallback="$2" value=""
  if [ -f "$ENV_FILE" ]; then
    value="$(sed -n "s/^[[:space:]]*$key[[:space:]]*=[[:space:]]*//p" "$ENV_FILE" | tail -n 1)"
    case "$value" in
      \"*\") value="${value#\"}"; value="${value%\"}" ;;
      \'*\') value="${value#\'}"; value="${value%\'}" ;;
    esac
  fi
  printf '%s' "${value:-$fallback}"
}

SECURITY_PORT="$(setting DEVMOTER_SECURITY_PORT 8795)"
if [[ ! "$SECURITY_PORT" =~ ^[1-9][0-9]{0,4}$ ]] || [ "$SECURITY_PORT" -gt 65535 ]; then
  echo "DEVMOTER_SECURITY_PORT is not a valid TCP port: $SECURITY_PORT" >&2
  exit 1
fi

mkdir -p "$CONFIG_DIR"
chmod 700 "$CONFIG_DIR" 2>/dev/null || true

write_secret_file() {
  local out="$1" token="$2" tmp
  tmp="$(mktemp "$CONFIG_DIR/.service-token.XXXXXX")"
  chmod 600 "$tmp"
  printf '%s\n' "$token" > "$tmp"
  mv -f "$tmp" "$out"
}

issue_token() {
  local principal="$1" out="$2" token
  if [ -s "$out" ]; then
    local existing
    existing="$(tr -d '\r\n' < "$out")"
    if [[ ! "$existing" =~ ^dsasvc_[0-9a-f]{64}$ ]]; then
      echo "$principal token file does not contain the expected service-token shape: $out" >&2
      echo "Rotate/revoke it explicitly with devmoter security service; nothing was changed." >&2
      return 1
    fi
    if [ "$(stat -c %a "$out" 2>/dev/null || echo 600)" != "600" ]; then
      echo "$principal token file must have mode 0600: $out" >&2
      return 1
    fi
    unset existing
    echo "$principal token file already exists: $out (left unchanged)"
    return 0
  fi
  # `service issue` writes metadata to stderr and the once-only token to stdout.
  # Capture stdout in memory only long enough to write the 0600 file.
  token="$("$SECURITY_BIN" service issue --principal "$principal")"
  if [[ ! "$token" =~ ^dsasvc_[0-9a-f]{64}$ ]]; then
    echo "Security Agent returned an unexpected service-token shape for $principal; nothing was written." >&2
    return 1
  fi
  write_secret_file "$out" "$token"
  unset token
  echo "$principal token installed at $out (0600; value not shown)."
}

issue_token service:home "$HOME_OUT"
# FAST uses this credential only as its own agent:fast-codex identity when it
# asks Security Agent whether existing local operations are allowed. It is not
# used as evidence of HOME's identity and has no sign-in scope.
issue_token agent:fast-codex "$FAST_OUT"

# Keep FAST's behavior unchanged until both credentials exist: the systemd unit
# treats this optional environment file as absent before explicit setup.
tmp="$(mktemp "$CONFIG_DIR/.integration-service-auth.XXXXXX")"
chmod 600 "$tmp"
{
  printf 'DEVMOTER_SECURITY_AGENT_URL=http://127.0.0.1:%s\n' "$SECURITY_PORT"
  printf 'DEVMOTER_SECURITY_AGENT_TOKEN_FILE=%s\n' "$FAST_OUT"
} > "$tmp"
mv -f "$tmp" "$AUTH_ENV"

echo "Integration service authentication is configured in $AUTH_ENV."
echo "Restart HOME and FAST to pick it up: systemctl --user restart devmoter-home.service devmoter-home-fast.service"
