#!/usr/bin/env bash
# Install or update the devmoter-home.service user unit (HOME on 127.0.0.1:8788).
#   (no args)  write the unit when it changed and run daemon-reload
#   --check    report installed / missing / outdated / custom, change nothing
#   --print    print the rendered unit, change nothing
# DEVMOTER_HOME_PORT (default 8788) and DEVMOTER_HOME_NODE (default: node on
# PATH) are read at install time. Per-machine settings go in the env file
# (~/.config/devmoter-home/env), which overrides the unit's Environment=.
# Refuses to replace a unit it did not write.
set -Eeuo pipefail

MODE="install"
case "${1:-}" in
  "") ;;
  --check) MODE="check" ;;
  --print) MODE="print" ;;
  *) echo "Usage: bash scripts/install-systemd-user.sh [--check|--print]" >&2; exit 2 ;;
esac
if [ "$#" -gt 1 ]; then echo "Only one mode is accepted." >&2; exit 2; fi

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
UNIT_DIR="$CONFIG_HOME/systemd/user"
UNIT_FILE="$UNIT_DIR/devmoter-home.service"
ENV_DIR="$CONFIG_HOME/devmoter-home"
ENV_FILE="$ENV_DIR/env"
TEMPLATE="$REPO/systemd/devmoter-home.service.in"
BANNER="# Managed by DevMoter HOME (scripts/install-systemd-user.sh); put local settings in $ENV_FILE"
SAFE_PATH='^/[A-Za-z0-9_./+-]+$'

# systemd unit values have their own escaping and % specifiers; only plain paths are rendered.
for value in "$REPO" "$ENV_FILE"; do
  if [[ ! "$value" =~ $SAFE_PATH ]]; then
    echo "Path contains characters unsafe for the systemd unit: $value" >&2
    exit 1
  fi
done
if [[ "$CONFIG_HOME" != /* ]] || [ -L "$CONFIG_HOME" ] || [ -L "$CONFIG_HOME/systemd" ] || [ -L "$UNIT_DIR" ] || [ -L "$UNIT_FILE" ]; then
  echo "Refusing a relative or symlinked systemd configuration path." >&2
  exit 1
fi

PORT="${DEVMOTER_HOME_PORT:-8788}"
if ! [[ "$PORT" =~ ^[1-9][0-9]{0,4}$ ]] || [ "$PORT" -gt 65535 ]; then
  echo "DEVMOTER_HOME_PORT=$PORT is not a valid TCP port." >&2
  exit 1
fi

NODE="${DEVMOTER_HOME_NODE:-$(command -v node || true)}"
if [ -z "$NODE" ]; then
  echo "node was not found on PATH; install Node.js 22.18+ or set DEVMOTER_HOME_NODE=/absolute/path/to/node." >&2
  exit 1
fi
# Use the real binary, not a version-manager shim or per-shell path (fnm), so it still runs after logout.
NODE="$("$NODE" -p process.execPath 2>/dev/null || true)"
if [[ ! "$NODE" =~ $SAFE_PATH ]] || [ ! -x "$NODE" ]; then
  echo "node path is not an executable plain path: $NODE" >&2
  exit 1
fi
if ! "$NODE" -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=18)?0:1)'; then
  echo "DevMoter HOME needs Node.js 22.18 or later ($NODE is $("$NODE" --version))." >&2
  exit 1
fi

rendered="$BANNER"$'\n'"$(sed -e "s#@WORKDIR@#$REPO#g" -e "s#@PORT@#$PORT#g" -e "s#@NODE@#$NODE#g" -e "s#@ENVFILE@#$ENV_FILE#g" "$TEMPLATE")"
if [ "$MODE" = "print" ]; then
  printf '%s\n' "$rendered"
  exit 0
fi

state="missing"
if [ -e "$UNIT_FILE" ]; then
  if [ ! -f "$UNIT_FILE" ] || [ ! -O "$UNIT_FILE" ]; then
    echo "$UNIT_FILE is not a regular file owned by you; leaving it unchanged." >&2
    exit 1
  fi
  if [ "$(head -n 1 "$UNIT_FILE")" != "$BANNER" ]; then
    state="custom"
  elif [ "$(cat "$UNIT_FILE")" = "$rendered" ]; then
    state="installed"
  else
    state="outdated"
  fi
fi

if [ "$MODE" = "check" ]; then
  echo "devmoter-home.service: $state"
  if [ "$state" = "installed" ]; then exit 0; fi
  exit 1
fi

if [ "$state" = "custom" ]; then
  echo "$UNIT_FILE was not written by DevMoter HOME (custom changes); leaving it unchanged." >&2
  echo "To let DevMoter HOME manage it: mv \"$UNIT_FILE\" \"$UNIT_FILE.bak\" and run devmoter again." >&2
  exit 1
fi

if [ ! -e "$ENV_FILE" ]; then
  mkdir -p "$ENV_DIR"
  chmod 700 "$ENV_DIR"
  # Tailscale Serve forwards the tailnet name as the Host header; HOME refuses unknown names.
  ts_name=""
  if command -v tailscale >/dev/null 2>&1; then
    ts_name="$(tailscale status --json 2>/dev/null | "$NODE" -e '
      let s = ""; process.stdin.on("data", (c) => (s += c)).on("end", () => {
        try { process.stdout.write(String(JSON.parse(s).Self?.DNSName ?? "").replace(/\.$/, "")); } catch {}
      });' || true)"
    [[ "$ts_name" =~ ^[A-Za-z0-9.-]+$ ]] || ts_name=""
  fi
  (
    umask 077
    {
      echo "# DevMoter HOME settings (KEY=value per line). Run devmoter after editing."
      echo "# DEVMOTER_HOME_PORT=$PORT"
      echo "# DEVMOTER_HOME_FAST_URL=http://127.0.0.1:8787"
      echo "# DEVMOTER_HOME_SECURITY_URL=http://127.0.0.1:8795"
      echo "# DEVMOTER_HOME_AUTH=required"
      echo "# Tailscale Serve: allowing this name lets every device on the tailnet reach HOME;"
      echo "# turn on DEVMOTER_HOME_AUTH=required first (needs the Security Agent sign-in)."
      echo "# DEVMOTER_HOME_ALLOWED_HOSTS=${ts_name:-your-pc.your-tailnet.ts.net}"
    } > "$ENV_FILE"
  )
  echo "created: $ENV_FILE${ts_name:+ (Tailscale: $ts_name)}"
fi

if [ "$state" = "installed" ]; then
  echo "devmoter-home.service: unchanged ($UNIT_FILE)"
  exit 0
fi
command -v systemctl >/dev/null 2>&1 || { echo "systemctl is unavailable; no service changes made." >&2; exit 1; }
mkdir -p "$UNIT_DIR"
staged="$(mktemp "$UNIT_DIR/.devmoter-home.XXXXXX")"
trap 'rm -f "$staged"' EXIT
printf '%s\n' "$rendered" > "$staged"
chmod 644 "$staged"
mv -f "$staged" "$UNIT_FILE"
systemctl --user daemon-reload
if [ "$state" = "missing" ]; then
  echo "devmoter-home.service: installed ($UNIT_FILE)"
else
  echo "devmoter-home.service: updated ($UNIT_FILE)"
fi
