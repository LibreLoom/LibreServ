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

remove_outputs() {
  local path parent
  for path in "$@"; do
    [[ -e "$path" || -L "$path" ]] || continue
    parent="$(dirname -- "$path")"
    # Remove an output symlink itself, but never traverse a symlink to reach it.
    if [[ "$(cd -P -- "$parent" && pwd -P)" != "$(cd -L -- "$parent" && pwd -L)" ]]; then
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

remove_outputs \
  crates/lunad/web/dist \
  web/dist web/dist-perf web/.vite web/.eslintcache \
  web/coverage web/test-results web/playwright-report \
  quick-start/dist quick-start/.vite \
  connect/bin connect/server connect/web/dist connect/web/.vite \
  desktop/dist desktop/release \
  desktop/packaging/flatpak/build-dir desktop/packaging/flatpak/.flatpak-builder \
  desktop/packaging/flatpak/repo \
  mobile/.gradle mobile/.kotlin mobile/build mobile/app/build \
  os/dist os/work perf/results .cache .build-tmp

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
