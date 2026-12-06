# Release signing keys

Sol and Luna have **separate** trust roots. A leaked Luna key must not be able
to ship a trusted Sol update, and vice versa.

Luna's units (`luna`, `luna-desktop`, `luna-android`, `luna-connect`) use an
**ML-DSA-65 + SLH-DSA-SHA2-256s** envelope.

| Product | Public key (committed) | Secret (never in git) | Release secret |
|---|---|---|---|
| Sol | `keys/sol.minisign.pub` (`48EB64CB69EA36CD`) | `~/.minisign/sol.key` | `SOL_RELEASE_MINISIG_PK` + `SOL_RELEASE_MINISIG_PW` |
| Luna OS, desktop, Android, Connect | `keys/luna-feed.pub` (`bf38409c205ae538`) | `keys/luna-feed.key` (gitignored) or `LUNA_FEED_KEY` | `LUNA_FEED_KEY` (path to the JSON secret) |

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

## Sol minisign key

`./release` picks the product pub from the unit, signs `SHA256SUMS.txt`, and
**refuses to publish** if the signature does not verify against that pub.

## Cursor secret names

| Secret name | What to paste |
|-------------|---------------|
| `SOL_RELEASE_MINISIG_PK` | Sol minisign **secret** key line (starts with `RWRT…`), or the full secret-key file text |
| `SOL_RELEASE_MINISIG_PW` | Password that encrypts that Sol secret |
| `LUNA_FEED_KEY` | Path to `keys/luna-feed.key` on the release machine |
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
