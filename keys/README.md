# Release signing keys

Sol and Luna have **separate** trust roots. A leaked Luna key must not be able
to ship a trusted Sol update, and vice versa.

Luna's own units (`luna`, `luna-desktop`, `luna-android`) use an
**ML-DSA-65 + SLH-DSA-SHA2-256s** envelope. `luna-connect` still uses the
legacy minisign key because its shared deploy script has not moved yet.

| Product | Public key (committed) | Secret (never in git) | Release secret |
|---|---|---|---|
| Sol | `keys/sol.minisign.pub` (`48EB64CB69EA36CD`) | `~/.minisign/sol.key` | `SOL_RELEASE_MINISIG_PK` + `SOL_RELEASE_MINISIG_PW` |
| Luna OS, desktop, Android | `keys/luna-feed.pub` (`bf38409c205ae538`) | `keys/luna-feed.key` (gitignored) or `LUNA_FEED_KEY` | `LUNA_FEED_KEY` (path to the JSON secret) |
| Luna Connect server | `keys/luna.minisign.pub` (`7AA9417DBF891F5E`) | `~/.minisign/luna.key` | `LUNA_RELEASE_MINISIG_PK` + `LUNA_RELEASE_MINISIG_PW` |

Also used for non-interactive cuts: `FORGEJO_TOKEN`.

## Luna PQ key

`keys/luna-feed.pub` is a JSON key file. `keys/luna-feed.key` is the matching
seat, mode 0600, ignored by git. The release tool reads it through
`LUNA_FEED_KEY`; a key file must never be committed.

Generate a new pair (only when replacing the key, and keep the old secret
until every deployed Luna has the next release):

```bash
cd infra/ci-source
go run ./cmd/lunafeed keygen ../../keys luna-feed
```

That writes `keys/luna-feed.key` and `keys/luna-feed.pub` and prints the key
id. To rotate, add the new public key to `keys/luna-feed.pub` and sign one
release with the old secret; the receiver accepts any key id in the file.

Sign or check a feed by hand:

```bash
cd infra/ci-source
go run ./cmd/lunafeed sign ../../keys/luna-feed.key /path/stable.json
go run ./cmd/lunafeed verify ../../keys/luna-feed.pub /path/stable.json /path/stable.json.pq
```

## Sol and Luna Connect minisign keys

`./release` picks the product pub from the unit, signs `SHA256SUMS.txt`, and
**refuses to publish** if the signature does not verify against that pub.

## Cursor secret names

| Secret name | What to paste |
|-------------|---------------|
| `SOL_RELEASE_MINISIG_PK` | Sol minisign **secret** key line (starts with `RWRT…`), or the full secret-key file text |
| `SOL_RELEASE_MINISIG_PW` | Password that encrypts that Sol secret |
| `LUNA_FEED_KEY` | Path to `keys/luna-feed.key` on the release machine |
| `LUNA_RELEASE_MINISIG_PK` | Luna Connect minisign **secret** key line (or full file text) |
| `LUNA_RELEASE_MINISIG_PW` | Password that encrypts that Luna Connect secret |
| `FORGEJO_TOKEN` | Forgejo API token with `write:repository` / `write:release` |

Public keys are committed in git — do **not** put `.pub` contents in Cursor secrets.

## Ownership

- **Luna** owns `bf38409c205ae538` (`keys/luna-feed.pub`) for its own units.
- **Luna Connect** owns `7AA9417DBF891F5E` (`keys/luna.minisign.pub`).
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
| `keys/luna.minisign.pub` | Luna Connect legacy pub |
| `luna/connect/deploy` / `infra/connect-deploy/deploy.sh` | reads the legacy pub from this checkout |

A Sol unit test fails if the embed drifts from `keys/sol.minisign.pub`.

## Verify checksums

```bash
# Sol release
minisign -Vm SHA256SUMS.txt -p keys/sol.minisign.pub

# Luna Connect release
minisign -Vm SHA256SUMS.txt -p keys/luna.minisign.pub

# Luna OS/desktop: the feed envelope is the authority; check it with lunafeed
cd infra/ci-source
go run ./cmd/lunafeed verify ../../keys/luna-feed.pub /path/stable.json
```
