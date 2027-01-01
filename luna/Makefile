SHELL := /bin/bash
ROOT := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))
PORT ?= 8090
DATA_DIR ?= $(ROOT)/dev
# Keep in sync with the workspace rust-version in Cargo.toml.
LUNA_RUST_TOOLCHAIN ?= 1.99
# Keep the toolchain path valid when recipes change into web/.
override DATA_DIR := $(if $(filter /%,$(firstword $(DATA_DIR))),$(DATA_DIR),$(CURDIR)/$(DATA_DIR))
# Pinned by digest — `latest` floats (currently :latest as of 2026-10-04).
# To bump: skopeo inspect docker://ghcr.io/euro-office/documentserver:<tag>
# and copy .Digest.
DS_IMAGE ?= ghcr.io/euro-office/documentserver@sha256:889e681923d2dcc8bdfb92fe128d10e185fcff880d302b6a0c0c7bf339499290
DRAWIO_VERSION ?= v31.5.2
# sha256 of the draw.war asset on that release — bump both together.
DRAWIO_SHA256 ?= abd58ad15baef57f43acb79a56350ba8900a8b6fabe94391d8906148fe64e264
.DEFAULT_GOAL := web
export PATH := $(DATA_DIR)/toolchain/node/bin:$(DATA_DIR)/toolchain/rust/bin:$(PATH)
ifeq ($(shell test -x "$(DATA_DIR)/toolchain/node/bin/npm" && echo yes),yes)
PM ?= npm
endif
# Install and clean also work before npm is available.
ifneq ($(filter-out install clean,$(or $(MAKECMDGOALS),web)),)
include $(ROOT)/../shared/js-pm.mk
endif
MAKEFLAGS += --no-print-directory

.PHONY: install web web-deps build build-daemon compile-daemon test run dev dev-daemon daemon-dev dev-web lint clean os-image iso desktop desktop-bundle desktop-dev desktop-dev-login desktop-appimage desktop-flatpak ensure-web-dist mock-drive mock-connect mobile-dev mobile-dev-repair companion-dev eurooffice eurooffice-assets eurooffice-pack drawio drawio-pack models models-pack dev-tools

install:
	+LUNA_DATA_DIR="$(DATA_DIR)" MAKE="$(MAKE)" bash scripts/install-dev.sh

web-deps:
	cd ../shared/ui && $(PM_INSTALL)
	cd web && $(PM_INSTALL)

web: web-deps
	cd web && $(PM) run build

build: web
	$(MAKE) compile-daemon

test:
	cargo test --workspace
	cd web && $(PM) run test -- --run

run: build
	./target/debug/lunad --port $(PORT)

# DEV MODE: one command. daemon :PORT + Vite HMR :3001; Ctrl-C kills both.
# Two teardown paths because `make` here is a distrobox wrapper: podman exec
# forwards Ctrl-C only to make itself, so the recipe never sees a signal. The
# stdin watchdog below catches that — when the host client dies the exec
# session's stdin pipe closes, read gets EOF, and the group is killed.
# (Backgrounded jobs get stdin=/dev/null, hence the explicit <&0 and the -p
# guard so a headless `make dev </dev/null` doesn't self-kill instantly.)
# Dev lunad's PATH gets the dev tools (make dev-tools) so the System check passes.
# Dev builds default to the local Connect mock so a mock device token never polls
# production. Override LUNA_CONNECT_URL to point at another Connect host.
LUNA_CONNECT_URL ?= http://127.0.0.1:18765
DEV_ENV = PATH="$(DATA_DIR)/tools/bin:$$PATH:/usr/local/sbin:/usr/sbin:/sbin" LUNA_CLIP_BIN="$(DATA_DIR)/tools/bin/luna-clip" LUNA_FACE_BIN="$(DATA_DIR)/tools/bin/luna-face" LUNA_DATA_DIR="$(DATA_DIR)" LUNA_CONNECT_URL="$(LUNA_CONNECT_URL)"

dev: build-daemon
	@echo "==> luna dev — daemon http://localhost:$(PORT) + UI http://localhost:$${VITE_DEV_PORT:-3001}"
	@echo "    Tip: spawn test drives with: make mock-drive ARGS=\"spawn <name> <preset>\""
	@echo "    Tip: dev lists only mock drives. LUNA_MOCK_DRIVES=1 adds real hardware, =0 turns mocks off"
	@[ -x "$(DATA_DIR)/tools/bin/luna-clip" ] && [ -x "$(DATA_DIR)/tools/bin/luna-face" ] || \
	  echo "    Tip: drive health, iPhone photos, smart search and people in photos need: make dev-tools"
	@[ -d "$(DATA_DIR)/eurooffice" ] || \
	  echo "    Tip: office editing needs the EuroOffice pack: make eurooffice"
	@[ -d "$(DATA_DIR)/drawio" ] || \
	  echo "    Tip: diagram editing needs the draw.io pack: make drawio"
	@trap 'trap - INT TERM EXIT; kill 0' INT TERM EXIT; \
	  if [ -p /dev/stdin ]; then \
	    ( while read -r _; do :; done; kill 0 2>/dev/null ) <&0 & \
	  fi; \
	  $(DEV_ENV) ./target/debug/lunad --port $(PORT) & \
	  (cd web && $(PM_INSTALL) >/dev/null && VITE_LUNAD_TARGET="$${VITE_LUNAD_TARGET:-http://localhost:$(PORT)}" $(PM) run dev) & \
	  wait -n

# Embed needs crates/lunad/web/dist. Cargo build.rs writes a stub HTML page when
# dist is missing; refuse to leave that stub in place for run/dev builds.
ensure-web-dist:
	@idx="$(ROOT)/crates/lunad/web/dist/index.html"; \
	if [ ! -f "$$idx" ] || grep -Fq 'build the web app first' "$$idx"; then \
	  echo "==> Luna web dist missing or stub — building web UI"; \
	  $(MAKE) web; \
	fi

build-daemon: ensure-web-dist
	$(MAKE) compile-daemon

compile-daemon:
	@if [ -n "$${RUSTUP_TOOLCHAIN:-}" ] && command -v rustup >/dev/null; then \
	  rustup run "$$RUSTUP_TOOLCHAIN" cargo build -p lunad; \
	elif [ -x "$(DATA_DIR)/toolchain/rust/bin/cargo" ]; then \
	  cargo build -p lunad; \
	elif command -v rustup >/dev/null; then \
	  rustup run "$(LUNA_RUST_TOOLCHAIN)" cargo --version >/dev/null 2>&1 || \
	    rustup toolchain install "$(LUNA_RUST_TOOLCHAIN)" --profile minimal || exit $$?; \
	  rustup run "$(LUNA_RUST_TOOLCHAIN)" cargo build -p lunad; \
	else \
	  cargo build -p lunad; \
	fi

mock-drive:
	bash scripts/mocks/mock-drive.sh $(ARGS)

mock-connect:
	bash scripts/mocks/mock-connect.sh $(ARGS)

# EuroOffice dev pack (AGPL, never committed): extracts web-apps/sdkjs +
# core-fonts into $(DATA_DIR)/eurooffice, generates the font metrics sdkjs
# needs, and fetches the x2t.wasm converter. Editing runs entirely in the
# browser — no Document Server. See docs/eurooffice.md.
eurooffice: eurooffice-assets

eurooffice-assets:
	LUNA_DATA_DIR="$(DATA_DIR)" EUROOFFICE_IMAGE="$(DS_IMAGE)" \
		bash scripts/install-eurooffice-assets.sh

# Release pack: os/dist/eurooffice-pack.tar.zst, unpacked into the OS image at
# /usr/share/luna/eurooffice by the rootfs step (05.frag). Reuses the dev pack
# when present (EUROOFFICE_DIR to point elsewhere); fetches it otherwise.
eurooffice-pack:
	LUNA_DATA_DIR="$(DATA_DIR)" sh scripts/build-eurooffice-pack.sh

# draw.io dev pack (Apache-2.0, never committed): downloads draw.war from a
# pinned jgraph/drawio GitHub release and unpacks the static webapp into
# $(DATA_DIR)/drawio — lunad serves it at /drawio for the embedded editor.
# See docs/drawio.md.
drawio:
	LUNA_DATA_DIR="$(DATA_DIR)" DRAWIO_VERSION="$(DRAWIO_VERSION)" \
		DRAWIO_SHA256="$(DRAWIO_SHA256)" \
		bash scripts/install-drawio-assets.sh

# Release pack: os/dist/drawio-pack.tar.zst, unpacked into the OS image at
# /usr/share/luna/drawio by the rootfs step (05.frag). Reuses the dev pack
# when present (DRAWIO_DIR to point elsewhere); fetches it otherwise.
drawio-pack:
	LUNA_DATA_DIR="$(DATA_DIR)" sh scripts/build-drawio-pack.sh

# Models pack (never committed): Model2Vec for meaning search, TinyCLIP for
# photo search, and YuNet plus AuraFace for People in Photos, pinned by sha256
# -> os/dist/models-pack.tar.zst, unpacked into the OS image at
# /usr/share/luna/models (05.frag).
models-pack:
	sh scripts/build-models-pack.sh

# Dev copy of the models in $(DATA_DIR)/models, where a dev lunad looks when
# the image copy is missing. Photo search also needs a luna-clip binary
# (os/clip/luna-clip.cpp) and People in Photos needs a luna-face binary
# (os/face/luna-face.cpp), built against your system's ONNX Runtime and passed
# as LUNA_CLIP_BIN and LUNA_FACE_BIN; without them those features are simply off.
models: models-pack
	mkdir -p "$(DATA_DIR)"
	zstd -dc os/dist/models-pack.tar.zst | tar -x -C "$(DATA_DIR)"

# smartctl, heif-convert, luna-clip, luna-face and the models, no root needed.
dev-tools:
	LUNA_DATA_DIR="$(DATA_DIR)" bash scripts/install-dev-tools.sh

dev-daemon: build-daemon
	$(DEV_ENV) ./target/debug/lunad --port $(PORT)

dev-web:
	cd web && $(PM_INSTALL)
	cd web && $(PM) run dev

lint:
	cargo fmt --check
	cargo clippy --workspace -- -D warnings
	cd web && $(PM) run lint

# Luna OS slot image (os/dist/luna-os-x86_64.img.zst); rootless Podman, needs a built lunad.
os-image:
	./os/build-rootfs.sh
	./os/make-image.sh

# Whole chain: web, lunad, OS image (skipped when unchanged), rapidinstall ISO.
iso:
	./os/build-iso.sh

clean:
	CLEAN_DRY_RUN="$(or $(CLEAN_DRY_RUN),0)" bash "$(ROOT)/scripts/clean-dev.sh"


# Watch lunad: cargo-watch rebuild+restart on Rust save. Needs a one-time web dist.
daemon-dev:
	chmod +x scripts/dev-daemon.sh scripts/ensure-dev-token.sh
	bash scripts/dev-daemon.sh

# Android rapid-dev: installDebug + relaunch on save. Needs adb device/emulator + lunad.
# First launch opens luna://pair; confirming signs in. Token cache: mobile/.dev/
mobile-dev:
	chmod +x mobile/scripts/dev.sh mobile/scripts/ensure-dev-token.sh
	cd mobile && bash scripts/dev.sh

mobile-dev-repair:
	LUNA_MOBILE_REPAIR=1 $(MAKE) mobile-dev

# Print the three-terminal companion rapid-dev recipe.
companion-dev:
	@echo "Luna companion rapid-dev (three terminals):"
	@echo "  1) cd luna && make daemon-dev          # lunad :8090, restarts on Rust save"
	@echo "  2) cd luna && make desktop-dev         # GTK app, cargo-watch + auto sign-in"
	@echo "  3) cd luna && make mobile-dev          # Android installDebug on save (adb)"
	@echo "Optional: make dev-web                   # Vite HMR for the Luna web UI"
	@echo "Emulator uses http://10.0.2.2:8090; phone needs LUNA_MOBILE_URL=http://<lan-ip>:8090"

# Linux desktop (GTK 4 + libadwaita). See desktop/README.md for packages.
# Ship: Flatpak on Linux, .exe installer on Windows. AppImage is demo/CI only.
# Rapid GTK loop: cargo-watch + GTK Inspector + auto sign-in to local Luna.
# Needs lunad on :8090 (make dev-daemon). Dev user: `desktop`, with a random
# per-workspace password in dev/dev-password (gitignored; override via
# LUNA_DEV_PASS / LUNA_DESKTOP_DEV_PASS).
desktop-dev:
	chmod +x desktop/scripts/dev.sh desktop/scripts/ensure-dev-token.sh
	cd desktop && bash scripts/dev.sh

desktop-dev-login:
	LUNA_DESKTOP_AUTO_LOGIN=0 $(MAKE) desktop-dev

desktop:
	cd desktop && cargo test && cargo build --release

desktop-appimage: desktop
	cd desktop && bash packaging/appimage/build.sh

# Build + export a single-file Flatpak bundle: the input for the Flatpak repo
# server (infra/flatpak-repo), which re-signs it into its repo and builds the
# bundle people download from there (with the repo address and key inside).
# This bundle carries neither: a bundle that names a key but has no signature
# won't install. Branch is stable or beta; flatpak-builder commits to
# app/<id>/<arch>/<branch> and build-bundle must take the same branch.
ARCH ?= $(shell uname -m)
FLATPAK_BUNDLE ?= $(CURDIR)/desktop/release/luna-desktop-$(ARCH).flatpak
FLATPAK_BRANCH ?= stable
desktop-flatpak:
	mkdir -p desktop/release desktop/packaging/flatpak/repo
	cd desktop/packaging/flatpak && flatpak-builder \
		--user --force-clean --install-deps-from=flathub \
		--default-branch=$(FLATPAK_BRANCH) \
		--repo=repo build-dir org.libreloom.LunaDesktop.yml
	flatpak build-bundle desktop/packaging/flatpak/repo "$(FLATPAK_BUNDLE)" \
		org.libreloom.LunaDesktop $(FLATPAK_BRANCH) \
		--runtime-repo=https://flathub.org/repo/flathub.flatpakrepo
	@echo "Flatpak bundle: $(FLATPAK_BUNDLE) ($(ARCH), $(FLATPAK_BRANCH))"

desktop-bundle: desktop-flatpak
	@echo "Preferred Linux ship: $(FLATPAK_BUNDLE)"
	@echo "Demo AppImage (optional): make desktop-appimage"
	@echo "Windows: see desktop/packaging/windows/README.md"
	@echo "macOS: run on a Mac — cd luna/desktop && bash packaging/macos/build.sh"
