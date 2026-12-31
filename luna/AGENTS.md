# AGENTS.md - luna

Luna is the file-box product: `lunad` (Rust daemon) + web UI + desktop/mobile
companion apps + its own OS image + Luna Connect cloud companion. Global rules
(plain language, design system, frontend conventions, git/forge rules) live in
the repo-root `AGENTS.md` — they apply here too.

## Layout

```
luna/
├── crates/
│   ├── lunad/            # the daemon — src/ is grouped by domain:
│   │                     #   api/ HTTP handlers; drives/ detect->mount->health;
│   │                     #   files/ index+WebDAV+uploads; gallery/ photos;
│   │                     #   office/ EuroOffice; net/ network+connect client;
│   │                     #   backup/ offsite+drive; system/ updates+recovery;
│   │                     #   top-level: auth, db, jobs, config plumbing
│   └── luna-core/        # shared lib (drive/path/scan/marker)
├── web/                  # Luna web UI — React/Vite (dev port 3001)
├── desktop/              # companion app — Rust + GTK 4/libadwaita
│   └── packaging/        # flatpak (ship), appimage (demo/CI), windows (NSIS),
│                         # macos/build.sh (.app + .dmg; runs on a Mac only —
│                         # GTK needs the macOS SDK; not part of CI)
├── mobile/               # companion app — native Android (Kotlin/Gradle)
│   ├── fdroid/           # fdroiddata metadata draft for F-Droid submission
│   └── fastlane/         # store listing text (F-Droid reads this)
├── connect/              # Luna Connect cloud companion (independent Go 1.27
│                         # module). Host: connect.luna.libreloom.org.
│                         # Device names: *.luna.servers.libreloom.org.
│                         # Stripe $8/TB/month backups.
├── quick-start/          # printable quick-start leaflet (React/Vite) — two guides per US Letter
│                         # sheet, one device token each; see quick-start/README.md
├── os/                   # Alpine OS: rootfs build, A/B updates, factory ISO
├── scripts/              # dev helpers; mocks/ holds the mock-connect/mock-drive cluster
├── docs/                 # eurooffice guide, THIRD_PARTY license, HW qualification
├── ci.sh                 # luna CI (invoked by ./ci -profile luna)
└── Makefile              # dev entry points (daemon-dev, desktop-dev, mobile-dev…)
```

## Build & Run

- `make daemon-dev` — lunad on :8090, restarts on save (cargo-watch)
- `make companion-dev` — prints the three-terminal recipe (daemon + desktop + mobile)
- `make desktop-dev` — GTK app, cargo-watch + auto sign-in
- `make mobile-dev` — Android `installDebug` + relaunch on save (needs `adb`)
- `make eurooffice` — extracts the EuroOffice pack into `luna/dev/` (see `docs/eurooffice.md`)

### Verification

- Run `./ci run -p luna` from the repo root; it runs `luna/ci.sh` across the daemon, OS scripts, desktop, mobile, and web.
- Run permission-based read-only-drive tests as a non-root user. Root bypasses the Unix permission restrictions those tests use.

### Luna Connect web (`connect/web`)

`connect/web` is **not** on `@libreloom/ui`. It keeps its own shadcn base
(`src/components/ui/`) on purpose — do not migrate it or restyle it to match
`luna/web`. It still shares the repo tooling: `npm run scan:colors` (script lives
in `shared/ui/scripts/`), `npm run typecheck`, and the FreeMono fonts in
`shared/ui/fonts/` (served by `shared/ui/vite/sharedFonts.js`).

### Luna Connect
```bash
cd luna/connect
cp configs/luna-connect.yaml.example configs/luna-connect.yaml
make test
make build   # -> bin/luna-connect
```
Env prefix: `LUNACONNECT_`. Admin -> Connections stores Stripe, Nightmail, B2, and
Cloudflare (tunnel + DNS) in `service_providers`; yaml/env is the fallback when
no enabled DB provider exists (same overlay pattern as Stripe). Deploy scripts
live in `connect/deploy/` — note `deploy.sh` resolves repo root three levels up.

## Mobile release & distribution

- **Channels:** F-Droid (primary, they build+sign from `luna-android/v*` tags) and a
  self-signed APK on Forgejo releases. Two signatures — users can't switch
  channels without reinstalling.
- **Signing:** `assembleRelease` always builds an unsigned APK, which is what
  F-Droid needs; `./release` signs it afterwards in a separate offline container
  with the release passphrase (asked at the cut, never saved) and verifies the
  certificate against `keys/luna-android.cert.sha256`.
- **Versioning:** `versionCode`/`versionName` are plain literals — F-Droid's
  checker parses them at each `luna-android/v*` tag. Bump `versionCode` for every
  release that ships the app; `./release` warns when it hasn't moved.
- Details: `mobile/README.md`.

## Motion in the web UI

Motion explains a change; it never decorates an arrival. The full contract,
token table and surface map are in `docs/motion/plan.md`; every recipe lives in
`shared/ui/motion/motion.css`.

1. **First paint is still.** Whatever is on the page when it opens (header, cards, rows, grids, route shells) never animates in. `Card` does not pop in by default; `late` is opt-in.
2. **Everything after that animates.**
   - Content that arrives late (results, async cards, notices) fades in quickly with `m-late`.
   - Anything that grows, shrinks, appears, disappears or moves uses `m-expand`, `m-slide`, `m-resize-x/y` or `useFlipList`; nothing snaps.
   - Interactive surfaces (modals, menus, tooltips, toasts, sheets) use `m-dialog`, `m-menu`, `m-tooltip`, `m-toast` or `m-sheet` with `data-state` and `usePresence`.
   - Motion follows M3 Expressive springs: spatial fast 350ms (press, switch, segmented indicator, menu, toast, and a page that follows its multiselector), spatial default 500ms (dialogs, sheets, resizes, panels, page changes), spatial slow 650ms (full-screen and large containers), with effects fast 150ms and default 200ms for fades. Only plain decoration (greetings, pigeons) and the theme fade may run longer.
3. **Use the vocabulary, not a new animation.** A surface asks for a recipe. It never writes a keyframe, a raw millisecond value, `transition-*`, `duration-*`, `ease-*`, `animate-*`, `motion-safe:` or `will-change`. `npm run scan:motion` (in the CI static checks) rejects the old tokens.
4. **Motion is a tool, not decoration.** Hover never moves, resizes or transitions an element: hover colour changes are instant. Press shrinks it in place on the Expressive fast spatial spring (it squishes slightly). Direct manipulation (switch, segment, drag, swipe) and movement (surfaces, resizes, panels, pages) use the Expressive spatial springs; colour and opacity use the effects springs. A page switched by a multiselector uses `SlidePages` on fast spatial and its 350ms, fully opaque; a page opened from a sidebar or list fades. Box shadows are banned: use a border or a ring. Progress keeps the legacy curves; the theme fade uses the effects-slow spring over Luna's slow 1.5s palette timing.
5. **Motion is opt-out.** `prefers-reduced-motion` and Settings -> Appearance -> Animations (which writes `data-motion="off"` on `<html>`) make every recipe instant in `motion.css`; JS paths call `motionIsInstant()` (with `useMotionInstant()` for React state), and the Motion-library chunks sync `MotionGlobalConfig.instantAnimations` from `lib/motionRuntime.js`. The `Motion` library stays only for the three surfaces that need layout or gesture choreography (slide pages, file ops, forms).

## Key Notes

- **Memory budget:** Luna must work on 512 MB of RAM and be fully functional on 1 GB of RAM. Every daemon feature and background job has to stay within that budget: skip or defer optional work instead of exhausting memory, and keep the 512 MB / 1 GB targets in mind when designing or testing changes.
- **Forms answers follow Read.** Reading answers — the Responses list, totals, CSV export, usage, and the SQLite download/editor — needs `CAP_VIEW`. Deleting, clearing, saving and schema edits need `CAP_EDIT`. Read means read the answers; `CAP_EDIT` gates changing them. Respond links never expose answers. That is decided — do not re-ask or "fix" it.
- **Email backup:** a `.lunamailbak` file is one SQLite database per mail account (daemon `crates/lunad/src/mailbak/`, web `components/files/mailbak/`, API `/api/v1/mailbak/`), written with `journal_mode=DELETE` in short batches so no `-wal`/`-shm` sidecars appear and a plain copy is a whole backup; the schema version is `PRAGMA user_version`. Its registry row is the `mailbaks` table in each drive's microdb (`drives/drive_db.rs`), not `luna.db`, so a disk moved to another Luna brings its backups. The password or Microsoft refresh token sits in `{data_dir}/mail-credentials/<file id>` (mode `0600`), never in the file, so a moved or restored file opens signed out with a sign-in alert while its saved mail stays readable. Sync goes straight to the provider over IMAP, never through Luna Connect, and never deletes locally: removals are staged and committed by the editor's Save.
- **No terminal for users:** a Luna has no shell anyone is meant to use. Everything happens in the web UI and companion apps. Only modders, and occasionally support, touch a shell, so never write UI, errors, or user docs that send someone there.
- **Setup is Ethernet-only** — Luna has no setup AP. Never tell users to finish setup on an HDMI/on-device screen — Luna setup is browser-only.
- **Luna Connect opt-in:** Connect is **off by default**. `{data_dir}/device-token` holds the 20-character Crockford **device token** with mode `0600`; without it Luna never contacts Connect. The token identifies the device, pairs it to an account, and proves an off-LAN first-Admin setup. It survives pairing, unbind, and factory reset, is never rotated or re-minted (only Connect staff and the DIY $1 flow mint tokens), and is never the ongoing credential. While unbound, Luna polls `POST /api/v1/devices/pair/claim` with it; it does not start a tunnel or treat the token as local login proof. Set, replace, or (after the Admin's password step-up) show it in the Device token section's Advanced area; the HDMI status screen also shows it while Luna is not bound to Luna Connect (Connect ignores it while bound). Connect keeps a sealed copy; the account owner reveals it on the Connect Lunas page after email confirmation, and staff reveal it in the admin console one token at a time after a password step-up. The `device-uid`, `pairing-code`, `setup-token`, and `first_user_secret` files are removed. Design: `docs/connect-auth/DESIGN.md`.
- **Luna Connect authentication:** A verified Connect account starts pairing with `POST /api/v1/devices/pair` and polls the returned pairing ID. Luna's successful claim stores the hidden rolling credential in `{data_dir}/connect-credential` (`0600`) and marks Connect bound. Bound Luna uses that credential as Bearer auth for status, domain, storage, and other device routes, refreshes it every five minutes and after reconnect through `POST /api/v1/token/refresh`, and never displays it. Refreshing invalidates the old credential on normal routes, with a 60-second overlap only on refresh; unbind and revocation invalidate it immediately. A linked Luna can have pairing reopened from the Connect Lunas page after an email confirmation: the account link, name, address, tunnel, and local port are kept, the old credential stops working, and a ten-minute window opens for a provisioned Luna to claim on its own. `connect.json` holds hostname, tunnel, and bound-state configuration. Luna cannot unbind or disconnect itself; unbinding happens only on the Luna Connect website. The auto-pair gate is deliberate: a saved device token alone writes the `connect-managed` marker and makes the Luna managed, which is what lets a freshly provisioned Luna claim its first pairing window, and it does not have to have held a bearer before. A Luna with no device token never contacts Connect. **LAN lockdown is the listener, not a 403:** while bound (and without `{data_dir}/lan-override`) lunad binds loopback only, because the tunnel's ingress is `127.0.0.1`; the web UI and HDMI status screen hide local addresses under the same condition.
- **First-Admin setup:** Setup is Ethernet-only and browser-only. LAN first registration stays open under the existing Host, Origin, and client-IP checks (loopback/private/link-local/ULA client IPs; `luna.local` / `.local` hostnames also hint LAN — `is_lan_request` in `crates/lunad/src/api/auth.rs`, UI hints only). Forwarding headers (`CF-Connecting-IP` / `X-Real-IP` / `X-Forwarded-For`) are honored **only from a loopback peer** — `client_ip` in `crates/lunad/src/api/auth.rs`. **Off-LAN first registration requires the full device token**, which Luna compares locally (case-insensitive, grouping ignored) with `{data_dir}/device-token`; a missing or wrong token is refused in plain language and never fails open. Connect's onboarding links to `/setup#token=<token>` to prefill it (URL fragment, never the query string). There is no setup grant and no separate setup key, and the rolling credential is not accepted as first-Admin proof.
- **Luna Connect settings:** Settings -> Luna Connect always shows for everyone; it holds pairing, the address, offsite backups, and the recovery phrase card. Offsite backups are managed from Home -> See all backups. The **device token** is set or replaced only in Settings -> About -> Advanced -> **Device token**, never in Luna Connect. There is no separate Offsite backup entry and it is not Admin-only. Factory reset keeps the rolling credential, `connect.json`, the device token, and the connect-managed marker, and starts a new offsite identity by wiping the database tables and offsite key files, so the Luna comes back already linked. Changing or removing the device token makes no Connect request: it deletes the rolling credential, clears the bound and remote fields, saves the state as unbound, and stops the tunnel. The account still lists the Luna until someone unbinds it on the website. The user-facing term is **device token**, not setup code, device code, Device ID, or Verification code.
- **Update signing:** lunad verifies the signed release feed (`infra/ci-source/internal/feed/README.md`) with the ML-DSA-65 + SLH-DSA-SHA2-256s key embedded at build time (`include_str!` -> `keys/luna-feed.pub` at repo root); Settings can override the feed address and keys. The `keys/` directory path is load-bearing — do not move it.
