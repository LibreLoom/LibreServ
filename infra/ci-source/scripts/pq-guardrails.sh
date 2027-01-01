#!/bin/sh
# Luna post-quantum guardrails. Static, fast, and deliberately scoped: Sol and
# `luna-connect` still use their existing minisign deploy path.
set -eu

root=${1:-.}
cd "$root"

fail() {
	echo "pq-guardrails: $*" >&2
	exit 1
}

# 1. ring must not be in the build graph of either workspace. Cargo.lock keeps
#    an optional `ring` stanza for rustls-webpki, so this checks what cargo
#    actually resolves, not the lockfile text.
for dir in luna luna/desktop; do
	if (cd "$dir" && cargo tree -i ring 2>/dev/null | grep -q '^ring '); then
		fail "$dir resolves ring; Luna TLS must stay on aws-lc-rs"
	fi
done

# 2. Luna's feed crate and both receivers must not contain a minisign path.
if grep -RInE 'minisign|\.minisig' \
	luna/crates/luna-feed \
	luna/crates/lunad/src/system/updates.rs \
	luna/desktop/src/update.rs; then
	fail "Luna's update path still mentions minisign"
fi

# 3. Recovery phrases are 24 words only on every creation path. (Reading a
#    historical 16-byte fixture is allowed inside the Rust/JS test helpers.)
if grep -RInE 'newEntropy\( *12 *\)|new_entropy\( *12 *\)' \
	shared/ui/lib/offsite luna/web/src luna/crates/lunad/src/backup/offsite; then
	fail "a 12-word recovery phrase creation path remains"
fi

# 4. The committed Luna key is the PQ key, and Luna's code embeds that file.
# The secret lives in Proton Pass only; a local copy in keys/ is a mistake.
test -s keys/luna-feed.pub || fail "keys/luna-feed.pub is missing"
test ! -e keys/luna-feed.key || fail "keys/luna-feed.key is a local secret; keep it in Proton Pass only"
test ! -e keys/luna.minisign.pub || fail "keys/luna.minisign.pub is back"
grep -q 'luna-feed.pub' luna/crates/lunad/src/system/updates.rs \
	|| fail "lunad does not embed keys/luna-feed.pub"
grep -q 'luna-feed.pub' luna/desktop/src/update.rs \
	|| fail "Luna Desktop does not embed keys/luna-feed.pub"
grep -q 'KEY_NAME="luna-feed.pub"' infra/connect-deploy/units/luna-connect.conf \
	|| fail "luna-connect does not trust keys/luna-feed.pub"
grep -q 'SIG_VERIFIER="pq"' infra/connect-deploy/units/luna-connect.conf \
	|| fail "luna-connect does not use the PQ verifier"
if grep -RIn 'luna\.minisign\.pub' infra/connect-deploy; then
	fail "luna-connect's deploy path still names the old minisign key"
fi
if grep -RIn 'luna\.minisign\.pub' \
	luna/crates luna/desktop/src luna/desktop/packaging luna/os/build; then
	fail "Luna still embeds or packages the old minisign key"
fi

echo "pq-guardrails: ok"
