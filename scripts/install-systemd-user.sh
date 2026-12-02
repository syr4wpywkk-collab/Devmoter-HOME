#!/usr/bin/env bash
# Install or update the devmoter-home.service user unit (HOME on 127.0.0.1:8788)
# and, once scripts/build-security-agent.sh has installed devmoter-security,
# devmoter-security.service (Security Agent on 127.0.0.1:8795, which HOME's
# DEVMOTER_HOME_SECURITY_URL points to).
#   (no args)  write the units when they changed and run daemon-reload
#   --check    report installed / missing / outdated / custom, change nothing
#   --print    print the rendered units, change nothing
# DEVMOTER_HOME_MODULES (space/comma list of fast, base, agent, wrapper; default none when this
# installer is run directly, while devmoter passes its documented default) adds
# devmoter-home-fast.service (8787), devmoter-home-base.service (8796),
# devmoter-home-hermes.service (8642) + devmoter-home-agent.service (8650),
# devmoter-home-wrapper.service (8791) and points HOME's DEVMOTER_HOME_*_URL at them.
# DEVMOTER_HOME_PORT (default 8788), DEVMOTER_SECURITY_PORT (default 8795),
# DEVMOTER_SECURITY_BIN_DIR and DEVMOTER_HOME_NODE (default: node on PATH) are
# read at install time. DEVMOTER_BOOT_AUTOSTART=off skips the loginctl linger
# mutation, at the cost of no pre-login boot startup. Per-machine settings go in the env file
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
FAST_BASE_ENV="$ENV_DIR/fast-base.env"
BANNER="# Managed by DevMoter HOME (scripts/install-systemd-user.sh); put local settings in $ENV_FILE"
SECURITY_BIN="${DEVMOTER_SECURITY_BIN_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/devmoter-home/bin}/devmoter-security"
SERVICE_TOKEN_DIR="$ENV_DIR/service-tokens"
HOME_SERVICE_TOKEN_FILE="$SERVICE_TOKEN_DIR/home.token"
FAST_SERVICE_TOKEN_FILE="$SERVICE_TOKEN_DIR/fast.token"
BASE_SERVICE_TOKEN_FILE="$SERVICE_TOKEN_DIR/base.token"
DEVAGENT_SERVICE_TOKEN_FILE="$SERVICE_TOKEN_DIR/devagent.token"
HOME_AGENT_GATEWAY_TOKEN_FILE="$SERVICE_TOKEN_DIR/home-agent-gateway.token"
SAFE_PATH='^/[A-Za-z0-9_./+-]+$'

# systemd unit values have their own escaping and % specifiers; only plain paths are rendered.
for value in "$REPO" "$ENV_FILE" "$SECURITY_BIN" "${DEVMOTER_SECURITY_DIR:-$HOME/.devmoter/security}" \
  "$SERVICE_TOKEN_DIR" "$HOME_SERVICE_TOKEN_FILE" "$FAST_SERVICE_TOKEN_FILE" "$BASE_SERVICE_TOKEN_FILE" "$DEVAGENT_SERVICE_TOKEN_FILE" "$HOME_AGENT_GATEWAY_TOKEN_FILE"; do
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

if [ -L "$ENV_DIR" ] || [ -L "$ENV_FILE" ] || { [ -e "$ENV_FILE" ] && [ ! -f "$ENV_FILE" ]; }; then
  echo "Refusing a symlinked or non-regular DevMoter HOME env configuration path." >&2
  exit 1
fi
if [ "$MODE" = install ]; then
  if [ -d "$ENV_DIR" ]; then chmod 700 "$ENV_DIR"; fi
  if [ -f "$ENV_FILE" ]; then chmod 600 "$ENV_FILE"; fi
fi

# The operator-edited env file is the shared non-secret runtime configuration.
# It is parsed as data (never sourced) and wins over process environment so the
# rendered units and HOME's later EnvironmentFile= read the same values.
setting() {
  local key="$1" fallback="$2" value=""
  if [ -f "$ENV_FILE" ]; then
    value="$(sed -n "s/^[[:space:]]*$key[[:space:]]*=[[:space:]]*//p" "$ENV_FILE" | tail -n 1 | sed 's/[[:space:]]*$//')"
    case "$value" in
      \"*\") value="${value#\"}"; value="${value%\"}" ;;
      \'*\') value="${value#\'}"; value="${value%\'}" ;;
    esac
  fi
  if [ -z "$value" ] && [ -n "${!key+x}" ]; then value="${!key}"; fi
  value="$(printf '%s' "$value" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
  printf '%s' "${value:-$fallback}"
}

ensure_boot_persistence() {
  if [ "$(setting DEVMOTER_BOOT_AUTOSTART on)" = "off" ]; then
    echo "DEVMOTER_BOOT_AUTOSTART=off: user lingering was not changed."
    return 0
  fi
  if ! command -v loginctl >/dev/null 2>&1; then
    echo "warning: loginctl is unavailable; user services cannot be started before login without lingering." >&2
    return 0
  fi
  local user linger
  user="${USER:-$(id -un 2>/dev/null || true)}"
  if [ -z "$user" ]; then
    echo "warning: could not determine the user; run loginctl enable-linger <user> for boot startup." >&2
    return 0
  fi
  linger="$(loginctl show-user "$user" -p Linger --value 2>/dev/null || true)"
  if [ "$linger" = "yes" ]; then
    echo "boot autostart: user lingering is enabled"
    return 0
  fi
  if loginctl enable-linger "$user" 2>/dev/null; then
    linger="$(loginctl show-user "$user" -p Linger --value 2>/dev/null || true)"
    if [ "$linger" = "yes" ]; then
      echo "boot autostart: user lingering enabled"
    else
      echo "warning: loginctl accepted the request but lingering could not be confirmed; run devmoter doctor after login." >&2
    fi
  else
    echo "warning: could not enable user lingering; run: sudo loginctl enable-linger $user" >&2
  fi
}

PORT="$(setting DEVMOTER_HOME_PORT 8788)"
SECURITY_PORT="$(setting DEVMOTER_SECURITY_PORT 8795)"
FAST_PORT="$(setting DEVMOTER_FAST_PORT 8787)"
BASE_PORT="$(setting DEVMOTER_BASE_PORT 8796)"
AGENT_PORT="$(setting DEVMOTER_AGENT_PORT 8650)"
HERMES_PORT="$(setting DEVMOTER_HERMES_PORT 8642)"
WRAPPER_PORT="$(setting DEVMOTER_WRAPPER_PORT 8791)"
OPENCODE_PORT="$(setting OPENCODE_PORT 49374)"
for pair in "DEVMOTER_HOME_PORT=$PORT" "DEVMOTER_SECURITY_PORT=$SECURITY_PORT" "DEVMOTER_FAST_PORT=$FAST_PORT" \
            "DEVMOTER_BASE_PORT=$BASE_PORT" "DEVMOTER_AGENT_PORT=$AGENT_PORT" "DEVMOTER_HERMES_PORT=$HERMES_PORT" \
            "DEVMOTER_WRAPPER_PORT=$WRAPPER_PORT" "OPENCODE_PORT=$OPENCODE_PORT"; do
  value="${pair#*=}"
  if ! [[ "$value" =~ ^[1-9][0-9]{0,4}$ ]] || [ "$value" -gt 65535 ]; then
    echo "$pair is not a valid TCP port." >&2
    exit 1
  fi
done
if [ "$(printf '%s\n' "$PORT" "$SECURITY_PORT" "$FAST_PORT" "$BASE_PORT" "$AGENT_PORT" "$HERMES_PORT" "$WRAPPER_PORT" "$OPENCODE_PORT" | sort -u | wc -l)" -ne 8 ]; then
  echo "DEVMOTER_HOME_PORT and DEVMOTER_SECURITY_PORT must differ from each other and from the module ports ($PORT, $SECURITY_PORT, $FAST_PORT, $BASE_PORT, $AGENT_PORT, $HERMES_PORT, $WRAPPER_PORT, $OPENCODE_PORT)." >&2
  exit 1
fi
MODULES=()
DEVMOTER_HOME_MODULES="$(setting DEVMOTER_HOME_MODULES "")"
if [ "$DEVMOTER_HOME_MODULES" = "none" ]; then DEVMOTER_HOME_MODULES=""; fi
DEVMOTER_HOME_MODULES="${DEVMOTER_HOME_MODULES//,/ }"
for module in ${DEVMOTER_HOME_MODULES:-}; do
  case "$module" in
    fast|base|agent|wrapper) MODULES+=("$module") ;;
    *) echo "DEVMOTER_HOME_MODULES: unknown module $module (fast, base, agent, wrapper)." >&2; exit 1 ;;
  esac
done
has_module() { local m; for m in "${MODULES[@]}"; do [ "$m" = "$1" ] && return 0; done; return 1; }

SECURITY_AGENT_SETTING="$(setting DEVMOTER_SECURITY_AGENT on)"
case "$SECURITY_AGENT_SETTING" in
  on) SECURITY_AGENT_ENABLED=1 ;;
  off) SECURITY_AGENT_ENABLED=0 ;;
  *) echo "DEVMOTER_SECURITY_AGENT must be on or off." >&2; exit 1 ;;
esac
HOME_AUTH="$(setting DEVMOTER_HOME_AUTH off)"
HOME_ALLOWED_HOSTS="$(setting DEVMOTER_HOME_ALLOWED_HOSTS "")"
case "$HOME_AUTH" in off|required) ;; *) echo "DEVMOTER_HOME_AUTH must be off or required." >&2; exit 1 ;; esac
if [ -n "$HOME_ALLOWED_HOSTS" ] && [ "$HOME_AUTH" != required ]; then
  echo "DEVMOTER_HOME_ALLOWED_HOSTS requires DEVMOTER_HOME_AUTH=required." >&2; exit 1
fi
if [ "$HOME_AUTH" = required ] && [ "$SECURITY_AGENT_ENABLED" = 0 ]; then
  echo "DEVMOTER_HOME_AUTH=required requires the Security Agent." >&2; exit 1
fi
FAST_SIGN_IN_USER="$(setting DEVMOTER_SECURITY_AGENT_SIGN_IN_USER "")"
if [ -n "$FAST_SIGN_IN_USER" ] && [[ ! "$FAST_SIGN_IN_USER" =~ ^[A-Za-z0-9._-]{1,64}$ ]]; then
  echo "DEVMOTER_SECURITY_AGENT_SIGN_IN_USER must be a Security Agent account name (1-64 letters, digits, dot, underscore or hyphen)." >&2
  exit 1
fi

BASE_STRICT_READS="$(setting DEVMOTER_BASE_REQUIRE_SECURITY_READS 0)"
case "$BASE_STRICT_READS" in 0|1) ;; *) echo "DEVMOTER_BASE_REQUIRE_SECURITY_READS must be 0 or 1." >&2; exit 1 ;; esac
if [ "$BASE_STRICT_READS" = 1 ] && { [ "$SECURITY_AGENT_ENABLED" != 1 ] || ! has_module base; }; then
  echo "Strict BASE reads require BASE and Security Agent." >&2; exit 1
fi
AGENT_SSO="$(setting DEVMOTER_HOME_AGENT_SSO 0)"
case "$AGENT_SSO" in 0|1) ;; *) echo "DEVMOTER_HOME_AGENT_SSO must be 0 or 1." >&2; exit 1 ;; esac
if [ "$AGENT_SSO" = 1 ] && { [ "$HOME_AUTH" != required ] || [ "$SECURITY_AGENT_ENABLED" != 1 ] || ! has_module agent || [ -z "$FAST_SIGN_IN_USER" ]; }; then
  echo "Agent SSO requires Agent, Security Agent, HOME auth=required and an explicit owner." >&2; exit 1
fi

# Explicitly propagate the same opt-in configuration to all three services.
CHAT_OWNER="$(setting DEVMOTER_SECURITY_CHAT_OWNER "")"
CHAT_ENV=""
CHAT_ENABLED="$(setting DEVMOTER_HOME_FAST_CHAT 0)"
for key in DEVMOTER_HOME_FAST_CHAT DEVMOTER_HOME_FAST_SEND DEVMOTER_HOME_FAST_INTERRUPT DEVMOTER_HOME_FAST_DECLINE DEVMOTER_HOME_FAST_ACCEPT; do
  value="$(setting "$key" 0)"
  case "$value" in 0|1) ;; *) echo "$key must be 0 or 1." >&2; exit 1 ;; esac
  if [ "$key" != DEVMOTER_HOME_FAST_CHAT ] && [ "$value" = 1 ] && [ "$CHAT_ENABLED" != 1 ]; then
    echo "$key requires DEVMOTER_HOME_FAST_CHAT=1." >&2; exit 1
  fi
  CHAT_ENV+="Environment=$key=$value\n"
done
if [ "$(setting DEVMOTER_HOME_FAST_ACCEPT 0)" = 1 ] && [ "$(setting DEVMOTER_HOME_FAST_DECLINE 0)" != 1 ]; then
  echo "FAST approval acceptance requires DEVMOTER_HOME_FAST_DECLINE=1." >&2; exit 1
fi
if [ "$CHAT_ENABLED" = 1 ]; then
  if [ "$SECURITY_AGENT_ENABLED" != 1 ] || [ "$(setting DEVMOTER_HOME_AUTH off)" != required ] ||
     ! has_module fast || [[ ! "$CHAT_OWNER" =~ ^[A-Za-z0-9._-]{1,64}$ ]] || [ "$CHAT_OWNER" != "$FAST_SIGN_IN_USER" ]; then
    echo "FAST chat requires FAST, Security Agent, HOME authentication and identical explicit owner settings." >&2; exit 1
  fi
fi
SECURITY_CHAT_ENV=""
if [ "$CHAT_ENABLED" = 1 ]; then SECURITY_CHAT_ENV="Environment=DEVMOTER_SECURITY_CHAT_OWNER=$CHAT_OWNER\n"; fi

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

# Existing BASE listener configuration must agree with generated client URLs.
# First installation can still generate a config later; never rewrite it here.
if has_module base && { [ -e "$ENV_DIR/base.config.json" ] || [ -L "$ENV_DIR/base.config.json" ]; }; then
  "$NODE" "$REPO/runtime/src/base-setup.ts" check-endpoint "$ENV_DIR/base.config.json" "$BASE_PORT" || exit 1
fi

# One explicit workspace origin is passed to FAST's existing origin checks.
# Do not create a proxy, trust forwarded headers, or change listener addresses.
FAST_FULL_URL="$(setting DEVMOTER_HOME_FAST_FULL_URL "")"
FAST_BASIC_ENABLED="$(setting DEVMOTER_HOME_FAST_UI_EXPERIMENTAL 0)"
FAST_BASIC_ORIGIN="$(setting DEVMOTER_HOME_FAST_UI_ORIGIN "")"
FAST_WORKSPACE_ORIGIN="$("$NODE" --input-type=module -e '
  import { pathToFileURL } from "node:url";
  const [file, fullUrl, basicEnabled, basicOrigin, homeHosts, homeAuth, security, owner] = process.argv.slice(1);
  try {
    const { selectFastWorkspaceOrigin } = await import(pathToFileURL(file).href);
    process.stdout.write(selectFastWorkspaceOrigin({ fullUrl, basicEnabled, basicOrigin, homeHosts, homeAuth, securityEnabled: security === "1", owner }));
  } catch (error) {
    console.error("FAST workspace configuration: " + (error instanceof Error ? error.message : "invalid setting"));
    process.exitCode = 1;
  }
' "$REPO/runtime/src/fast-workspace-origin.ts" "$FAST_FULL_URL" "$FAST_BASIC_ENABLED" "$FAST_BASIC_ORIGIN" "$HOME_ALLOWED_HOSTS" "$HOME_AUTH" "$SECURITY_AGENT_ENABLED" "$FAST_SIGN_IN_USER")" || exit 1

FAST_SSO_ORIGIN="$(setting DEVMOTER_HOME_FAST_SSO_ORIGIN "")"
if [ -n "$FAST_SSO_ORIGIN" ]; then
  if [ -z "$FAST_FULL_URL" ] || ! has_module fast; then echo "FAST SSO requires native FAST." >&2; exit 1; fi
  FAST_SSO_ORIGIN="$("$NODE" --input-type=module -e '
    import { pathToFileURL } from "node:url";
    const [file, raw, hosts, fast] = process.argv.slice(1);
    try {
      const { httpsWorkspaceOrigin } = await import(pathToFileURL(file).href);
      const u = httpsWorkspaceOrigin(raw);
      if (!hosts.split(",").map(s => s.trim().toLowerCase().replace(/\\.$/, "")).includes(u.hostname) || u.hostname === new URL(fast).hostname) throw Error("HOME origin not allowed");
      process.stdout.write(u.origin);
    } catch { process.exitCode = 1; }
  ' "$REPO/runtime/src/fast-workspace-origin.ts" "$FAST_SSO_ORIGIN" "$HOME_ALLOWED_HOSTS" "$FAST_WORKSPACE_ORIGIN")" || { echo "Invalid FAST SSO HOME origin." >&2; exit 1; }
fi
HOME_SECURITY_ENV="" FAST_SECURITY_ENV="" BASE_SECURITY_ENV="" AGENT_SECURITY_ENV=""
if [ "$SECURITY_AGENT_ENABLED" -eq 1 ]; then
  SECURITY_URL="http://127.0.0.1:$SECURITY_PORT"
  HOME_SECURITY_ENV="Environment=DEVMOTER_HOME_SERVICE_TOKEN_FILE=$HOME_SERVICE_TOKEN_FILE\n"
  FAST_SECURITY_ENV="Environment=DEVMOTER_SECURITY_AGENT_URL=$SECURITY_URL\nEnvironment=DEVMOTER_SECURITY_AGENT_TOKEN_FILE=$FAST_SERVICE_TOKEN_FILE\n"
  if [ -n "$FAST_SIGN_IN_USER" ]; then FAST_SECURITY_ENV+="Environment=DEVMOTER_SECURITY_AGENT_SIGN_IN_USER=$FAST_SIGN_IN_USER\n"; fi
  BASE_SECURITY_ENV="Environment=DEVMOTER_SECURITY_AGENT_URL=$SECURITY_URL\nEnvironment=DEVMOTER_SECURITY_AGENT_TOKEN_FILE=$BASE_SERVICE_TOKEN_FILE\n"
  AGENT_SECURITY_ENV="Environment=DEVMOTER_SECURITY_AGENT_URL=$SECURITY_URL\nEnvironment=DEVMOTER_SECURITY_AGENT_TOKEN_FILE=$DEVAGENT_SERVICE_TOKEN_FILE\n"
fi
if [ "$BASE_STRICT_READS" = 1 ]; then BASE_SECURITY_ENV+="Environment=DEVMOTER_BASE_REQUIRE_SECURITY_READS=1\n"; fi
if [ "$AGENT_SSO" = 1 ]; then
  HOME_SECURITY_ENV+="Environment=DEVMOTER_HOME_AGENT_SSO=1\nEnvironment=DEVMOTER_HOME_AGENT_SSO_TOKEN_FILE=$HOME_AGENT_GATEWAY_TOKEN_FILE\nEnvironment=DEVMOTER_SECURITY_AGENT_SIGN_IN_USER=$FAST_SIGN_IN_USER\n"
  AGENT_SECURITY_ENV+="Environment=DEVMOTER_AGENT_HOME_SSO=1\nEnvironment=DEVMOTER_SECURITY_AGENT_SIGN_IN_USER=$FAST_SIGN_IN_USER\n"
fi
if [ -n "$FAST_SSO_ORIGIN" ]; then
  HOME_SECURITY_ENV+="Environment=DEVMOTER_HOME_FAST_SSO_ORIGIN=$FAST_SSO_ORIGIN\nEnvironment=DEVMOTER_SECURITY_AGENT_SIGN_IN_USER=$FAST_SIGN_IN_USER\n"
  FAST_SECURITY_ENV+="Environment=DEVMOTER_FAST_HOME_SSO_ORIGIN=$FAST_SSO_ORIGIN\nEnvironment=DEVMOTER_FAST_HOME_SSO_API=http://127.0.0.1:$PORT\n"
fi
if [ -n "$FAST_WORKSPACE_ORIGIN" ]; then
  FAST_SECURITY_ENV+="Environment=DEVMOTER_PUBLIC_ORIGIN=$FAST_WORKSPACE_ORIGIN\n"
fi

render() {
  local urls=""
  if [ "$1" = devmoter-home.service ]; then
    if has_module fast; then urls+="Environment=DEVMOTER_HOME_FAST_URL=http://127.0.0.1:$FAST_PORT\n"; fi
    if has_module fast && [ -n "$FAST_FULL_URL" ]; then urls+="Environment=DEVMOTER_HOME_FAST_FULL_URL=$FAST_WORKSPACE_ORIGIN\n"; fi
    if has_module base; then urls+="Environment=DEVMOTER_HOME_BASE_URL=http://127.0.0.1:$BASE_PORT\n"; fi
    if has_module agent; then urls+="Environment=DEVMOTER_HOME_AGENT_URL=http://127.0.0.1:$AGENT_PORT\n"; fi
    if has_module wrapper; then urls+="Environment=DEVMOTER_HOME_WRAPPER_URL=http://127.0.0.1:$WRAPPER_PORT\n"; fi
  fi
  printf '%s\n' "$BANNER"
  sed -e "s#@WORKDIR@#$REPO#g" -e "s#@PORT@#$PORT#g" -e "s#@NODE@#$NODE#g" -e "s#@ENVFILE@#$ENV_FILE#g" \
      -e "s#@NODEDIR@#${NODE%/*}#g" -e "s#@CONFIGDIR@#$ENV_DIR#g" -e "s#@BASE_CONFIG@#$ENV_DIR/base.config.json#g" \
      -e "s#@FAST_BASE_ENV@#$FAST_BASE_ENV#g" \
      -e "s#@FAST_PORT@#$FAST_PORT#g" -e "s#@AGENT_PORT@#$AGENT_PORT#g" \
      -e "s#@HERMES_PORT@#$HERMES_PORT#g" -e "s#@WRAPPER_PORT@#$WRAPPER_PORT#g" -e "s#@OPENCODE_PORT@#$OPENCODE_PORT#g" \
      -e "s#@HOME_AFTER@#$HOME_AFTER#g" -e "s#@HOME_WANTS@#$HOME_WANTS#g" \
      -e "s#@FAST_AFTER@#$FAST_AFTER#g" -e "s#@FAST_WANTS@#$FAST_WANTS#g" \
      -e "s#@BASE_AFTER@#$BASE_AFTER#g" -e "s#@BASE_WANTS@#$BASE_WANTS#g" \
      -e "s#@AGENT_AFTER@#$AGENT_AFTER#g" -e "s#@AGENT_WANTS@#$AGENT_WANTS#g" \
      -e "s#@WRAPPER_AFTER@#$WRAPPER_AFTER#g" -e "s#@WRAPPER_WANTS@#$WRAPPER_WANTS#g" \
      -e "s#@SECURITY_PORT@#$SECURITY_PORT#g" -e "s#@SECURITY_BIN@#$SECURITY_BIN#g" "$REPO/systemd/$1.in" |
    awk -v urls="$urls" -v home_security="$HOME_SECURITY_ENV" -v fast_security="$FAST_SECURITY_ENV" \
        -v base_security="$BASE_SECURITY_ENV" -v agent_security="$AGENT_SECURITY_ENV" \
        -v chat_env="$CHAT_ENV" -v security_chat_env="$SECURITY_CHAT_ENV" \
        -v strip_security="$((1 - SECURITY_AGENT_ENABLED))" '
      strip_security { gsub(/ devmoter-security\.service/, "") }
      $0 == "@HOME_SECURITY_ENV@" { printf "%s%s", home_security, chat_env; next }
      $0 == "@FAST_SECURITY_ENV@" { printf "%s%s", fast_security, chat_env; next }
      $0 == "@SECURITY_CHAT_ENV@" { printf "%s", security_chat_env; next }
      $0 == "@BASE_SECURITY_ENV@" { printf "%s", base_security; next }
      $0 == "@AGENT_SECURITY_ENV@" { printf "%s", agent_security; next }
      { print }
      /^Environment=DEVMOTER_HOME_SECURITY_URL=/ && urls != "" { printf "%s", urls }
    ' | sed 's/[[:space:]]*$//'
}

# The Security Agent unit is managed once its binary is installed (scripts/build-security-agent.sh).
UNITS=(devmoter-home.service)
if [ "$SECURITY_AGENT_ENABLED" -eq 1 ] && [ -x "$SECURITY_BIN" ]; then UNITS=(devmoter-security.service devmoter-home.service); fi
if has_module fast; then UNITS+=(devmoter-home-fast.service); fi
if has_module base; then UNITS+=(devmoter-home-base.service); fi
if has_module agent; then UNITS+=(devmoter-home-hermes.service devmoter-home-agent.service); fi
if has_module wrapper; then UNITS+=(devmoter-home-wrapper.service); fi

in_units() { local candidate; for candidate in "${UNITS[@]}"; do [ "$candidate" = "$1" ] && return 0; done; return 1; }

# Ordering follows the shared dependency graph: Security Agent before BASE/FAST/Agent,
# BASE before FAST, Hermes before the Agent control plane, and HOME last. These are
# Wants/After relationships, not Requires: optional module failures must not stop HOME.
HOME_AFTER="" HOME_WANTS="" FAST_AFTER="" FAST_WANTS="" BASE_AFTER="" BASE_WANTS="" AGENT_AFTER="" AGENT_WANTS="" WRAPPER_AFTER="" WRAPPER_WANTS=""
for unit in devmoter-home-base.service devmoter-home-fast.service devmoter-home-hermes.service devmoter-home-agent.service devmoter-home-wrapper.service; do
  if in_units "$unit"; then HOME_AFTER+="$unit "; HOME_WANTS+="$unit "; fi
done
if in_units devmoter-security.service; then
  FAST_AFTER+="devmoter-security.service "; FAST_WANTS+="devmoter-security.service "
  BASE_AFTER+="devmoter-security.service "; BASE_WANTS+="devmoter-security.service "
  AGENT_AFTER+="devmoter-security.service "; AGENT_WANTS+="devmoter-security.service "
  WRAPPER_AFTER+="devmoter-security.service "; WRAPPER_WANTS+="devmoter-security.service "
fi
if in_units devmoter-home-base.service; then
  FAST_AFTER+="devmoter-home-base.service "; FAST_WANTS+="devmoter-home-base.service "
fi
HOME_AFTER="${HOME_AFTER% }" HOME_WANTS="${HOME_WANTS% }"
FAST_AFTER="${FAST_AFTER% }" FAST_WANTS="${FAST_WANTS% }"
BASE_AFTER="${BASE_AFTER% }" BASE_WANTS="${BASE_WANTS% }"
AGENT_AFTER="${AGENT_AFTER% }" AGENT_WANTS="${AGENT_WANTS% }"
WRAPPER_AFTER="${WRAPPER_AFTER% }" WRAPPER_WANTS="${WRAPPER_WANTS% }"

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
  env_tmp="$(mktemp "$ENV_DIR/.env.XXXXXX")"
  trap 'rm -f "$env_tmp"' EXIT
  chmod 600 "$env_tmp"
  {
      echo "# DevMoter HOME runtime settings (KEY=value per line, no shell expansion, no secrets)."
      echo "# Run devmoter after editing. Orchestration ports: DEVMOTER_HOME_PORT,"
      echo "# DEVMOTER_SECURITY_PORT, DEVMOTER_FAST_PORT, DEVMOTER_BASE_PORT,"
      echo "# DEVMOTER_AGENT_PORT, DEVMOTER_HERMES_PORT, DEVMOTER_WRAPPER_PORT, OPENCODE_PORT."
      echo "# DEVMOTER_HOME_PORT=$PORT"
      echo "# DEVMOTER_HOME_FAST_URL=http://127.0.0.1:8787"
      echo "# DEVMOTER_HOME_WRAPPER_URL=http://127.0.0.1:8791"
      echo "# DEVMOTER_HOME_SECURITY_URL=http://127.0.0.1:$SECURITY_PORT"
      echo "# Per-module service credentials are provisioned by this installer; never reuse the owner token."
      echo "#   bash scripts/setup-integration-service-auth.sh   # explicit re-provision using the same canonical paths"
      echo "# Optional separately issued service:wrapper credential (0600):"
      echo "# DEVMOTER_WRAPPER_SECURITY_AGENT_TOKEN_FILE=$ENV_DIR/service-tokens/wrapper.token"
      echo "# DEVMOTER_SECURITY_AGENT=off   (do not build or start the Security Agent)"
      echo "# DEVMOTER_SECURITY_DIR=$HOME/.devmoter/security"
      echo "# DEVMOTER_SECURITY_BIN_DIR=$HOME/.local/share/devmoter-home/bin"
      echo "# Optional FAST owner sign-in account: DEVMOTER_SECURITY_AGENT_SIGN_IN_USER=NAME"
      echo "# FAST native workspace (private HTTPS, separate hostname; disable Basic):"
      echo "# DEVMOTER_HOME_FAST_FULL_URL=https://fast.example.net"
      echo "# DEVMOTER_HOME_FAST_UI_EXPERIMENTAL=0"
      echo "# Experimental unified Codex chat is disabled by default; see docs/home-fast-chat-integration.md."
      echo "# DEVMOTER_BOOT_AUTOSTART=off   (do not manage loginctl user lingering; existing lingering is unchanged)"
      echo "# Modules devmoter also starts (default: fast,base,agent,wrapper; none: DEVMOTER_HOME_MODULES=none):"
      echo "# DEVMOTER_HOME_MODULES=fast,base,agent,wrapper"
      echo "# Sign-in with a Security Agent account (devmoter security identity init --user NAME):"
      echo "# DEVMOTER_HOME_AUTH=required"
      echo "# DEVMOTER_HOME_AGENT_SSO=1 # optional: requires HOME auth and explicit owner"
      echo "# Tailscale Serve: allowing this name lets every device on the tailnet reach HOME;"
      echo "# devmoter refuses it unless DEVMOTER_HOME_AUTH=required is set too."
      echo "# DEVMOTER_HOME_ALLOWED_HOSTS=${ts_name:-your-pc.your-tailnet.ts.net}"
      echo "# Passkeys through Tailscale Serve (https):"
      echo "# DEVMOTER_PASSKEY_RP_ID=${ts_name:-your-pc.your-tailnet.ts.net}"
      echo "# DEVMOTER_PASSKEY_ORIGINS=https://${ts_name:-your-pc.your-tailnet.ts.net},http://localhost:$PORT"
  } > "$env_tmp"
  chmod 600 "$env_tmp"
  mv -f "$env_tmp" "$ENV_FILE"
  trap - EXIT
  echo "created: $ENV_FILE${ts_name:+ (Tailscale: $ts_name)}"
fi

if [ "$MODE" = "install" ] && [ "$SECURITY_AGENT_ENABLED" -eq 1 ] && [ -x "$SECURITY_BIN" ]; then
  token_bindings=(home)
  if has_module fast; then token_bindings+=(fast); fi
  if has_module base; then token_bindings+=(base); fi
  if has_module agent; then token_bindings+=(devagent); fi
  if [ "$AGENT_SSO" = 1 ]; then token_bindings+=(home-agent-gateway); fi
  if ! XDG_CONFIG_HOME="$CONFIG_HOME" DEVMOTER_SECURITY_BIN_DIR="${SECURITY_BIN%/*}" "$NODE" "$REPO/runtime/src/cli.ts" provision-service-tokens "${token_bindings[@]}"; then
    echo "warning: per-service Security Agent tokens could not all be provisioned; protected operations will fail closed until devmoter provisions them." >&2
  fi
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
reload_pending="$UNIT_DIR/.devmoter-reload-pending"
if [ "${#changed[@]}" -eq 0 ]; then
  if [ -e "$reload_pending" ]; then
    command -v systemctl >/dev/null 2>&1 || { echo "systemctl is unavailable; unit reload is still pending." >&2; exit 1; }
    systemctl --user daemon-reload
    rm -f "$reload_pending"
  fi
  ensure_boot_persistence
  exit 0
fi
command -v systemctl >/dev/null 2>&1 || { echo "systemctl is unavailable; no service changes made." >&2; exit 1; }
mkdir -p "$UNIT_DIR"
: > "$reload_pending"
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
rm -f "$reload_pending"
ensure_boot_persistence
