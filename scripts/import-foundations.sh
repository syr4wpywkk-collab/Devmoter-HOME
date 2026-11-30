#!/usr/bin/env bash
# Import tracked source snapshots; never execute upstream code.
set -euo pipefail

root="$(git rev-parse --show-toplevel)"
cd "$root"
[[ "$root" != "$HOME" && -d .git ]] || { echo "Refusing home directory or nonstandard checkout" >&2; exit 1; }
case "$(git remote get-url origin)" in
  https://github.com/syr4wpywkk-collab/Devmoter-HOME.git|git@github.com:syr4wpywkk-collab/Devmoter-HOME.git) ;;
  *) echo "Unexpected origin; refusing import" >&2; exit 1 ;;
esac
[[ "$(git branch --show-current)" == integration/home-foundation ]] || { echo "Use integration/home-foundation" >&2; exit 1; }
[[ -z "$(git status --porcelain)" ]] || { echo "Working tree is not clean" >&2; exit 1; }
[[ ! -e modules && ! -L modules ]] || { echo "modules already exists" >&2; exit 1; }

tmp="$(mktemp -d "$root/.git/home-import.XXXXXX")"
trap 'rm -rf -- "$tmp"' EXIT
mkdir "$tmp/modules"
printf 'module\trepository\tref\tcommit\n' > "$tmp/modules/SOURCES.tsv"

import_repo() {
    local name="$1" repo="$2" ref="$3"
    local url="https://github.com/syr4wpywkk-collab/$repo.git"
    local src="$tmp/source" sha
    printf '\n==> %s\n' "$name"
    git clone --depth 1 --no-tags --single-branch --branch "$ref" --no-checkout "$url" "$src"
    sha="$(git -C "$src" rev-parse HEAD)"
    # Do not silently omit submodules or attempt to push oversized blobs.
    git -C "$src" ls-tree -r -l "$sha" | awk '
      $1 == "160000" { print "Submodule requires explicit review: " $0 > "/dev/stderr"; bad=1 }
      $2 == "blob" && $4+0 > 104857600 { print "Oversized blob: " $0 > "/dev/stderr"; bad=1 }
      END { exit bad }
    '
    # Override archive-only exclusions/substitutions to keep tracked source files.
    mkdir -p "$src/.git/info"
    printf '* -export-ignore -export-subst\n' > "$src/.git/info/attributes"
    mkdir "$tmp/modules/$name"
    git -C "$src" archive --format=tar "$sha" | tar -xf - -C "$tmp/modules/$name"
    printf '%s\t%s\t%s\t%s\n' "$name" "$url" "$ref" "$sha" >> "$tmp/modules/SOURCES.tsv"
    rm -rf -- "$src"
}
import_repo fast DevMoter-FAST main
import_repo base DevMoter-Base main
import_repo office devmoter-office main
import_repo math-engine rust-math-engine main
import_repo security-agent DevMoter-Security-Agent main

# Only publish the staged directory into the worktree when every import succeeds.
[[ ! -e modules && ! -L modules ]]
mv -T -- "$tmp/modules" "$root/modules"
echo "Source snapshots imported; no commit or push performed."
cat modules/SOURCES.tsv
du -sh modules/*
echo "Review licenses, LFS pointers, secrets and file contents before staging."
