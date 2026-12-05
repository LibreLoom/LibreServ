#!/bin/sh
# Host helpers for the dev wrappers (make-image.sh, build-rootfs.sh, make-iso.sh):
# rootless podman only, named-volume caches, a memory limit. The scripts under
# build/ do the real work inside containers and never call podman, so the
# release tool can run them directly without these helpers.
# Sourced; needs OSDIR (the luna/os directory) set by the caller.
# shellcheck shell=sh

LUNA_BUILD_MEMORY="${LUNA_BUILD_MEMORY:-3g}"
LUNA_ROOTFS_VOLUME="${LUNA_ROOTFS_VOLUME:-luna-os-rootfs}"
LUNA_CACHE_VOLUME="${LUNA_CACHE_VOLUME:-luna-os-cache}"
LUNA_ISO_CACHE_VOLUME="${LUNA_ISO_CACHE_VOLUME:-luna-iso-cache}"
# Where the luna-os image build keeps the kernel's source and object tree, so a
# changed kernel recipe only recompiles what changed (build/kernel-build.sh).
LUNA_KERNEL_BUILD_DIR="${LUNA_KERNEL_BUILD_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/luna-kernel-build}"

luna_die() {
	echo "ERROR: $*" >&2
	exit 1
}

luna_need_podman() {
	command -v podman >/dev/null 2>&1 || luna_die "podman is required (rootless; no sudo is ever used)"
	[ "$(id -u)" -ne 0 ] || luna_die "run as your normal user: these builds are rootless"
}

# luna_build_image <name> <Containerfile> [build-arg ...]: build once per
# Containerfile content, print the image tag.
luna_build_image() {
	_name="$1"
	_cf="$2"
	shift 2
	_hash="$( { sha256sum <"$_cf"; printf '%s\n' "$@"; } | sha256sum | cut -c1-12)"
	_tag="localhost/luna-$_name:$_hash"
	if ! podman image exists "$_tag"; then
		_args=""
		for _a in "$@"; do _args="$_args --build-arg $_a"; done
		# The os image builds a kernel: keep its tree between builds. The iso
		# image has no kernel stage, so it gets no mount.
		_vol=""
		if [ "$_name" = os ]; then
			mkdir -p "$LUNA_KERNEL_BUILD_DIR"
			_vol="--volume $LUNA_KERNEL_BUILD_DIR:/build --security-opt label=disable"
		fi
		# shellcheck disable=SC2086
		podman build -q -t "$_tag" $_args $_vol -f "$_cf" "$(dirname "$_cf")" >/dev/null \
			|| luna_die "could not build the $_name build image"
	fi
	printf '%s\n' "$_tag"
}

# The kernel recipe's content and the caller's refresh marker, as a build arg:
# luna_build_image keys the image on the Containerfile, which does not include
# the script it copies in or the moving linux-lts package used for its config.
luna_kernel_recipe() {
	{
		sha256sum "$OSDIR/build/kernel-build.sh"
		printf 'refresh=%s\n' "${LUNA_OS_REFRESH:-}"
	} | sha256sum | cut -c1-12
}

# Stable per-user lock path aligned with rootless Podman storage (independent of
# TMPDIR and XDG_CACHE_HOME) so concurrent wrappers coordinate on the same volume.
luna_rootfs_lock_path() {
	_base="${XDG_DATA_HOME:-${HOME:-/tmp}/.local/share}/luna/locks"
	mkdir -p "$_base"
	chmod 0700 "$_base" 2>/dev/null || true
	printf '%s/%s.lock' "$_base" "$LUNA_ROOTFS_VOLUME"
}

# Input hash (see build/input-hash.sh) and the "is dist already current" test.
luna_os_input_hash() {
	sh "$OSDIR/build/input-hash.sh"
}

# Input hash of the EuroOffice source-pack recipe (matches pack-inputs.sha256
# written by scripts/install-eurooffice-assets.sh).
luna_eurooffice_source_inputs() {
	_root="${ROOT:-$(CDPATH= cd -- "$OSDIR/.." && pwd)}"
	for _in in \
		scripts/install-eurooffice-assets.sh \
		scripts/dedupe-office-fonts.py \
		scripts/precompress-pack.sh \
		web/public/office-x2t-worker.js \
		web/public/licenses/agpl-3.0.txt; do
		printf 'file=%s %s\n' "$_in" "$(sha256sum < "$_root/$_in" | awk '{print $1}')"
	done | sha256sum | awk '{print $1}'
}

# Input hash of the EuroOffice pack scripts so host ISO builds rebuild a stale
# os/dist/eurooffice-pack.tar.zst when the pack recipe changes.
luna_eurooffice_pack_inputs() {
	_root="${ROOT:-$(CDPATH= cd -- "$OSDIR/.." && pwd)}"
	for _in in \
		scripts/install-eurooffice-assets.sh \
		scripts/build-eurooffice-pack.sh \
		scripts/dedupe-office-fonts.py \
		scripts/precompress-pack.sh \
		web/public/office-x2t-worker.js \
		web/public/licenses/agpl-3.0.txt; do
		printf 'file=%s %s\n' "$_in" "$(sha256sum < "$_root/$_in" | awk '{print $1}')"
	done | sha256sum | awk '{print $1}'
}

# Space-separated `<pack>=<sha256>` entries for pack tarballs present in <dir>,
# matching /etc/luna-packs.sha256 recorded when the rootfs unpacked them.
luna_expected_pack_checksums() {
	_dir="$1"
	_out=""
	for _pack in eurooffice drawio models; do
		_blob="$_dir/$_pack-pack.tar.zst"
		_sum=""
		if [ -s "$_blob.sha256" ]; then
			_sum="$(awk '{print $1}' "$_blob.sha256")"
		elif [ -s "$_blob" ]; then
			_sum="$(sha256sum < "$_blob" | awk '{print $1}')"
		fi
		[ -n "$_sum" ] && _out="${_out:+${_out} }${_pack}=${_sum}"
	done
	printf '%s' "$_out"
}

# luna_os_image_current <dist-dir>: 0 when dist already holds an .img.zst built
# from the current inputs (and LUNA_OS_FORCE is not set).
luna_os_image_current() {
	_dist="$1"
	_packs_dir="${LUNA_PACKS_DIR:-$OSDIR/dist}"
	_f="$_dist/luna-os-${ARCH:-x86_64}.img.zst"
	[ -z "${LUNA_OS_FORCE:-}" ] || return 1
	[ -s "$_f" ] && [ -s "$_f.sha256" ] && [ -s "$_f.inputs" ] || return 1
	[ "$(sed -n 1p "$_f.inputs")" = "$(luna_os_input_hash)" ] || return 1
	[ "$(sed -n 2p "$_f.inputs")" = "zstd=${ZSTD_THREADS:-3}/${ZSTD_LEVEL:-19}/${ZSTD_LONG:-}" ] || return 1
	[ "$(sed -n 3p "$_f.inputs")" = "eurooffice=$(luna_eurooffice_source_inputs)" ] || return 1
	_recorded_packs="$(sed -n 4p "$_f.inputs")"
	case "$_recorded_packs" in
		packs=*) _recorded_packs="${_recorded_packs#packs=}" ;;
		*) return 1 ;;
	esac
	if [ -n "${LUNA_PACKS_DIR:-}" ]; then
		for _p in eurooffice-pack.tar.zst drawio-pack.tar.zst models-pack.tar.zst; do
			[ -s "$_packs_dir/$_p" ] && [ -s "$_packs_dir/$_p.sha256" ] || return 1
		done
	fi
	_want_packs="$(luna_expected_pack_checksums "$_packs_dir")"
	for _want in $_want_packs; do
		case " $_recorded_packs " in
			*" $_want "*) ;;
			*) return 1 ;;
		esac
	done
	# The packs are inside the image but not in the OS input hash, so a
	# pack built after the image (or a stale local EuroOffice pack whose inputs
	# moved) leaves that image stale. External packs in LUNA_PACKS_DIR may omit
	# the optional .inputs sidecar (verified instead via eurooffice= and packs=).
	if [ -f "$_packs_dir/eurooffice-pack.tar.zst" ]; then
		if [ -z "${LUNA_PACKS_DIR:-}" ] || [ -s "$_packs_dir/eurooffice-pack.tar.zst.inputs" ]; then
			[ -s "$_packs_dir/eurooffice-pack.tar.zst.inputs" ] \
				&& [ "$(cat "$_packs_dir/eurooffice-pack.tar.zst.inputs")" = "$(luna_eurooffice_pack_inputs)" ] \
				|| return 1
		fi
	fi
	for _p in eurooffice-pack.tar.zst drawio-pack.tar.zst models-pack.tar.zst; do
		if [ -f "$_packs_dir/$_p" ] && [ ! "$_f" -nt "$_packs_dir/$_p" ]; then
			return 1
		fi
	done
	return 0
}
