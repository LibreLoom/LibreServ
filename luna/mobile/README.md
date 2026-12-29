# Luna Mobile (Android)

Media and contacts backup for Luna. Sign in with a **code** (scan the QR code
from Luna -> Settings -> Devices, or type the address and code under Advanced).
Photos and videos then back up in the background through Luna's resumable
chunked upload API, and contacts become one vCard snapshot in a private folder.

This app backs up media to your Luna. First-time Luna setup uses
the Ethernet cable and the address on the screen (or luna.local).

## Sign-in

The first-run sign-in screen is a receiver: tap **Scan QR code** and point the
camera at the code shown on Luna. To type the address and code instead, open
**Advanced**.

On your Luna in a browser, open Settings -> Devices, choose **Add a device**,
and tap **Show a code to scan with the Luna app**. Then scan it on the phone
and confirm. The code is
redeemed for an ordinary credential that rotates on first use and every 24
hours (or on app start after the one-hour minimum spacing).

## Photos, videos, and locations

Backups copy each photo and video exactly as it is on the phone, including
where it was taken. That needs the photo-location permission (it comes with the
photos-and-videos prompt); without it Android blanks the GPS location inside
each photo it hands over.

Android 14 and newer also offer **Allow limited access** on that prompt, which
hands over only the photos and videos someone picks. Luna backs up those and
nothing else, and says so in setup and on the Backup page, where **Allow all
photos and videos** asks Android again for the rest. New photos are not
included until that is allowed.

## Background backup

Android's battery saver pauses apps. That stops backups. After sign-in,
Luna asks Android to leave this app **Unrestricted** (Don't optimize). If that
prompt is dismissed, open **Settings -> This phone** and tap **Allow background
use** next to **Background use**.

The backup workers also run as short **foreground data-sync** jobs while they
copy, so Android does not kill the transfer.

When and where media saves (Wi-Fi, charging, drive, folder) is in Settings.

## Contacts backup

Contacts is its own feature with its own tab, folder, switches and worker.
It saves one `contacts.vcf` with photos, plus a small `contacts.json` sidecar,
to the folder you choose on Luna. Setup opens the folder picker directly and
never creates a folder you did not pick. A six-hourly check skips the export
when the phone's contact timestamps have not changed.

**Restore** finds `contacts.vcf` on Luna, reads the sidecar, and merges the
copy back into the phone: people already there are matched by phone number or
email and receive only the values they are missing. Nothing is overwritten or
deleted, so a restore can be run again after a stop.

The first-run wizard can set up media, contacts, or both. Either feature can
also be set up later from its own page.


## Rapid development

Needs Luna on `:8090` and an emulator/device on `adb`.

```sh
# Terminal A — Luna API (restarts on Rust save)
cd luna && make daemon-dev

# Terminal B — Android app (installDebug + relaunch on save)
cd luna && make mobile-dev
```

What `make mobile-dev` does:

1. Checks `adb` for an emulator or phone
2. Mints a fresh sign-in code for user `desktop`, signing in with the random per-workspace password in `luna/dev/dev-password`
3. `installDebug`, then opens `luna://pair`; tap **Connect** in the confirmation to sign in
4. Watches `app/src` — save a file to rebuild, reinstall, and relaunch

Useful env vars:

| Variable | Default | Meaning |
|----------|---------|---------|
| `LUNA_MOBILE_URL` | emulator `http://10.0.2.2:8090`, else LAN IP | Luna address **inside** the app |
| `LUNA_MOBILE_HOST_URL` | `http://127.0.0.1:8090` | Luna address used to mint the code on the host |
| `LUNA_MOBILE_REPAIR` | `0` | Set `1` (or `make mobile-dev-repair`) to force a fresh pair/sign-in |
| `LUNA_DESKTOP_DEV_USER` | `desktop` | User used to mint the code |
| `LUNA_DESKTOP_DEV_PASS` | random, per workspace | Password for that user (stored in `luna/dev/dev-password`) |

Latest code lives in `mobile/.dev/` (gitignored). Emulators reach the host as `10.0.2.2`. Physical phones need a LAN URL, e.g. `LUNA_MOBILE_URL=http://192.168.1.20:8090`.

## Build
```sh
export ANDROID_HOME=$HOME/Android/Sdk   # or edit local.properties
./gradlew testDebugUnitTest             # host JVM tests
./gradlew assembleDebug                 # app-debug.apk
```

## Release signing

Release APKs are signed with a keystore that lives **outside** this repo
(`*.jks`/`*.keystore` are gitignored). Generate it once:

```sh
keytool -genkeypair -v -keystore luna-release.jks -alias luna \
  -keyalg RSA -keysize 4096 -validity 36500
```

Keep the keystore and its passwords in the password manager plus one offline
backup. Whoever holds this key controls the app identity — a lost key means
installed copies can never update, a leaked key means anyone can ship updates
as Luna.

`assembleRelease` always produces an **unsigned** APK; the build never sees a
keystore or a password. `./release` signs it afterwards in a separate step:
`zipalign` and `apksigner` run in a container with no network and no Gradle,
with the keystore mounted read-only and the passwords on the container's
standard input. The store and key password are the release passphrase that
`./release` asks for in the terminal when a cut is about to sign; they are
never read from environment variables or saved. It then runs
`apksigner verify` and checks the certificate against
`keys/luna-android.cert.sha256`.

Gradle checks every plugin and dependency against
`gradle/verification-metadata.xml` (sha256). After changing a dependency or
plugin version, regenerate it and review the diff:

```sh
./gradlew --write-verification-metadata sha256 assembleRelease assembleDebug compileDebugUnitTestSources
```

## Distribution (F-Droid + direct APK)

Two channels, **different signatures** — a user must pick one; switching means
uninstalling first:

- **F-Droid** (primary): F-Droid builds from source at our git tags and signs
  with their key. Their update checker reads `versionCode` from
  `app/build.gradle.kts` at each `luna-android/v*` release tag and publishes a new
  build automatically whenever it increases. Metadata for the fdroiddata
  merge request lives in `fdroid/net.plainskill.luna.yml`; the store listing
  text lives in `fastlane/metadata/android/`.
- **Direct APK** on Forgejo releases: signed with our keystore (above).

Versioning rules:

- `versionCode` and `versionName` in `app/build.gradle.kts` are **plain
  literals on purpose** — F-Droid's update checker parses the file at each
  tag. Bump both before every release that ships the app (`versionCode` must
  strictly increase).
- `./release` warns if `versionCode` hasn't moved since the last `luna-android/v*`
  tag — that's the bump reminder.

Google Play is intentionally not used; Google's developer-verification
requirement (rolling out globally in 2027) is one reason the F-Droid +
direct-APK path was chosen.
