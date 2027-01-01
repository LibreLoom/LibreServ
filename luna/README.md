# Luna

Luna is the $49 file box. Local-first, no subscription, drives served as-is.

Setup is Ethernet-only: plug the included RJ45 (ethernet) cable into a router or modem. There is no setup Wi-Fi access point.

**Setup** is open on the local network (loopback, `luna.local`, private IPs). **First registration over the public hostname** (the Connect name) requires the full **device token**; the daemon compares it with its own `device-token` file before creating the first Admin, and refuses a missing or wrong token. Connect's onboarding prefills it through the `#token=` fragment, never a query string. The rolling credential is not accepted as first-Admin proof.

Luna Connect pairing uses one 20-character Crockford **device token**, which only Connect staff and the DIY $1 flow mint. While unbound, Luna claims a pending pairing with it; once bound, it uses an invisible rolling credential refreshed every five minutes and after reconnect. The credential never expires on its own, is replaced on refresh, and is never shown in the UI. The device token stays on the Luna through unbind and factory reset and is never rotated.

Factory reset keeps the Luna's Connect link: the rolling credential, the device token, `connect.json`, and the connect-managed marker all survive, so the Luna comes back already linked while accounts, shares, and settings are wiped and setup starts again. Files on the drives are untouched. A linked Luna is disconnected only on the Luna Connect website. Local USB password recovery is separate and uses the same recovery file whether Connect is on or off.

## Layout
- `crates/luna-core` — storage model: drive states, `.luna` marker, safe paths
- `crates/lunad` — the daemon (axum + tokio + SQLite)
- `web/` — React 19 + Vite frontend, embedded into `lunad`

## Local dev server

From `luna/` on ARM64 or x86-64 Linux with apt or dnf:

```sh
make install
make dev
```

Open <http://localhost:3001>. The installer uses sudo if host packages are
missing, prepares native Node and Rust toolchains as needed, and builds lunad
and the web app. It also installs the search models, native helpers, EuroOffice,
and draw.io. Luna keeps the installed toolchains and editor assets in
`luna/dev/` by default. Pass the same `DATA_DIR` to both commands to use a
different directory. For example, if port 8090 is busy, use `make dev PORT=8091`.

In a new T3 Code worktree, run `make install` from `luna/` when you need
the local development environment. T3 Code runs `make clean` when the
worktree settles. You can also run `make clean` yourself to remove local
build outputs, dependency caches, and the toolchains and packs installed under
`luna/dev/`. It keeps Luna's databases, settings, and mock data. Use `make clean CLEAN_DRY_RUN=1` to
list the paths it would remove.

For testing drives and offsite flows, use the mock drive and mock Connect helpers
below. The local server starts with its own data directory and uses the local
Connect mock address by default.

## Build
```sh
make web        # build frontend into crates/lunad/web/dist
make build      # build lunad (debug)
make test       # cargo test + web tests
make run        # build and run on :8090
```

## Companion rapid-dev (desktop + mobile)

```sh
make companion-dev   # prints the three-terminal recipe
make daemon-dev      # lunad with cargo-watch on :8090
make desktop-dev     # GTK app: cargo-watch + auto sign-in
make mobile-dev      # Android: installDebug + relaunch on save (needs adb)
```

See `desktop/README.md` and `mobile/README.md` for env vars and details.

## Third-party components

Luna can optionally load EuroOffice (AGPL-3.0) web assets for in-browser
office editing. Those assets are never committed to this repo — see
[THIRD_PARTY_EUROOFFICE.md](docs/THIRD_PARTY_EUROOFFICE.md) for the license notice
and source offer, and [docs/eurooffice.md](docs/eurooffice.md) for setup.

The email backup links `mail-parser` (Apache-2.0 OR MIT, used under MIT) into the
daemon — see [THIRD_PARTY_MAIL_PARSER.md](docs/THIRD_PARTY_MAIL_PARSER.md).

## Luna Connect Mock

For local development and testing without connecting to the real Luna Connect cloud service (`connect.luna.libreloom.org`), Luna includes a complete mock server in `scripts/mocks/mock-connect.py` and `scripts/mocks/mock-connect.sh`.

### Quick Start

One-shot for Cloud Agents / local: start mock, unlock backup, set domain `max.luna.servers.libreloom.org`, and mint a paired mock device:
```sh
bash scripts/mocks/seed-mock-connect.sh
# (also run automatically from .cursor/start.sh)
```

Start the mock server alone on `http://127.0.0.1:18765`:
```sh
make mock-connect
# or: bash scripts/mocks/mock-connect.sh
# background: make mock-connect ARGS="serve --daemon"
```

Run `lunad` against the mock server:
```sh
make dev-daemon
```

The dev targets (`make dev`, `make dev-daemon`, `make daemon-dev`) default
`LUNA_CONNECT_URL` to `http://127.0.0.1:18765`. Set it explicitly only when you
meant to point dev Luna at another Connect server.

### CLI Control & Inspection

Inspect and control mock status while the server is running (or configure state ahead of time when stopped):

```sh
# View current status, domain, active mode, and offsite backup usage
make mock-connect ARGS="status"

# Mint a device token and mock rolling credential into dev/
make mock-connect ARGS="mint-device --write"

# Change subdomain (e.g. photos -> photos.luna.servers.libreloom.org)
make mock-connect ARGS="domain set photos"

# Toggle offsite backup status ($8/TB/month)
make mock-connect ARGS="backup unlock"
make mock-connect ARGS="backup lock"

# Inspect stored backup objects and simulated monthly storage cost
make mock-connect ARGS="backup stats"

# Clear stored offsite backup objects
make mock-connect ARGS="backup clean"

# Switch response modes and error simulations
make mock-connect ARGS="mode set bound"         # normal connected state
make mock-connect ARGS="mode set unbound"       # HTTP 403 unbound JSON (device not linked)
make mock-connect ARGS="mode set challenge"     # Cloudflare Bot Fight Mode HTML challenge
make mock-connect ARGS="mode set 401"           # HTTP 401 unauthorized / invalid token
make mock-connect ARGS="mode set storage_full"  # HTTP 413 offsite backup quota exceeded
```

### Mock Endpoints

- `GET /healthz` and `GET /api/v1/healthz`: Health checks
- `GET /api/v1/status`: Device status, tunnel token, and pairing state
- `POST /api/v1/domain`: Sets domain/subdomain
- `GET /api/v1/domain/available`: Subdomain availability check
- `PUT /api/v1/backup/objects/*`: Stores offsite backup chunks into `dev/mock-offsite-storage/`
- `GET /api/v1/backup/objects/*`: Restores stored backup chunks and tracks egress bandwidth
- `DELETE /api/v1/backup/objects/*`: Deletes stored backup chunks
- `GET /api/v1/backup/status`: Reports stored object count, total bytes, egress, and simulated cost
- `POST /_debug/mode` and `POST /_mock/mode`: Runtime mode switching


