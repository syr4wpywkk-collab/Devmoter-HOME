#!/usr/bin/env bash
# `devmoter` for DevMoter HOME. With no arguments: save uncommitted work to a
# backup branch, move to the latest main, reinstall dependencies when the
# lockfile changed, rebuild when the UI sources changed, and (re)start the
# devmoter-home.service user unit (127.0.0.1:8788 by default). It replaces the
# old devmoter-fast.service on the same port. Everything runs inside main() so
# bash has read the whole script before git replaces this file on disk.
set -Eeuo pipefail

UNIT="devmoter-home.service"
OLD_UNIT="devmoter-fast.service"
ENV_FILE="${XDG_CONFIG_HOME:-$HOME/.config}/devmoter-home/env"

say() { printf '\n== %s\n' "$*"; }
fail() { printf '\n失敗: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'USAGE'
Usage: devmoter [status|logs|stop|--help]
  devmoter          未コミットの変更を退避ブランチに保存し、最新の main に移動して再ビルドし、DevMoter HOME を再起動します。
  devmoter status   サービスの状態
  devmoter logs     ログを表示し続けます (Ctrl+C で終了)
  devmoter stop     DevMoter HOME を停止します (次に devmoter を実行するまで)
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

main() {
  case "${1:-}" in
    "") ;;
    -h|--help) usage; return 0 ;;
    status) exec systemctl --user status "$UNIT" --no-pager -l ;;
    logs) exec journalctl --user -u "$UNIT" -n 100 -f ;;
    stop) systemctl --user stop "$UNIT"; echo "DevMoter HOME を停止しました。devmoter で再起動できます。"; return 0 ;;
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
  # Ignored local files at paths the target tracks would be overwritten by the switch; keep them in the backup.
  # A local file where the target has a directory is overwritten too, so trees are checked as well.
  local clobbered=() path entry
  while IFS= read -r -d '' path; do clobbered+=("$path"); done < <(
    git ls-tree -r -t -z "$target" | while IFS= read -r -d '' entry; do
      path="${entry#*$'\t'}"
      case "$entry" in
        *" tree "*) if [ -L "$path" ] || { [ -e "$path" ] && [ ! -d "$path" ]; }; then printf '%s\0' "$path"; fi ;;
        *) if [ -e "$path" ] || [ -L "$path" ]; then printf '%s\0' "$path"; fi ;;
      esac
    done | git check-ignore -z --stdin || true)

  say "1/6 未コミットの変更を退避"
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

  say "2/6 最新の $branch に移動"
  if git show-ref --verify --quiet "refs/heads/$branch" &&
     ! git merge-base --is-ancestor "refs/heads/$branch" "$target"; then
    git branch "devmoter-backup/$stamp-$branch" "refs/heads/$branch"
    echo "手元の $branch だけにあるコミットを退避しました: devmoter-backup/$stamp-$branch"
  fi
  git switch --quiet -C "$branch" "$target"
  git branch --quiet --set-upstream-to="$remote/$branch" "$branch"
  echo "$branch: $(git log -1 --format='%h %s')"

  say "3/6 依存パッケージ"
  local lock_hash lock_stamp="node_modules/.devmoter-lock-sha256"
  lock_hash="$(sha256sum package-lock.json | cut -d ' ' -f 1)"
  if [ -d node_modules ] && [ -f "$lock_stamp" ] && [ "$(cat "$lock_stamp")" = "$lock_hash" ]; then
    echo "変更なし"
  else
    npm ci
    printf '%s\n' "$lock_hash" > "$lock_stamp"
  fi

  say "4/6 ビルド"
  local fingerprint build_stamp="apps/home/dist/.devmoter-source-fingerprint"
  fingerprint="$(build_fingerprint)"
  if [ -f apps/home/dist/index.html ] && [ -f "$build_stamp" ] && [ "$(cat "$build_stamp")" = "$fingerprint" ]; then
    echo "変更なし"
  else
    npm run build
    [ -f apps/home/dist/index.html ] || fail "ビルドは終わりましたが apps/home/dist/index.html がありません。"
    printf '%s\n' "$fingerprint" > "$build_stamp"
  fi

  say "5/6 サービスとコマンドを更新"
  bash scripts/install-systemd-user.sh
  bash scripts/install-command.sh || echo "devmoter コマンドは更新できませんでした (このまま続けます)。" >&2

  say "6/6 DevMoter HOME を再起動"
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
  printf '\n完了: %s で開けます\n' "$url"
  if [ -n "$backup" ]; then echo "退避した変更: git switch $backup で戻せます"; fi
}

main "$@"
exit $?
