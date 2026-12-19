#!/usr/bin/env bash
# Remove worktree-local generated files. Keep application and mock data.
set -euo pipefail

unset CDPATH
cd -P -- "$(dirname "$0")/.."
shopt -s nullglob

dry_run="${CLEAN_DRY_RUN:-0}"
case "$dry_run" in
  0|1) ;;
  *) echo "CLEAN_DRY_RUN must be 0 or 1." >&2; exit 2 ;;
esac

has_symlink_parent() {
  local parent
  parent="$(dirname -- "$1")"
  [[ "$(cd -P -- "$parent" && pwd -P)" != "$(cd -L -- "$parent" && pwd -L)" ]]
}

remove_outputs() {
  local path
  for path in "$@"; do
    [[ -e "$path" || -L "$path" ]] || continue
    # Remove an output symlink itself, but never traverse a symlink to reach it.
    if has_symlink_parent "$path"; then
      printf 'Skipping %s (parent path contains a symlink)\n' "$path" >&2
      continue
    fi
    if [[ "$dry_run" == 1 ]]; then
      printf '%s\n' "$path"
    else
      rm -rf -- "$path"
    fi
  done
}

embedded_web=crates/lunad/web
remove_outputs \
  "$embedded_web/dist" \
  web/dist web/dist-perf web/.vite web/.eslintcache \
  web/coverage web/test-results web/playwright-report \
  quick-start/dist quick-start/.vite \
  connect/bin connect/server connect/web/dist connect/web/.vite \
  desktop/dist desktop/release \
  desktop/packaging/flatpak/build-dir desktop/packaging/flatpak/.flatpak-builder \
  desktop/packaging/flatpak/repo \
  mobile/.gradle mobile/.kotlin mobile/build mobile/app/build \
  os/dist os/work perf/results .cache .build-tmp

# The embed parent is also generated. Use rmdir to keep any other files there.
if [[ -d "$embedded_web" && ! -L "$embedded_web" ]] && ! has_symlink_parent "$embedded_web"; then
  if [[ "$dry_run" == 1 ]]; then
    if remaining="$(find "$embedded_web" -mindepth 1 -maxdepth 1 ! -name dist -print -quit)" &&
       [[ -z "$remaining" ]]; then
      printf '%s\n' "$embedded_web"
    fi
  else
    rmdir -- "$embedded_web" 2>/dev/null || true
  fi
fi

remove_outputs ../shared/ui/node_modules ../shared/ui/.vite ../shared/ui/.cache

if [[ ! -L dev ]]; then
  remove_outputs dev/toolchain dev/tools dev/models dev/eurooffice dev/drawio \
    dev/.eurooffice.publish.lock dev/.eurooffice.stage.*
fi

if [[ "$dry_run" == 1 ]]; then
  action=(-print)
else
  action=(-exec rm -rf -- '{}' +)
fi

find . -xdev \( -type d -o -type l \) \
  \( -path ./dev -o -name target -o -name node_modules -o -name __pycache__ \
     -o -name dummy-non-existing-folder \) \
  -prune ! -path ./dev "${action[@]}"
