#!/usr/bin/env bash
# Install or update the devmoter-home.service user unit (HOME on 127.0.0.1:8788)
# and, once scripts/build-security-agent.sh has installed devmoter-security,
# devmoter-security.service (Security Agent on 127.0.0.1:8795, which HOME's
# DEVMOTER_HOME_SECURITY_URL points to).
#   (no args)  write the units when they changed and run daemon-reload
#   --check    report installed / missing / outdated / custom, change nothing
#   --print    print the rendered units, change nothing
# DEVMOTER_HOME_MODULES (space/comma list of fast, base, agent; default none) adds
# devmoter-home-fast.service (8787), devmoter-home-base.service (8796),
# devmoter-home-hermes.service (8642) + devmoter-home-agent.service (8650) and points
# HOME's DEVMOTER_HOME_*_URL at them.
# DEVMOTER_HOME_PORT (default 8788), DEVMOTER_SECURITY_PORT (default 8795),
# DEVMOTER_SECURITY_BIN_DIR and DEVMOTER_HOME_NODE (default: node on PATH) are
# read at install time. Per-machine settings go in the env file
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
ENV_DIR="$CONFIG_HOME/devmoter-home"
ENV_FILE="$ENV_DIR/env"
BANNER="# Managed by DevMoter HOME (scripts/install-systemd-user.sh); put local settings in $ENV_FILE"
SECURITY_BIN="${DEVMOTER_SECURITY_BIN_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/devmoter-home/bin}/devmoter-security"
SAFE_PATH='^/[A-Za-z0-9_./+-]+$'

# systemd unit values have their own escaping and % specifiers; only plain paths are rendered.
for value in "$REPO" "$ENV_FILE" "$SECURITY_BIN" "${DEVMOTER_SECURITY_DIR:-$HOME/.devmoter/security}"; do
  if [[ ! "$value" =~ $SAFE_PATH ]]; then
    echo "Path contains characters unsafe for the systemd unit: $value" >&2
    exit 1
  fi
done
if [[ "$CONFIG_HOME" != /* ]] || [ -L "$CONFIG_HOME" ] || [ -L "$CONFIG_HOME/systemd" ] || [ -L "$UNIT_DIR" ] ||
   [ -n "$(find "$UNIT_DIR" -maxdepth 1 -name 'devmoter-*.service' -type l 2>/dev/null)" ]; then
  echo "Refusing a relative or symlinked systemd configuration path." >&2
  exit 1
fi

PORT="${DEVMOTER_HOME_PORT:-8788}"
SECURITY_PORT="${DEVMOTER_SECURITY_PORT:-8795}"
FAST_PORT="${DEVMOTER_FAST_PORT:-8787}"
BASE_PORT="${DEVMOTER_BASE_PORT:-8796}"
AGENT_PORT="${DEVMOTER_AGENT_PORT:-8650}"
HERMES_PORT="${DEVMOTER_HERMES_PORT:-8642}"
for pair in "DEVMOTER_HOME_PORT=$PORT" "DEVMOTER_SECURITY_PORT=$SECURITY_PORT" "DEVMOTER_FAST_PORT=$FAST_PORT" \
            "DEVMOTER_BASE_PORT=$BASE_PORT" "DEVMOTER_AGENT_PORT=$AGENT_PORT" "DEVMOTER_HERMES_PORT=$HERMES_PORT"; do
  value="${pair#*=}"
  if ! [[ "$value" =~ ^[1-9][0-9]{0,4}$ ]] || [ "$value" -gt 65535 ]; then
    echo "$pair is not a valid TCP port." >&2
    exit 1
  fi
done
if [ "$(printf '%s\n' "$PORT" "$SECURITY_PORT" "$FAST_PORT" "$BASE_PORT" "$AGENT_PORT" "$HERMES_PORT" | sort -u | wc -l)" -ne 6 ]; then
  echo "DEVMOTER_HOME_PORT and DEVMOTER_SECURITY_PORT must differ from each other and from the module ports ($PORT, $SECURITY_PORT, $FAST_PORT, $BASE_PORT, $AGENT_PORT, $HERMES_PORT)." >&2
  exit 1
fi
MODULES=()
DEVMOTER_HOME_MODULES="${DEVMOTER_HOME_MODULES:-}"
DEVMOTER_HOME_MODULES="${DEVMOTER_HOME_MODULES//,/ }"
for module in ${DEVMOTER_HOME_MODULES:-}; do
  case "$module" in
    fast|base|agent) MODULES+=("$module") ;;
    *) echo "DEVMOTER_HOME_MODULES: unknown module $module (fast, base, agent)." >&2; exit 1 ;;
  esac
done
has_module() { local m; for m in "${MODULES[@]}"; do [ "$m" = "$1" ] && return 0; done; return 1; }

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

SECURITY_TOKEN="${DEVMOTER_SECURITY_DIR:-$HOME/.devmoter/security}/api-token"
render() {
  local urls=""
  if [ "$1" = devmoter-home.service ]; then
    if has_module fast; then urls+="Environment=DEVMOTER_HOME_FAST_URL=http://127.0.0.1:$FAST_PORT\n"; fi
    if has_module base; then urls+="Environment=DEVMOTER_HOME_BASE_URL=http://127.0.0.1:$BASE_PORT\n"; fi
    if has_module agent; then urls+="Environment=DEVMOTER_HOME_AGENT_URL=http://127.0.0.1:$AGENT_PORT\n"; fi
  fi
  printf '%s\n' "$BANNER"
  sed -e "s#@WORKDIR@#$REPO#g" -e "s#@PORT@#$PORT#g" -e "s#@NODE@#$NODE#g" -e "s#@ENVFILE@#$ENV_FILE#g" \
      -e "s#@NODEDIR@#${NODE%/*}#g" -e "s#@CONFIGDIR@#$ENV_DIR#g" -e "s#@BASE_CONFIG@#$ENV_DIR/base.config.json#g" \
      -e "s#@SECURITY_TOKEN@#$SECURITY_TOKEN#g" -e "s#@FAST_PORT@#$FAST_PORT#g" -e "s#@AGENT_PORT@#$AGENT_PORT#g" \
      -e "s#@HERMES_PORT@#$HERMES_PORT#g" \
      -e "s#@SECURITY_PORT@#$SECURITY_PORT#g" -e "s#@SECURITY_BIN@#$SECURITY_BIN#g" "$REPO/systemd/$1.in" |
    awk -v urls="$urls" '{ print } /^Environment=DEVMOTER_HOME_SECURITY_URL=/ && urls != "" { printf "%s", urls }'
}

# The Security Agent unit is managed once its binary is installed (scripts/build-security-agent.sh).
UNITS=(devmoter-home.service)
if [ -x "$SECURITY_BIN" ]; then UNITS=(devmoter-security.service devmoter-home.service); fi
if has_module fast; then UNITS+=(devmoter-home-fast.service); fi
if has_module base; then UNITS+=(devmoter-home-base.service); fi
if has_module agent; then UNITS+=(devmoter-home-hermes.service devmoter-home-agent.service); fi

if [ "$MODE" = "print" ]; then
  for unit in "${UNITS[@]}"; do
    if [ "${#UNITS[@]}" -gt 1 ]; then echo "### $unit"; fi
    render "$unit"
  done
  exit 0
fi

state_of() {
  local file="$UNIT_DIR/$1"
  if [ ! -e "$file" ]; then echo missing; return; fi
  if [ ! -f "$file" ] || [ ! -O "$file" ]; then echo foreign; return; fi
  if [ "$(head -n 1 "$file")" != "$BANNER" ]; then echo custom
  elif [ "$(cat "$file")" = "$(render "$1")" ]; then echo installed
  else echo outdated; fi
}

if [ "$MODE" = "check" ]; then
  status=0
  for unit in "${UNITS[@]}"; do
    state="$(state_of "$unit")"
    echo "$unit: $state"
    if [ "$state" != "installed" ]; then status=1; fi
  done
  exit "$status"
fi

for unit in "${UNITS[@]}"; do
  case "$(state_of "$unit")" in
    foreign)
      echo "$UNIT_DIR/$unit is not a regular file owned by you; leaving it unchanged." >&2
      exit 1 ;;
    custom)
      echo "$UNIT_DIR/$unit was not written by DevMoter HOME (custom changes); leaving it unchanged." >&2
      echo "To let DevMoter HOME manage it: mv \"$UNIT_DIR/$unit\" \"$UNIT_DIR/$unit.bak\" and run devmoter again." >&2
      exit 1 ;;
  esac
done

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
      echo "# DEVMOTER_HOME_SECURITY_URL=http://127.0.0.1:$SECURITY_PORT"
      echo "# DEVMOTER_SECURITY_AGENT=off   (do not build or start the Security Agent)"
      echo "# Modules devmoter also starts (default: fast,base,agent; none: DEVMOTER_HOME_MODULES=none):"
      echo "# DEVMOTER_HOME_MODULES=fast,base,agent"
      echo "# Sign-in with a Security Agent account (devmoter security identity init --user NAME):"
      echo "# DEVMOTER_HOME_AUTH=required"
      echo "# Tailscale Serve: allowing this name lets every device on the tailnet reach HOME;"
      echo "# devmoter refuses it unless DEVMOTER_HOME_AUTH=required is set too."
      echo "# DEVMOTER_HOME_ALLOWED_HOSTS=${ts_name:-your-pc.your-tailnet.ts.net}"
      echo "# Passkeys through Tailscale Serve (https):"
      echo "# DEVMOTER_PASSKEY_RP_ID=${ts_name:-your-pc.your-tailnet.ts.net}"
      echo "# DEVMOTER_PASSKEY_ORIGINS=https://${ts_name:-your-pc.your-tailnet.ts.net}"
    } > "$ENV_FILE"
  )
  echo "created: $ENV_FILE${ts_name:+ (Tailscale: $ts_name)}"
fi

changed=()
for unit in "${UNITS[@]}"; do
  state="$(state_of "$unit")"
  if [ "$state" = "installed" ]; then
    echo "$unit: unchanged ($UNIT_DIR/$unit)"
  else
    changed+=("$unit:$state")
  fi
done
if [ "${#changed[@]}" -eq 0 ]; then exit 0; fi
command -v systemctl >/dev/null 2>&1 || { echo "systemctl is unavailable; no service changes made." >&2; exit 1; }
mkdir -p "$UNIT_DIR"
staged=""
trap 'rm -f "$staged"' EXIT
for entry in "${changed[@]}"; do
  unit="${entry%%:*}"
  staged="$(mktemp "$UNIT_DIR/.devmoter-unit.XXXXXX")"
  render "$unit" > "$staged"
  chmod 644 "$staged"
  mv -f "$staged" "$UNIT_DIR/$unit"
  staged=""
  if [ "${entry#*:}" = "missing" ]; then
    echo "$unit: installed ($UNIT_DIR/$unit)"
  else
    echo "$unit: updated ($UNIT_DIR/$unit)"
  fi
done
systemctl --user daemon-reload
