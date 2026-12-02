#!/usr/bin/env bash
# Install and build the DevMoter modules `devmoter` runs next to HOME, each only
# when its lockfile or sources changed:
#   fast   modules/fast   (npm ci + build, which also builds the Office engines)
#   base   modules/base   (npm ci + SQLite engine; config in ~/.config/devmoter-home/base.config.json)
#   agent  apps/agent     (npm ci + build) and its Hermes engine in modules/devagent
#          (setup-hermes.sh --runtime-only, about 2.3 GB; needs 3 GB free)
#   wrapper modules/wrapper service and apps/wrapper UI (npm ci + build)
# Usage: bash scripts/setup-modules.sh MODULE...   Prints the modules that are ready
# on stdout (one per line); progress and failures go to stderr. Exits 0 even when a
# module fails, so HOME still starts without it.
set -Euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/devmoter-home"
DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/devmoter-home"
setting() {
  local key="$1" fallback="$2" value=""
  if [ -f "$CONFIG_DIR/env" ]; then
    value="$(sed -n "s/^[[:space:]]*$key[[:space:]]*=[[:space:]]*//p" "$CONFIG_DIR/env" | tail -n 1)"
  fi
  if [ -z "$value" ] && [ -n "${!key+x}" ]; then value="${!key}"; fi
  printf '%s' "${value:-$fallback}"
}
BASE_PORT="$(setting DEVMOTER_BASE_PORT 8796)"
if ! [[ "$BASE_PORT" =~ ^[1-9][0-9]{0,4}$ ]] || [ "$BASE_PORT" -gt 65535 ]; then
  echo "DEVMOTER_BASE_PORT is not a valid TCP port." >&2
  exit 1
fi

log() { printf '%s\n' "$*" >&2; }

private_dir() {
  [ ! -L "$1" ] && { [ ! -e "$1" ] || [ -d "$1" ]; } || return 1
  mkdir -p "$1" && chmod 700 "$1"
}

private_file() {
  [ ! -L "$1" ] && { [ ! -e "$1" ] || [ -f "$1" ]; } || return 1
  [ ! -e "$1" ] || chmod 600 "$1"
}

write_private() {
  local target="$1" content="$2" tmp rc
  tmp="$(mktemp "$CONFIG_DIR/.devmoter-private.XXXXXX")" || return 1
  printf '%s' "$content" > "$tmp" && chmod 600 "$tmp" && mv -f "$tmp" "$target"
  rc=$?
  if [ "$rc" -ne 0 ]; then rm -f "$tmp"; fi
  return "$rc"
}

write_private_pair() {
  local target1="$1" content1="$2" target2="$3" content2="$4" tmp1 tmp2 rc
  tmp1="$(mktemp "$CONFIG_DIR/.devmoter-private.XXXXXX")" || return 1
  tmp2="$(mktemp "$CONFIG_DIR/.devmoter-private.XXXXXX")" || { rm -f "$tmp1"; return 1; }
  printf '%s' "$content1" > "$tmp1" && printf '%s' "$content2" > "$tmp2" &&
    chmod 600 "$tmp1" "$tmp2" && mv -f "$tmp1" "$target1" && mv -f "$tmp2" "$target2"
  rc=$?
  if [ "$rc" -ne 0 ]; then rm -f "$tmp1" "$tmp2"; fi
  return "$rc"
}

free_mb() {
  df -Pm "$1" | awk 'NR == 2 { print $4 }'
}

# Git's tree id of a directory plus a hash of its uncommitted changes.
fingerprint() {
  local tree dirty
  tree="$(git -C "$REPO" rev-parse "HEAD:$1" 2>/dev/null || echo untracked)"
  dirty="$(git -C "$REPO" status --porcelain -- "$1" 2>/dev/null || true)"
  if [ -n "$dirty" ]; then tree="$tree+$(git -C "$REPO" diff HEAD -- "$1" | sha256sum | cut -d ' ' -f 1)"; fi
  printf '%s %s %s\n' "$tree" "$(uname -m)" "$(node --version 2>/dev/null)"
}

npm_ci() {
  local dir="$REPO/$1" hash stamp="$REPO/$1/node_modules/.devmoter-lock-sha256"
  hash="$(sha256sum "$dir/package-lock.json" | cut -d ' ' -f 1)"
  if [ -d "$dir/node_modules" ] && [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$hash" ]; then return 0; fi
  (cd "$dir" && npm ci --no-audit --no-fund >&2) || return 1
  printf '%s\n' "$hash" > "$stamp"
}

# build DIR STAMP_FILE COMMAND...: runs COMMAND in DIR unless DIR's fingerprint matches STAMP_FILE.
build() {
  local dir="$1" stamp="$REPO/$2" print
  shift 2
  print="$(fingerprint "$dir")"
  if [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$print" ]; then return 0; fi
  (cd "$REPO/$dir" && "$@" >&2) || return 1
  mkdir -p "$(dirname "$stamp")"
  printf '%s\n' "$print" > "$stamp"
}

build_ui() {
  local dir="$1" output="$2" stamp="$1/$2/.devmoter-source-fingerprint"
  shift 2
  if [ ! -s "$REPO/$dir/$output/index.html" ] || { [ "$output" = dist-home ] && [ ! -s "$REPO/$dir/$output/build.json" ]; }; then
    rm -f -- "$REPO/$stamp" || return 1
  fi
  build "$dir" "$stamp" "$@" || return 1
  [ -s "$REPO/$dir/$output/index.html" ] || return 1
  if [ "$output" = dist-home ]; then
    [ -s "$REPO/$dir/$output/build.json" ] || return 1
  fi
  return 0
}

secret() {
  node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))'
}

setup_fast() {
  local tool dir found
  for tool in opencode codex; do
    found=""
    local var="${tool^^}_BIN"
    for dir in ${!var:+"${!var%/*}"} ${PATH//:/ } "$HOME/.local/bin" "$HOME/.opencode/bin" "$HOME/.bun/bin" "$HOME/.npm-global/bin" "$HOME/bin"; do
      if [ -x "$dir/$tool" ]; then found=1; break; fi
    done
    if [ -z "$found" ]; then
      log "FAST には $tool が必要です (npm i -g --prefix ~/.npm-global opencode-ai @openai/codex、または $var=/path/to/$tool)。"
      return 1
    fi
  done
  npm_ci modules/fast || return 1
  build_ui modules/fast dist npm run build || return 1
  if [ "$(setting DEVMOTER_HOME_FAST_UI_EXPERIMENTAL 0)" = 1 ]; then
    if ! build_ui modules/fast dist-home npm run build:home; then
      log "FAST HOME UI のビルドに失敗しました。通常の FAST は利用可能です。"
    fi
  fi
  return 0
}

setup_base() {
  npm_ci modules/base || return 1
  build modules/base/engines/sqlite "modules/base/build/$(uname -m)/.devmoter-sqlite-fingerprint" \
    npm run build:engines -- sqlite || return 1
  local config="$CONFIG_DIR/base.config.json" data="$DATA_DIR/base"
  private_dir "$CONFIG_DIR" && private_dir "$data" || return 1
  if ! private_file "$config"; then
    log "BASE の設定ファイルが symlink または通常ファイルではありません: $config"
    return 1
  fi
  if [ ! -e "$config" ]; then
    write_private "$config" "{
  \"server\": { \"host\": \"127.0.0.1\", \"port\": $BASE_PORT },
  \"databases\": [
    { \"name\": \"app\", \"engine\": \"sqlite\", \"file\": \"$data/app.sqlite\" }
  ],
  \"auth\": { \"keysFile\": \"$data/api-keys.json\" },
  \"audit\": { \"file\": \"$data/audit.log\" }
}
" || return 1
    log "created: $config"
  fi
  node "$REPO/runtime/src/base-setup.ts" check-endpoint "$config" "$BASE_PORT" >&2 || return 1
  node "$REPO/runtime/src/base-setup.ts" ensure-config "$config" "$data" "$BASE_PORT" >&2 || return 1
}

setup_wrapper() {
  npm_ci modules/wrapper || return 1
  npm_ci apps/wrapper || return 1
  build_ui apps/wrapper dist npm run build
}

setup_agent() {
  npm_ci apps/agent && build apps/agent apps/agent/web/dist/.devmoter-source-fingerprint npm run build || return 1
  local hermes="$REPO/modules/devagent/.hermes/bin/hermes"
  local lock_stamp="$REPO/modules/devagent/.hermes/.devmoter-lock-sha256" lock_hash
  lock_hash="$(cat "$REPO/modules/devagent/pm/lock.json" "$REPO/modules/devagent/uv.lock" | sha256sum | cut -d ' ' -f 1)"
  if ! [ -x "$hermes" ] || ! [ -f "$lock_stamp" ] || [ "$(cat "$lock_stamp")" != "$lock_hash" ]; then
    if ! [ -x "$hermes" ] && [ "$(free_mb "$REPO")" -lt "${DEVMOTER_HERMES_MIN_FREE_MB:-3000}" ]; then
      log "Hermes の導入には約 3 GB の空きが必要です (いま $(free_mb "$REPO") MB)。Agent は起動しません。"
      return 1
    fi
    (cd "$REPO/modules/devagent" && bash setup-hermes.sh --runtime-only </dev/null >&2) || return 1
    printf '%s\n' "$lock_hash" > "$lock_stamp"
  fi
  # One random key shared by the Hermes API server and the Agent control plane.
  private_dir "$CONFIG_DIR" || return 1
  if ! private_file "$CONFIG_DIR/hermes.env" || ! private_file "$CONFIG_DIR/agent.env"; then
    log "Hermes/Agent の env ファイルが symlink または通常ファイルではありません。Agent は起動しません。"
    return 1
  fi
  if [ ! -e "$CONFIG_DIR/hermes.env" ] || [ ! -e "$CONFIG_DIR/agent.env" ]; then
    local key
    key="$(secret)"
    write_private_pair "$CONFIG_DIR/hermes.env" "API_SERVER_KEY=$key
" "$CONFIG_DIR/agent.env" "HERMES_API_KEY=$key
" || return 1
    log "created: $CONFIG_DIR/hermes.env, $CONFIG_DIR/agent.env"
  fi
}

fast_requested=0
base_ready=0
for module in "$@"; do
  case "$module" in
    fast) fast_requested=1 ;;
    base|agent|wrapper) ;;
    *) log "unknown module: $module (fast, base, agent, wrapper)"; continue ;;
  esac
  log "-- $module"
  if "setup_$module"; then
    echo "$module"
    if [ "$module" = base ]; then base_ready=1; fi
  else
    log "$module の準備に失敗しました。HOME はこのモジュールなしで起動します。"
  fi
done

# FAST's history credential is deliberately not in the shared non-secret env file.
# Create it whenever both modules were requested, even if FAST cannot build yet,
# so installing its missing CLI dependencies later does not require a second key.
if [ "$fast_requested" = 1 ] && [ "$base_ready" = 1 ]; then
  if ! node "$REPO/runtime/src/base-setup.ts" provision-fast-history "$REPO" "$CONFIG_DIR/base.config.json" "$CONFIG_DIR/fast-base.env" "$BASE_PORT" >&2; then
    log "FAST 用の BASE 履歴資格情報を準備できませんでした。BASE は起動できますが、履歴連携は未設定のままです。"
  fi
fi
