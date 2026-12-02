#!/usr/bin/env bash
# Install the `devmoter` command for DevMoter HOME. It runs scripts/devmoter-up.sh.
# Default: /usr/local/bin when it is writable without sudo, else ~/.local/bin.
# Only --system uses sudo. Replaces a `devmoter` written by HOME or by the old
# DevMoter FAST installer; refuses to replace anything else.
set -Eeuo pipefail

MODE="auto"
case "${1:-}" in
  "") ;;
  --system) MODE="system" ;;
  --user) MODE="user" ;;
  *) echo "Usage: bash scripts/install-command.sh [--system|--user]" >&2; exit 2 ;;
esac

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
if [[ ! "$REPO" =~ ^/[A-Za-z0-9_./+-]+$ ]]; then
  echo "Repository path contains characters unsafe for the command wrapper." >&2
  exit 1
fi
MARKER="# Managed by DevMoter HOME (scripts/install-command.sh)"
FAST_MARKER="# Managed by DevMoter FAST (scripts/install-command.sh)"

staged="$(mktemp)"
trap 'rm -f "$staged"' EXIT
cat > "$staged" <<WRAPPER
#!/usr/bin/env bash
$MARKER
set -euo pipefail
REPO="$REPO"
if [ "\$(id -u)" != "\$(stat -c %u "\$REPO")" ]; then
  echo "devmoter runs only as the owner of \$REPO." >&2
  exit 1
fi
DEVMOTER_REPO="\$REPO" exec bash "\$REPO/scripts/devmoter-up.sh" "\$@"
WRAPPER
chmod 755 "$staged"

check_target() {
  local target="$1"
  if [ -L "$target" ] || { [ -e "$target" ] && ! grep -qxF -e "$MARKER" -e "$FAST_MARKER" "$target"; }; then
    echo "$target already exists and was not installed by DevMoter; leaving it unchanged." >&2
    return 1
  fi
}

install_owned_atomic() {
  local target="$1" tmp rc
  tmp="$(mktemp "${target%/*}/.devmoter-install.XXXXXX")" || return 1
  cp "$staged" "$tmp" && chmod 755 "$tmp" && mv -f "$tmp" "$target"
  rc=$?
  if [ "$rc" -ne 0 ]; then rm -f "$tmp"; fi
  return "$rc"
}

install_root_atomic() {
  local target="$1" tmp rc
  tmp="$(sudo mktemp "${target%/*}/.devmoter-install.XXXXXX")" || return 1
  [[ "$tmp" =~ ^/usr/local/bin/\.devmoter-install\.[A-Za-z0-9]+$ ]] || return 1
  sudo cp "$staged" "$tmp" && sudo chmod 755 "$tmp" && sudo mv -f "$tmp" "$target"
  rc=$?
  if [ "$rc" -ne 0 ]; then sudo rm -f "$tmp" 2>/dev/null || true; fi
  return "$rc"
}

installed=""
install_system() {
  local use_sudo="$1"
  local target="/usr/local/bin/devmoter"
  check_target "$target" || return 1
  installed="$target"
  if cmp -s "$staged" "$target"; then echo "unchanged: $target"; return 0; fi
  if [ -w /usr/local/bin ]; then
    install_owned_atomic "$target"
  elif [ "$use_sudo" = 1 ] && command -v sudo >/dev/null 2>&1; then
    install_root_atomic "$target"
  else
    installed=""
    return 1
  fi
  echo "installed: $target"
}

install_user() {
  local dir="$HOME/.local/bin"
  local target="$dir/devmoter"
  check_target "$target" || return 1
  mkdir -p "$dir"
  if cmp -s "$staged" "$target"; then echo "unchanged: $target"; else
    install_owned_atomic "$target"
    echo "installed: $target"
  fi
  installed="$target"
  # shellcheck disable=SC2088 # literal ~ in the hint
  case ":$PATH:" in
    *":$dir:"*) ;;
    *) echo "~/.local/bin が PATH にありません。新しいターミナルを開くか、~/.profile に export PATH=\"\$HOME/.local/bin:\$PATH\" を追加してください。" ;;
  esac
}

case "$MODE" in
  system) install_system 1 || { echo "Could not write /usr/local/bin/devmoter (try: sudo bash scripts/install-command.sh --system)." >&2; exit 1; } ;;
  user) install_user ;;
  auto) install_system 0 2>/dev/null || install_user ;;
esac

found="$(type -P devmoter || true)"
if [ -n "$found" ] && [ "$found" != "$installed" ] && ! cmp -s "$staged" "$found"; then
  echo "PATH では先に $found が見つかるため、devmoter は HOME を起動しません。" >&2
  echo "上書きするには: sudo bash scripts/install-command.sh --system   (または $found を削除)" >&2
  exit 1
fi
echo "使い方: devmoter   (退避 → 最新 main → 再ビルド → Security Agent と DevMoter HOME を再起動)"
