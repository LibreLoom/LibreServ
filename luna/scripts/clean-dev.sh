#!/usr/bin/env bash
# Remove worktree-local generated files. Keep application and mock data.
set -euo pipefail

cd "$(dirname "$0")/.."

rm -rf -- \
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

if [[ ! -L ../shared && ! -L ../shared/ui ]]; then
  rm -rf -- ../shared/ui/node_modules ../shared/ui/.vite ../shared/ui/.cache
fi

# The dev directory can point at external storage. Only clean a local copy.
if [[ ! -L dev ]]; then
  rm -rf -- dev/toolchain dev/tools dev/models dev/eurooffice dev/drawio \
    dev/.eurooffice.publish.lock dev/.eurooffice.stage.*
fi

find . \( -type d -o -type l \) \( -path ./dev -o -name target -o -name node_modules -o -name __pycache__ \
  -o -name dummy-non-existing-folder \) \
  -prune ! -path ./dev -exec rm -rf -- {} +
