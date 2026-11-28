#!/bin/sh
# Write .gz (always) and .br (when `brotli` exists) copies next to the pack's
# text and wasm files so lunad can serve them without compressing on request.
# Usage: precompress-pack.sh <pack dir>   (idempotent; re-run after a pack change)
# Only load-path types: fonts and dictionaries are already dense or lazy.
set -eu
DIR="${1:?usage: precompress-pack.sh <pack dir>}"
have_br=0
command -v brotli >/dev/null 2>&1 && have_br=1
find "$DIR" -type f \( -name '*.js' -o -name '*.css' -o -name '*.wasm' -o -name '*.json' -o -name '*.html' -o -name '*.svg' \) \
	! -path '*/core-fonts/*' ! -path '*/dictionaries/*' -size +1k |
	while IFS= read -r f; do
		if [ ! -f "$f.gz" ] || [ "$f" -nt "$f.gz" ]; then
			gzip -9 -n -c "$f" >"$f.gz.tmp" && mv "$f.gz.tmp" "$f.gz"
		fi
		if [ "$have_br" = 1 ] && { [ ! -f "$f.br" ] || [ "$f" -nt "$f.br" ]; }; then
			brotli -q 11 -c "$f" >"$f.br.tmp" && mv "$f.br.tmp" "$f.br"
		fi
	done
