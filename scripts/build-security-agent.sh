#!/usr/bin/env bash
# Build the Security Agent (modules/security-agent) for this PC and install
# devmoter-security / devmoter-recovery into the DevMoter HOME bin dir
# (${XDG_DATA_HOME:-~/.local/share}/devmoter-home/bin, or DEVMOTER_SECURITY_BIN_DIR).
# Rebuilds only when the agent's sources changed. Uses cargo from DEVMOTER_CARGO,
# PATH or ~/.cargo/bin; without one it installs Rust with rustup (minimal profile,
# ~600 MB) unless DEVMOTER_INSTALL_RUST=0. The build directory (~250 MB) is deleted
# afterwards unless DEVMOTER_SECURITY_KEEP_TARGET=1.
#   --check   exit 0 when the installed binaries match the sources, change nothing
set -Eeuo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
SRC="$REPO/modules/security-agent"
BIN_DIR="${DEVMOTER_SECURITY_BIN_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/devmoter-home/bin}"
TARGET_DIR="${DEVMOTER_SECURITY_TARGET_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/devmoter-home/security-agent-target}"
STAMP="$BIN_DIR/.devmoter-security-source"
BINS=(devmoter-security devmoter-recovery)
MIN_FREE_MB="${DEVMOTER_SECURITY_MIN_FREE_MB:-1500}"

fail() { printf '失敗: %s\n' "$*" >&2; exit 1; }

[ -f "$SRC/Cargo.toml" ] && [ -f "$SRC/Cargo.lock" ] || fail "$SRC に Security Agent のソースがありません。"

# Git's tree id of the agent's sources (plus any uncommitted changes there) and this machine's arch.
fingerprint() {
  local tree dirty
  tree="$(git -C "$REPO" rev-parse "HEAD:modules/security-agent" 2>/dev/null || echo untracked)"
  dirty="$(git -C "$REPO" status --porcelain --untracked-files=all -- modules/security-agent 2>/dev/null || true)"
  if [ -n "$dirty" ]; then
    tree="$tree+$(git -C "$REPO" diff HEAD -- modules/security-agent | sha256sum | cut -d ' ' -f 1)"
  fi
  printf '%s %s\n' "$tree" "$(uname -m)"
}

installed_ok() {
  local b
  for b in "${BINS[@]}"; do [ -x "$BIN_DIR/$b" ] || return 1; done
  [ -f "$STAMP" ] && [ "$(cat "$STAMP")" = "$(fingerprint)" ]
}

if [ "${1:-}" = "--check" ]; then
  if installed_ok; then echo "Security Agent: installed ($BIN_DIR)"; exit 0; fi
  echo "Security Agent: needs build"; exit 1
elif [ "$#" -gt 0 ]; then
  echo "Usage: bash scripts/build-security-agent.sh [--check]" >&2; exit 2
fi

if installed_ok; then
  echo "変更なし ($BIN_DIR)"
  exit 0
fi

free_mb() {
  local dir="$1"
  while [ ! -d "$dir" ]; do dir="$(dirname "$dir")"; done
  df -Pm "$dir" | awk 'NR == 2 { print $4 }'
}

find_cargo() {
  local c
  for c in "${DEVMOTER_CARGO:-}" "$(command -v cargo || true)" "${CARGO_HOME:-$HOME/.cargo}/bin/cargo"; do
    if [ -n "$c" ] && [ -x "$c" ]; then printf '%s' "$c"; return 0; fi
  done
  return 1
}

install_rust() {
  local arch url tmp
  case "$(uname -m)" in
    aarch64|arm64) arch="aarch64-unknown-linux-gnu" ;;
    x86_64|amd64) arch="x86_64-unknown-linux-gnu" ;;
    *) fail "この CPU ($(uname -m)) 向けの Rust を自動で入れられません。https://rustup.rs の手順で入れてから devmoter を再実行してください。" ;;
  esac
  command -v curl >/dev/null 2>&1 || fail "curl がありません: sudo apt-get install -y curl"
  [ "$(free_mb "${RUSTUP_HOME:-$HOME/.rustup}")" -ge $((MIN_FREE_MB + 700)) ] ||
    fail "Rust を入れる空き容量が足りません (必要: 約 $((MIN_FREE_MB + 700)) MB)。"
  echo "Rust (rustup, minimal) を ${RUSTUP_HOME:-$HOME/.rustup} と ${CARGO_HOME:-$HOME/.cargo} に入れます (約 600 MB)。"
  url="https://static.rust-lang.org/rustup/dist/$arch/rustup-init"
  tmp="$(mktemp -d)"
  curl --proto '=https' --tlsv1.2 -fsSL -o "$tmp/rustup-init" "$url"
  curl --proto '=https' --tlsv1.2 -fsSL -o "$tmp/rustup-init.sha256" "$url.sha256"
  [ "$(cut -d ' ' -f 1 "$tmp/rustup-init.sha256")" = "$(sha256sum "$tmp/rustup-init" | cut -d ' ' -f 1)" ] ||
    fail "rustup-init のチェックサムが一致しません。"
  chmod 700 "$tmp/rustup-init"
  "$tmp/rustup-init" -y --no-modify-path --profile minimal --default-toolchain stable
  rm -rf "$tmp"
}

cargo="$(find_cargo || true)"
if [ -z "$cargo" ]; then
  if [ "${DEVMOTER_INSTALL_RUST:-1}" = "0" ]; then
    fail "cargo が見つかりません (DEVMOTER_INSTALL_RUST=0)。Rust を入れるか DEVMOTER_CARGO=/path/to/cargo を設定してください。"
  fi
  install_rust
  cargo="$(find_cargo)" || fail "Rust を入れましたが cargo が見つかりません。"
fi
export PATH="$(dirname "$cargo"):$PATH"
command -v cc >/dev/null 2>&1 || command -v gcc >/dev/null 2>&1 ||
  fail "C コンパイラがありません (暗号ライブラリ ring に必要): sudo apt-get install -y build-essential"
[ "$(free_mb "$TARGET_DIR")" -ge "$MIN_FREE_MB" ] ||
  fail "ビルドの空き容量が足りません (必要: 約 $MIN_FREE_MB MB, $TARGET_DIR)。"

echo "cargo: $cargo ($("$cargo" --version 2>/dev/null || echo '?'))"
[ ! -L "$TARGET_DIR" ] || fail "ビルドディレクトリが symlink です: $TARGET_DIR"
managed_target=0
if [ ! -e "$TARGET_DIR" ] || { [ -d "$TARGET_DIR" ] && [ -z "$(find "$TARGET_DIR" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null)" ]; }; then
  managed_target=1
fi
mkdir -p "$TARGET_DIR" "$BIN_DIR"
if [ "$managed_target" = 1 ]; then : > "$TARGET_DIR/.devmoter-managed"; fi
chmod 700 "$BIN_DIR"
jobs=()
if [ -n "${DEVMOTER_CARGO_JOBS:-}" ]; then jobs=(-j "$DEVMOTER_CARGO_JOBS"); fi
(cd "$SRC" && CARGO_TARGET_DIR="$TARGET_DIR" "$cargo" build --release --locked "${jobs[@]}" -p devmoter-security -p devmoter-recovery)

for b in "${BINS[@]}"; do
  [ -x "$TARGET_DIR/release/$b" ] || fail "ビルドは終わりましたが $b がありません。"
  install -m 755 "$TARGET_DIR/release/$b" "$BIN_DIR/.$b.new"
done
for b in "${BINS[@]}"; do
  mv -f "$BIN_DIR/.$b.new" "$BIN_DIR/$b"
done
fingerprint > "$STAMP"
if [ "${DEVMOTER_SECURITY_KEEP_TARGET:-0}" != "1" ]; then
  if [ -f "$TARGET_DIR/.devmoter-managed" ] && [ "$TARGET_DIR" != "/" ]; then
    rm -rf -- "$TARGET_DIR"
    echo "ビルド用の一時ファイルを削除しました ($TARGET_DIR)"
  else
    echo "ビルドディレクトリは DevMoter 管理と確認できないため削除しません: $TARGET_DIR" >&2
  fi
fi
echo "installed: $BIN_DIR/devmoter-security, $BIN_DIR/devmoter-recovery"
