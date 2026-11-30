#!/usr/bin/env bash
# `devmoter` for DevMoter HOME. With no arguments: save uncommitted work to a
# backup branch, move to the latest main, reinstall dependencies when the
# lockfile changed, rebuild when the UI sources changed, build the Security
# Agent when its sources changed, and (re)start the devmoter-security.service
# (127.0.0.1:8795) and devmoter-home.service (127.0.0.1:8788) user units. It replaces the
# old devmoter-fast.service on the same port. Everything runs inside main() so
# bash has read the whole script before git replaces this file on disk.
set -Eeuo pipefail

UNIT="devmoter-home.service"
SECURITY_UNIT="devmoter-security.service"
SECURITY_BIN_DIR="${DEVMOTER_SECURITY_BIN_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/devmoter-home/bin}"
OLD_UNIT="devmoter-fast.service"
MODULE_UNITS=(devmoter-home-fast.service devmoter-home-base.service devmoter-home-agent.service devmoter-home-hermes.service)
ENV_FILE="${XDG_CONFIG_HOME:-$HOME/.config}/devmoter-home/env"

say() { printf '\n== %s\n' "$*"; }
fail() { printf '\n失敗: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'USAGE'
Usage: devmoter [status|logs|stop|security ...|recovery ...|--help]
  devmoter          未コミットの変更を退避ブランチに保存し、最新の main に移動して再ビルドし、DevMoter HOME・Security Agent・FAST・BASE・Agent を再起動します。
  devmoter status   サービスの状態
  devmoter logs [home|security|fast|base|agent]   ログを表示し続けます (Ctrl+C で終了)
  devmoter stop     DevMoter HOME と Security Agent を停止します (次に devmoter を実行するまで)
  devmoter security ...   Security Agent のコマンド (例: devmoter security identity init --user NAME)
  devmoter recovery ...   独立復旧 CLI (例: devmoter recovery guide)
USAGE
}

is_home_checkout() {
  [ -e "$1/.git" ] && [ -f "$1/package.json" ] && [ -f "$1/apps/home/server/main.ts" ] &&
    grep -q '"name": "devmoter-home-workspace"' "$1/package.json"
}

find_repo() {
  local candidate
  for candidate in "${DEVMOTER_REPO:-}" "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." 2>/dev/null && pwd -P)" \
                   "$(git rev-parse --show-toplevel 2>/dev/null || true)"; do
    if [ -n "$candidate" ] && is_home_checkout "$candidate"; then
      (cd "$candidate" && pwd -P)
      return 0
    fi
  done
  return 1
}

backup_commit() {
  local ident=()
  git config user.email >/dev/null 2>&1 || ident+=(-c user.email=devmoter@localhost)
  git config user.name >/dev/null 2>&1 || ident+=(-c user.name=DevMoter)
  git "${ident[@]}" commit --quiet --no-verify --no-gpg-sign -m "$1"
}

# A setting from the env file wins over the unit's Environment= (systemd applies EnvironmentFile= last).
setting() {
  local value=""
  if [ -f "$ENV_FILE" ]; then
    value="$(sed -n "s/^[[:space:]]*$1=//p" "$ENV_FILE" | tail -n 1 | tr -d "\"' ")"
  fi
  if [ -z "$value" ]; then
    value="$(systemctl --user show -p Environment --value "$UNIT" 2>/dev/null | tr ' ' '\n' | sed -n "s/^$1=//p" | tail -n 1)"
  fi
  printf '%s' "${value:-$2}"
}

# Port the old FAST unit listens on: POCKET_PORT from its Environment= or EnvironmentFile=, else 8787.
fast_port() {
  local value file
  value="$(systemctl --user show -p Environment --value "$OLD_UNIT" 2>/dev/null | tr ' ' '\n' | sed -n 's/^POCKET_PORT=//p' | tail -n 1)"
  while IFS= read -r file; do
    file="${file%% (*}"
    if [ -f "$file" ] && grep -q '^[[:space:]]*POCKET_PORT=' "$file"; then
      value="$(sed -n 's/^[[:space:]]*POCKET_PORT=//p' "$file" | tail -n 1 | tr -d "\"' ")"
    fi
  done < <(systemctl --user show -p EnvironmentFiles --value "$OLD_UNIT" 2>/dev/null | tr ' ' '\n' | grep '^/' || true)
  printf '%s' "${value:-8787}"
}

# Whether FAST is (or, when stopped, would be) listening on port $1. A running FAST is judged by
# who actually holds the port, so config edits that FAST has not picked up yet do not matter.
fast_uses_port() {
  local pid pids
  if ! systemctl --user is-active --quiet "$OLD_UNIT" 2>/dev/null; then
    [ "$(fast_port)" = "$1" ]
    return
  fi
  if ! command -v ss >/dev/null 2>&1; then
    [ "$(fast_port)" = "$1" ]
    return
  fi
  pids="$(ss -Hltnp "sport = :$1" 2>/dev/null | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u)"
  for pid in $pids; do
    if grep -q "/$OLD_UNIT\(/\|\$\)" "/proc/$pid/cgroup" 2>/dev/null; then return 0; fi
  done
  return 1
}

build_fingerprint() {
  {
    local item
    for item in apps/home/src apps/home/public apps/home/index.html apps/home/recovery.html apps/home/vite.config.ts \
                apps/home/package.json packages package.json package-lock.json tsconfig.json; do
      if [ -d "$item" ]; then
        find "$item" -type f -not -path '*/node_modules/*' -not -path '*/test/*' -print0
      elif [ -f "$item" ]; then
        printf '%s\0' "$item"
      fi
    done
  } | LC_ALL=C sort -z | xargs -0 -r sha256sum | sha256sum | cut -d ' ' -f 1
}

security_bin() {
  [ -x "$SECURITY_BIN_DIR/$1" ] || fail "$SECURITY_BIN_DIR/$1 がありません。先に devmoter を実行して Security Agent をビルドしてください。"
  printf '%s' "$SECURITY_BIN_DIR/$1"
}

# The agent's own settings (DEVMOTER_SECURITY_DIR, DEVMOTER_PASSKEY_*) come from the env file, as in the unit.
run_security() {
  local bin="$1"
  shift
  if [ -f "$ENV_FILE" ]; then
    set -a
    # shellcheck disable=SC1090
    . "$ENV_FILE"
    set +a
  fi
  exec "$bin" "$@"
}

security_enabled() {
  [ "$(setting DEVMOTER_SECURITY_AGENT on)" != "off" ]
}

main() {
  case "${1:-}" in
    "") ;;
    -h|--help) usage; return 0 ;;
    status) exec systemctl --user status "$SECURITY_UNIT" "$UNIT" "${MODULE_UNITS[@]}" --no-pager -l ;;
    logs)
      case "${2:-}" in
        "") exec journalctl --user -u "$SECURITY_UNIT" -u "$UNIT" -u 'devmoter-home-*' -n 100 -f ;;
        home) exec journalctl --user -u "$UNIT" -n 100 -f ;;
        security) exec journalctl --user -u "$SECURITY_UNIT" -n 100 -f ;;
        agent) exec journalctl --user -u devmoter-home-agent.service -u devmoter-home-hermes.service -n 100 -f ;;
        fast|base) exec journalctl --user -u "devmoter-home-$2.service" -n 100 -f ;;
        *) usage >&2; return 2 ;;
      esac ;;
    stop)
      systemctl --user stop "${MODULE_UNITS[@]}" "$UNIT" "$SECURITY_UNIT"
      echo "DevMoter HOME・Security Agent・モジュールを停止しました。devmoter で再起動できます。"
      return 0 ;;
    security) shift; run_security "$(security_bin devmoter-security)" "$@" ;;
    recovery) shift; run_security "$(security_bin devmoter-recovery)" "$@" ;;
    *) usage >&2; return 2 ;;
  esac
  if [ "$#" -gt 1 ]; then usage >&2; return 2; fi

  local repo remote="${DEVMOTER_UP_REMOTE:-origin}" branch="${DEVMOTER_UP_BRANCH:-main}"
  local stamp previous backup=""
  repo="$(find_repo)" || fail "DevMoter HOME のフォルダが見つかりません。Devmoter-HOME の中で実行してください。"
  cd "$repo"
  echo "DevMoter HOME: $repo"
  command -v node >/dev/null 2>&1 || fail "node が見つかりません。Node.js 22.18 以降をインストールしてください。"
  command -v systemctl >/dev/null 2>&1 || fail "systemctl がありません。手動で起動してください: npm run build && DEVMOTER_HOME_PORT=8788 npm start"

  exec 9>"$(git rev-parse --git-dir)/devmoter-up.lock"
  if command -v flock >/dev/null 2>&1 && ! flock -n 9; then
    fail "別の devmoter がまだ動いています。終わってからもう一度実行してください。"
  fi

  stamp="$(date +%Y%m%d-%H%M%S)"
  previous="$(git rev-parse HEAD)"
  trap 'printf "\n途中で止まりました。元の状態はコミット %s%s に残っています。\n" "${previous:0:12}" "${backup:+ (退避ブランチ $backup)}" >&2' ERR

  git fetch --quiet --prune "$remote" "$branch"
  local target
  target="$(git rev-parse "refs/remotes/$remote/$branch")"
  # Ignored local files at paths the target tracks would be overwritten by the switch; keep them in the
  # backup. --directory keeps big ignored trees (node_modules) as one entry, so this stays fast.
  local clobbered=() path tracked
  while IFS= read -r -d '' path; do
    path="${path%/}"
    while IFS= read -r -d '' tracked; do
      if [ -L "$path" ] || [ ! -d "$path" ]; then
        clobbered+=("$path")
        break
      elif [ -e "$tracked" ] || [ -L "$tracked" ]; then
        clobbered+=("$tracked")
      fi
    done < <(GIT_LITERAL_PATHSPECS=1 git ls-tree -r -z --name-only "$target" -- "$path")
  done < <(git ls-files -z --others --ignored --exclude-standard --directory)

  say "1/9 未コミットの変更を退避"
  if [ -n "$(git status --porcelain)" ] || [ "${#clobbered[@]}" -gt 0 ]; then
    backup="devmoter-backup/$stamp"
    git switch --quiet -c "$backup"
    # Staged content first: a later `git add -A` would replace it with the working-tree version.
    if ! git diff --cached --quiet; then backup_commit "DevMoter: ステージ済みの変更を退避 ($stamp)"; fi
    git add -A
    if [ "${#clobbered[@]}" -gt 0 ]; then git add -f -- "${clobbered[@]}"; fi
    if ! git diff --cached --quiet; then backup_commit "DevMoter: 未コミットの変更を退避 ($stamp)"; fi
    echo "退避しました: ブランチ $backup"
  elif ! git symbolic-ref --quiet HEAD >/dev/null; then
    backup="devmoter-backup/$stamp"
    git branch "$backup" HEAD
    echo "ブランチのないコミットを退避しました: $backup"
  else
    echo "未コミットの変更はありません"
  fi

  say "2/9 最新の $branch に移動"
  if git show-ref --verify --quiet "refs/heads/$branch" &&
     ! git merge-base --is-ancestor "refs/heads/$branch" "$target"; then
    git branch "devmoter-backup/$stamp-$branch" "refs/heads/$branch"
    echo "手元の $branch だけにあるコミットを退避しました: devmoter-backup/$stamp-$branch"
  fi
  git switch --quiet -C "$branch" "$target"
  git branch --quiet --set-upstream-to="$remote/$branch" "$branch"
  echo "$branch: $(git log -1 --format='%h %s')"

  say "3/9 依存パッケージ"
  local lock_hash lock_stamp="node_modules/.devmoter-lock-sha256"
  lock_hash="$(sha256sum package-lock.json | cut -d ' ' -f 1)"
  if [ -d node_modules ] && [ -f "$lock_stamp" ] && [ "$(cat "$lock_stamp")" = "$lock_hash" ]; then
    echo "変更なし"
  else
    npm ci
    printf '%s\n' "$lock_hash" > "$lock_stamp"
  fi

  say "4/9 ビルド"
  local fingerprint build_stamp="apps/home/dist/.devmoter-source-fingerprint"
  fingerprint="$(build_fingerprint)"
  if [ -f apps/home/dist/index.html ] && [ -f "$build_stamp" ] && [ "$(cat "$build_stamp")" = "$fingerprint" ]; then
    echo "変更なし"
  else
    npm run build
    [ -f apps/home/dist/index.html ] || fail "ビルドは終わりましたが apps/home/dist/index.html がありません。"
    printf '%s\n' "$fingerprint" > "$build_stamp"
  fi

  local auth hosts
  auth="$(setting DEVMOTER_HOME_AUTH off)"
  hosts="$(setting DEVMOTER_HOME_ALLOWED_HOSTS "")"
  if [ -n "$hosts" ] && [ "$auth" != "required" ]; then
    fail "DEVMOTER_HOME_ALLOWED_HOSTS ($hosts) を使うには DEVMOTER_HOME_AUTH=required も必要です ($ENV_FILE)。サインインなしで tailnet に HOME を開くことはしません。"
  fi

  say "5/9 Security Agent"
  local security=1
  if ! security_enabled; then
    security=0
    [ "$auth" != "required" ] || fail "DEVMOTER_HOME_AUTH=required には Security Agent が必要です (DEVMOTER_SECURITY_AGENT=off を外してください)。"
    echo "DEVMOTER_SECURITY_AGENT=off のためビルドも起動もしません"
    if systemctl --user is-enabled --quiet "$SECURITY_UNIT" 2>/dev/null; then systemctl --user disable --now --quiet "$SECURITY_UNIT"; fi
  elif ! bash scripts/build-security-agent.sh; then
    if [ -x "$SECURITY_BIN_DIR/devmoter-security" ] && [ "$auth" != "required" ]; then
      echo "Security Agent をビルドできませんでした。前回ビルドしたものを使います。" >&2
    elif [ "$auth" = "required" ]; then
      fail "Security Agent をビルドできませんでした。DEVMOTER_HOME_AUTH=required ではサインインに必要です。"
    else
      security=0
      echo "Security Agent をビルドできませんでした。HOME だけ起動します (セキュリティ状態は「不明」になります)。" >&2
    fi
  fi

  say "6/9 モジュール (FAST・BASE・Agent)"
  local wanted ready="" module_units=() m
  wanted="$(setting DEVMOTER_HOME_MODULES "fast base agent")"
  if [ "$wanted" = "none" ]; then wanted=""; fi
  if [ -n "$wanted" ]; then
    ready="$(bash scripts/setup-modules.sh ${wanted//,/ } | tr '\n' ' ')"
  fi
  echo "起動するモジュール: ${ready:-なし}"
  for m in fast base agent; do
    local units=("devmoter-home-$m.service")
    if [ "$m" = agent ]; then units=(devmoter-home-hermes.service devmoter-home-agent.service); fi
    if [[ " $ready " == *" $m "* ]]; then
      module_units+=("${units[@]}")
    else
      for u in "${units[@]}"; do
        if systemctl --user is-enabled --quiet "$u" 2>/dev/null; then systemctl --user disable --now --quiet "$u"; fi
      done
    fi
  done

  say "7/9 サービスとコマンドを更新"
  DEVMOTER_HOME_MODULES="$ready" bash scripts/install-systemd-user.sh
  bash scripts/install-command.sh || echo "devmoter コマンドは更新できませんでした (このまま続けます)。" >&2

  if [ "$security" = 1 ]; then
    say "8/9 Security Agent を再起動"
    local security_url
    security_url="$(setting DEVMOTER_HOME_SECURITY_URL "http://127.0.0.1:${DEVMOTER_SECURITY_PORT:-8795}")"
    systemctl --user enable --quiet "$SECURITY_UNIT"
    systemctl --user restart "$SECURITY_UNIT"
    local security_ready=0
    for _ in $(seq 1 "${DEVMOTER_UP_WAIT_SECONDS:-60}"); do
      sleep 1
      if systemctl --user is-failed --quiet "$SECURITY_UNIT"; then break; fi
      if [ "$(curl -s -o /dev/null --max-time 2 -w '%{http_code}' "${security_url%/}/v1/health" 2>/dev/null || true)" = "200" ]; then
        security_ready=1; break
      fi
    done
    if [ "$security_ready" -ne 1 ]; then
      fail "Security Agent の起動を確認できませんでした。ログ: journalctl --user -u $SECURITY_UNIT -n 100 --no-pager"
    fi
    echo "Security Agent: $security_url"
  else
    say "8/9 Security Agent (起動しません)"
  fi

  say "9/9 DevMoter HOME とモジュールを再起動"
  local host port url
  host="$(setting DEVMOTER_HOME_HOST 127.0.0.1)"
  port="$(setting DEVMOTER_HOME_PORT 8788)"
  if [ "$host" = "::1" ]; then host="[::1]"; fi
  url="http://$host:$port/"
  local stop_fast=0
  if fast_uses_port "$port"; then
    if systemctl --user is-enabled --quiet "$OLD_UNIT" 2>/dev/null; then
      systemctl --user disable --quiet "$OLD_UNIT"
      echo "旧 DevMoter FAST ($port 番を使用) の自動起動を止めました。戻すには: systemctl --user disable --now $UNIT && systemctl --user enable --now $OLD_UNIT"
    fi
    if systemctl --user is-active --quiet "$OLD_UNIT" 2>/dev/null; then
      stop_fast=1
      echo "DevMoter FAST のターミナルから実行した場合、ここで接続が切れます。少し待ってから $url を開き直してください。"
    fi
  fi
  systemctl --user enable --quiet "$UNIT"
  # HOME's start is queued before FAST is stopped: stopping FAST may kill this script when it runs
  # in a FAST terminal. Until FAST lets go of the port, HOME retries (Restart=on-failure).
  systemctl --user restart --no-block "$UNIT"
  if [ "$stop_fast" = 1 ]; then systemctl --user stop --no-block "$OLD_UNIT"; fi
  if [[ " $ready " == *" fast "* ]] && systemctl --user is-enabled --quiet "$OLD_UNIT" 2>/dev/null; then
    # modules/fast takes over 8787 (its unit Conflicts= with the old one).
    systemctl --user disable --quiet "$OLD_UNIT"
    echo "旧 DevMoter FAST ($OLD_UNIT) の自動起動を止め、modules/fast に切り替えます。"
  fi
  if [ "${#module_units[@]}" -gt 0 ]; then
    systemctl --user enable --quiet "${module_units[@]}"
    systemctl --user restart --no-block "${module_units[@]}"
  fi

  local ready=0 code
  for _ in $(seq 1 "${DEVMOTER_UP_WAIT_SECONDS:-60}"); do
    sleep 1
    if systemctl --user is-failed --quiet "$UNIT"; then break; fi
    code="$(curl -s -o /dev/null --max-time 2 -w '%{http_code}' "${url}api/home/v1/health" 2>/dev/null || true)"
    if [ "$code" = "200" ]; then ready=1; break; fi
  done
  if [ "$ready" -ne 1 ]; then
    if command -v ss >/dev/null 2>&1; then
      echo "ポート $port を使っているプロセス:" >&2
      ss -ltnpH "sport = :$port" >&2 || true
    fi
    fail "起動を確認できませんでした。ログ: journalctl --user -u $UNIT -n 100 --no-pager"
  fi

  trap - ERR
  local probe
  for m in $ready; do
    case "$m" in
      fast) probe="http://127.0.0.1:${DEVMOTER_FAST_PORT:-8787}/api/health" ;;
      base) probe="http://127.0.0.1:${DEVMOTER_BASE_PORT:-8796}/v1/health" ;;
      agent) probe="http://127.0.0.1:${DEVMOTER_AGENT_PORT:-8650}/healthz" ;;
    esac
    code=""
    for _ in $(seq 1 "${DEVMOTER_UP_WAIT_SECONDS:-60}"); do
      code="$(curl -s -o /dev/null --max-time 2 -w '%{http_code}' "$probe" 2>/dev/null || true)"
      # FAST answers 401 until you sign in to it; any non-5xx answer means it is up.
      if [[ "$code" =~ ^[234] ]]; then break; fi
      sleep 1
    done
    if [[ "$code" =~ ^[234] ]]; then
      echo "$m: ${probe%/*}/ で起動しました"
    else
      echo "$m: 起動を確認できませんでした (HOME は動いています)。ログ: devmoter logs $m" >&2
    fi
  done
  printf '\n完了: %s で開けます\n' "$url"
  if [ -n "$hosts" ]; then echo "Tailscale: https://${hosts%%,*}/ (tailscale serve で 127.0.0.1:$port に転送している場合)"; fi
  if [ "$auth" = "required" ] && [ -z "$("$SECURITY_BIN_DIR/devmoter-security" identity users 2>/dev/null || true)" ]; then
    echo "サインイン用のアカウントがまだありません。作成: devmoter security identity init --user NAME"
  fi
  if [ -n "$backup" ]; then echo "退避した変更: git switch $backup で戻せます"; fi
}

main "$@"
exit $?
