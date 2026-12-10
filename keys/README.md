# Release signing keys

Sol and Luna have **separate** trust roots. A leaked Luna key must not be able
to ship a trusted Sol update, and vice versa.

Luna's units (`luna`, `luna-desktop`, `luna-android`, `luna-connect`) use an
**ML-DSA-65 + SLH-DSA-SHA2-256s** envelope.

| Product | Public key (committed) | Secret | Release secret |
|---|---|---|---|
| Sol | `keys/sol.minisign.pub` (`48EB64CB69EA36CD`) | `~/.minisign/sol.key` | `SOL_RELEASE_MINISIG_PK` + `SOL_RELEASE_MINISIG_PW` |
| Luna OS, desktop, Android, Connect | `keys/luna-feed.pub` (`bf38409c205ae538`) | Proton Pass only: `Personal/LibreServ Luna PQ Release Key (encrypted)`, attachment `luna-feed.key` (encrypted) | the release passphrase, typed at cut time |

Also used for non-interactive cuts: `FORGEJO_TOKEN`.

## Luna PQ key

The secret lives **only in Proton Pass**. After the one-time migration below,
the item is `Personal/LibreServ Luna PQ Release Key (encrypted)`, its attachment
is `luna-feed.key`, and `~/.config/libreserv-release/secrets.json` points the
`luna-feed-key` slot at it:

```json
"luna-feed-key": "pass://Personal/LibreServ Luna PQ Release Key (encrypted)/file:luna-feed.key"
```

If `pass-cli` needs a wrapper to sign in (for example `passauto`), point the
tool at it once: `./release secrets proton --binary passauto`.

There is no copy in the checkout and no copy in the keyring or vault. The
attachment is not the JSON key itself: it is the encrypted envelope
`luna-feed-pq-key-v1` (scrypt + AES-256-GCM). The release tool fetches it for a
cut, opens it with the release passphrase (typed in the terminal, never saved),
proves a test signature against `keys/luna-feed.pub` before building anything,
and drops both when the cut ends. An unencrypted key in the slot is refused.
`LUNA_FEED_KEY` pointing at a plaintext file still works as an override for a
machine without the Proton CLI; do not keep a copy in `keys/`.

Generate a new pair in a scratch directory (never `keys/`; keygen refuses to
overwrite an existing pair without `--force`). `--encrypt` asks for the release
passphrase twice:

```bash
cd infra/ci-source
go run ./cmd/lunafeed keygen /tmp/luna-key luna-feed --encrypt
```

Then upload the encrypted `.key` to Proton Pass as `luna-feed.key`, point the
`luna-feed-key` slot at it, delete the local file, and copy the printed public
half into `keys/luna-feed.pub`. To rotate, add the new public key to
`keys/luna-feed.pub`, upload the new encrypted secret, and sign one release
with the old secret; the receiver accepts any key id in the file.

If the Proton attachment is still plaintext (a cut refuses it), run this once
in a terminal. It reads the attachment, asks for the release passphrase twice,
stores the encrypted envelope in a new item named
`LibreServ Luna PQ Release Key (encrypted)`, updates the `luna-feed-key`
reference, and deletes the old item:

```bash
cd infra/ci-source
go run ./cmd/release secrets protect-luna
```

`lunafeed encrypt <key> [out]` does just the encryption step if you need a
file (for example to upload it yourself).

Sign or check a feed by hand (download the attachment to a private temp file,
use it, delete it; `sign`/`pub` ask for the release passphrase):

```bash
cd infra/ci-source
pass-cli item attachment download --vault-name Personal \
  --item-title "LibreServ Luna PQ Release Key (encrypted)" \
  --attachment-id <id> --output /tmp/luna-feed.key
go run ./cmd/lunafeed sign /tmp/luna-feed.key /path/stable.json
go run ./cmd/lunafeed verify ../../keys/luna-feed.pub /path/stable.json /path/stable.json.pq
rm -f /tmp/luna-feed.key
```

## Sol minisign key

`./release` picks the product pub from the unit, signs `SHA256SUMS.txt`, and
**refuses to publish** if the signature does not verify against that pub.

## Cursor secret names

| Secret name | What to paste |
|-------------|---------------|
| `SOL_RELEASE_MINISIG_PK` | Sol minisign **secret** key line (starts with `RWRT…`), or the full secret-key file text |
| `SOL_RELEASE_MINISIG_PW` | Password that encrypts that Sol secret |
| `LUNA_FEED_KEY` | Override only: path to a key file on a machine without the Proton CLI |
| `FORGEJO_TOKEN` | Forgejo API token with `write:repository` / `write:release` |

Public keys are committed in git — do **not** put `.pub` contents in Cursor secrets.

## Ownership

- **Luna** owns `bf38409c205ae538` (`keys/luna-feed.pub`) for every Luna unit.
- **Sol** owns `48EB64CB69EA36CD` (`keys/sol.minisign.pub`).

## Where the public keys are baked in

| File | Must match |
|------|------------|
| `keys/sol.minisign.pub` | canonical Sol pub |
| `sol/server/backend/internal/system/releases.minisign.pub` | Sol embed (`go:embed`) |
| `sol/install.sh` `RELEASE_MINISIGN_PUB` heredoc | Sol installer |
| `keys/luna-feed.pub` | canonical Luna PQ pub |
| `luna/crates/lunad/src/system/updates.rs` `PINNED_PUB` | Luna embed (`include_str!`) |
| `luna/desktop/src/update.rs` `FEED_KEY` | Luna Desktop embed |
| `infra/connect-deploy/units/luna-connect.conf` | uses `keys/luna-feed.pub` and the PQ verifier |

A Sol unit test fails if the embed drifts from `keys/sol.minisign.pub`.

## Verify checksums

```bash
# Sol release
minisign -Vm SHA256SUMS.txt -p keys/sol.minisign.pub

# Luna OS/desktop/Connect: the feed envelope is the authority; check it with lunafeed
cd infra/ci-source
go run ./cmd/lunafeed verify ../../keys/luna-feed.pub /path/stable.json
```
