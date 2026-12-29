# Luna Desktop

Native **GTK 4 + libadwaita** app for **Backup** (one-way copy of folders onto
Luna) and **Sync** (two-way keep a Luna folder and a local folder up to date).

## What it does

1. **Connect** once from Luna: open Luna in a browser, go to Settings -> Devices, choose **Add a device**, and then choose **Log into Luna Desktop**. Luna Desktop receives the code and remembers it on this computer.
   Your Luna password is not stored.
2. **Backup** — pick folders on this computer and a folder on Luna (create one
   if you need). You can run several backup jobs to different destinations.
   Desktop says how much there is and asks before it starts an upload of
   100 GB or 100,000 files.
3. **Sync** — pick a folder on Luna, then a parent folder on this computer.
   Desktop creates a child folder there and keeps both sides in sync. If both
   sides change the same file, both copies are kept with a clear conflict name.
4. **Settings** — start when you sign in (enabled by default; XDG autostart on Linux).

## Distribution

| Platform | Ship as |
|----------|---------|
| Linux | **Flatpak** (`packaging/flatpak/`) — preferred; builds for the host CPU (`x86_64`, `aarch64`, …) |
| Windows | **`.exe` installer** (`packaging/windows/`) — preferred |
| macOS | **`.dmg`** (`packaging/macos/build.sh`) — must build on a Mac; GTK/libadwaita come from Homebrew and are bundled into the .app |
| Linux (demo / CI) | AppImage (`packaging/appimage/build.sh`) |

### macOS notes

- Build host needs `brew install gtk4 libadwaita dylibbundler adwaita-icon-theme` then
  `bash packaging/macos/build.sh` — produces `release/Luna-Desktop-*-macos-*.dmg`.
- `UNIVERSAL=1` builds an arm64+x86_64 universal binary (needs both rustup targets).
- The build ad-hoc signs by default (required on Apple Silicon). Set
  `CODESIGN_IDENTITY` for a Developer ID signature and `NOTARYTOOL_PROFILE` to
  notarize + staple the dmg.
- Unsigned (ad-hoc) builds trip Gatekeeper on other machines: install by
  dragging to `/Applications`, then right-click -> **Open** once, or
  `xattr -dr com.apple.quarantine "/Applications/Luna Desktop.app"`.
- Platform bits: the tray is a native menu-bar status item (tray-icon crate,
  not ksni), start-on-sign-in writes `~/Library/LaunchAgents/org.libreloom.LunaDesktop.plist`,
  and app data lives in `~/Library/Application Support/Luna Desktop`.

## Build from source (Linux)

Needs GTK 4 and libadwaita development packages, for example:

```sh
# Debian / Ubuntu
sudo apt install libgtk-4-dev libadwaita-1-dev pkg-config

# Fedora
sudo dnf install gtk4-devel libadwaita-devel pkgconf-pkg-config
```

On macOS: `brew install gtk4 libadwaita pkgconf adwaita-icon-theme` (Rust via
rustup), then `cargo run` / `cargo test` work as usual. The icon theme is a
separate formula — without it the app's named icons (`object-select-symbolic`,
`view-refresh-symbolic`) render as the broken-image glyph.

## Building on hosts with old GTK

If the host GTK is older than 4.14 (or libadwaita older than 1.5), build inside
an ubuntu:24.04 Podman container instead:

```sh
./scripts/cargo-in-container.sh build --release
```

`luna/ci.sh` does this automatically. Output goes to `target/container` and
never mixes with host builds.

## Rapid development (GTK)

Two terminals:

```sh
# Terminal A — Luna API (restarts on Rust save)
cd luna && make daemon-dev          # http://127.0.0.1:8090
# (or: make dev-daemon for a one-shot process without cargo-watch)

# Terminal B - Desktop app (watch + inspector + auto connect)
cd luna && make desktop-dev
```

What `make desktop-dev` does:

1. Checks Luna is up on `:8090`
2. Mints a fresh sign-in code for user `desktop`, signing in with the random per-workspace password in `luna/dev/dev-password`
3. Prefills the receiver's Advanced fields and **auto-connects** so you land on Backup
4. Runs `cargo watch -x run` — save a file under `desktop/src/` to rebuild/restart
5. Opens **GTK Inspector** (`GTK_DEBUG=interactive`)

Useful env vars:

| Variable | Default | Meaning |
|----------|---------|---------|
| `LUNA_DESKTOP_AUTO_LOGIN` | `1` | Set `0` to exercise the receiver screen |
| `LUNA_DESKTOP_URL` | _(empty)_ | Optional Luna address prefill (dev). No built-in default. |
| `LUNA_DESKTOP_CODE` | _(empty)_ | Optional code prefill (dev), also read from `LUNA_DESKTOP_TOKEN` |
| `LUNA_DESKTOP_DEV_USER` | `desktop` | User used to mint the code |
| `LUNA_DESKTOP_DEV_PASS` | random, per workspace | Password for that user (stored in `luna/dev/dev-password`) |
| `GTK_DEBUG` | `interactive` | Set empty to hide the inspector |

```sh
# Test the receiver screen without auto-connect
make desktop-dev-login
```

Latest code lives in `desktop/.dev/` (gitignored).

Or from `luna/desktop`:

```sh
cargo test
cargo run
cargo build --release
bash packaging/appimage/build.sh
```

## Soak / unit tests

```sh
cd desktop && cargo test
```

Fake Luna HTTP coverage includes code sign-in, token rotation, drive list, folder list, and mkdir.
Autostart writes an XDG `.desktop` file under `$XDG_CONFIG_HOME/autostart` (enabled by default on first run).
