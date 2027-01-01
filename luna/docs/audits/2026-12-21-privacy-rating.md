# Luna privacy rating - 2026-12-21

**Overall: 3.5 / 5 - Good.**

Luna is private by architecture and by default against corporate data collection: it runs at home, has no ads or analytics, and Luna Connect is opt-in. The rating is held down by the physical-access boundary (plaintext drives and system disk, plus a local root shell) and by plaintext HTTP on the local network. Local private folders are access control, not encryption, and an Admin can bypass them by resetting a Member's password or adopting a removed person's folders. Offsite backup cryptography is unusually strong.

Reviewed source at commit `e07d88a45` on 2026-12-21. This is a source assessment, not a live-device audit, penetration test, packet capture, or certification. No test suite was run. Plans and design notes were counted only where the code implements them.

## Rating scale

| Score | Meaning |
| --- | --- |
| 5 | Exemplary: protective by default, with no material privacy gap found |
| 4 | Strong: solid protections, limited gaps or clearly bounded trade-offs |
| 3 | Mixed: real protections, but gaps a person must understand or manage |
| 2 | Weak: material gaps in the default setup |
| 1 | Poor: default exposure or surveillance |

## Scores

| Area | Score | Summary |
| --- | --- | --- |
| Data collection and tracking | 5 / 5 | No ads, telemetry, or analytics SDKs; no account or internet needed for local use; Connect is off until a device token is saved. |
| Privacy defaults and consent | 4 / 5 | Remote access falls back to loopback only while bound, offsite backup is opt-in and separately paid, and public links expire by default after 30 days. However, default drives are unencrypted and local network traffic is plain HTTP. |
| Data protection at rest | 2 / 5 | Default drives are exFAT, the system partition is unencrypted, and the local console has a root login. Encrypted drives are optional, require formatting, and have no idle auto-lock. |
| Network confidentiality | 2.5 / 5 | Remote access uses HTTPS through a Cloudflare tunnel and closes the LAN listener while bound, but local use is plain HTTP on every interface, and companion apps intentionally accept cleartext for local addresses. |
| Access control and account security | 3.5 / 5 | Strong grants, hashed device tokens, Argon2id passwords, session revocation, and rate limiting; but no MFA for Luna or Luna Connect customer accounts, and an Admin can take over a Member's private items. |
| Offsite backup confidentiality | 4.5 / 5 | End-to-end encryption with hybrid post-quantum key wrapping and signatures; private scopes are owner-only; recovery phrases never reach Luna or Connect. Connect and the storage backend still see metadata and account/billing data. |
| Transparency and user control | 3 / 5 | The code and internal design notes are unusually explicit, and users can delete backups, revoke tokens, and lock drives. No user-facing privacy notice was found in the repository, several threat models are not surfaced in the UI, and Connect account deletion is staff-only. |
| **Overall** | **3.5 / 5** | **Good. Strong against third-party collection; weak against device theft and untrusted LANs unless configured.** |

The overall score is a holistic judgment, not a strict average of the rows above.

## By threat

| Against whom | Rating | What protects the person, and what does not |
| --- | --- | --- |
| The vendor and analytics firms | 5 / 5 | No telemetry, ads, or crash reporting was found in the web, desktop, mobile, or Connect web clients. A local-only Luna does not contact Luna Connect. The limited outbound calls are listed below. |
| Other household users | 3.5 / 5 | Per-user grants and private folders work inside the app, but there is no second factor, and an Admin can reset a Member's password and sign in as them. |
| A cloud or network provider | 4 / 5 | Offsite backup contents are encrypted on Luna and opened with a recovery phrase in the browser. Connect, Backblaze B2, and Cloudflare still see account data, object sizes, counts, record names, and timing. |
| Someone holding the Luna or a drive | 1.5 / 5 default; up to about 3 / 5 with locked encrypted drives | The system disk is unencrypted and the console gives root with an empty password. Drive encryption is optional, requires formatting, and only protects a drive while its LUKS mapping is closed. Private folders are not encrypted. |

## What earns the rating

### Local-first, minimal collection

- Local use needs no Luna account with LibreLoom and no internet connection. The daemon, web UI, desktop app, and Android app are self-hosted; fonts and UI assets are served locally.
- No analytics, advertising, crash-reporting, or session-replay SDK was found in any client. The mobile app's description matches its build: no ads and no analytics.
- Luna Connect is off until `{data_dir}/device-token` exists. Without that file, the daemon does not poll Connect or start a tunnel (`crates/lunad/src/net/connect_auth.rs`, `is_connect_managed`). While an unmanaged Luna holds a saved device token it only polls the pairing-claim route; it does not open a tunnel.
- While bound to Connect (without the root `lan-override` file), the HTTP listener moves to `127.0.0.1` only, so LAN clients cannot connect and local addresses are hidden in the UI and console (`crates/lunad/src/net/listen.rs`, `net/addresses.rs`).
- Offsite backup is opt-in, paid separately, and scoped to folders or whole drives selected by the person. There is no automatic backup of the whole box.
- The web app's Content Security Policy restricts scripts, frames, fonts, and connections. Remote images are limited to OpenStreetMap tiles; frames are limited to YouTube no-cookie and Vimeo; Stripe sources are allowed only on public respond-link pages that include a payment form (`crates/lunad/src/system/staticweb.rs`).
- Email backup strips remote images and active content from saved mail HTML and makes loading remote images an explicit action (`mailbak/mime.rs`, `web/src/components/files/mailbak/views/MessageBody.jsx`). Mail sync goes directly to the person's mail provider over IMAP and never through Luna Connect.

### Strong app-level access control and credentials

- Household accounts use Argon2id password hashing with a consistent-time dummy hash for unknown usernames, 12-character minimum passwords with letter and number requirements, per-account and per-IP rate limits, CSRF and Origin checks, and 7-day signed session cookies with `HttpOnly` and `SameSite` attributes (`auth.rs`, `api/auth.rs`, `password.rs`).
- Device/access tokens are 256-bit random values stored only as BLAKE3 hashes, can be revoked or given an expiry, and keep a bounded usage log with client/origin labels (`api/device_tokens.rs`, `db.rs`). Changing a password or using "sign out everywhere" revokes sessions and device tokens.
- Passwords are checked against Have I Been Pwned using k-anonymity: only the first five hex characters of a SHA-1 hash leave the device, redirects are refused, the response is bounded, and if the service is unreachable the password is allowed with an explicit warning (`hibp.rs`).
- Path permissions are per-person and per-item (`Read`, `Write`, share bit, album and file grants). Private folders are hidden from other users and from the Admin UI, and are excluded from the public share surface, search, photos, and other people's views unless shared.
- Public links are bearer links with optional Argon2id passwords and optional expiry; new links default to 30 days. Guest sessions are scoped to the link, public routes reject internal and private names, and guest upload/read paths re-check confinement (`api/access.rs`, `api/access/*`).
- Luna Connect hashes sessions and device tokens at rest, uses bcrypt for customer passwords and a 12-character policy, rate-limits sign-in and registration, and seals provider credentials and device tokens with an at-rest key. Only Connect staff accounts support TOTP two-factor authentication (`connect/internal/auth`, `connect/internal/api/handlers/admin_auth.go`).

### Offsite backup cryptography

- Offsite packs are encrypted on Luna before upload. Pack bodies and indexes use AES-256-GCM; small sealed values (keys, trees, snapshot metadata) use XChaCha20-Poly1305. Key wrapping and signatures are hybrid post-quantum: X25519 + ML-KEM-768 for sealing and Ed25519 + ML-DSA-65 for signing (`crates/lunad/src/backup/offsite/crypto.rs`, `format.rs`).
- A 24-word recovery phrase is made in the browser from 256 bits of entropy. Keys are derived in the browser from that entropy and bound to the Luna id. The phrase never reaches Luna or Connect; losing it makes offsite backups unreadable, and there is no recovery escrow.
- Shared backups have per-backup keys, per-key-version sealed copies for each recipient, and signed recipient lists. Private backups are sealed to the owner's phrase-derived key alone; Connect has an opaque namespace derived from that public key and does not learn owner names or private layout before unlock (`docs/backups/ARCHIVE_MODEL.md`).
- Connect's share-link feature puts the token in the URL fragment (`/share#token`), which browsers do not send to the server; the web client sends it separately to the API. The browser verifies Luna's signatures over records and key copies before trusting them (`connect/web/src/lib/shareLinks.js`, `offsiteSource.js`).
- Connect's offsite storage backend sees only sealed packs and encrypted records. The Connect database does keep record names, sizes, counts, and timestamps, and the operations docs explicitly accept that Connect and the storage backend see this opaque metadata. Backups still depend on Connect, its account database, and its configured storage backend (Backblaze B2 or local disk).

### Companion apps

- Android stores the Luna access token in `EncryptedSharedPreferences` (AES-256-GCM master key, AES-256-SIV keys, AES-256-GCM values), disables Android backup (`allowBackup="false"`), restricts cleartext to local/LAN hosts, and asks only for media, contacts, notifications, background, and camera permissions needed for backup, contacts restore, and QR pairing.
- Desktop keeps its session token in the OS keychain when available, falling back to a mode-0600 `session.json`. It has no embedded browser and no analytics.
- Automatic update checks are narrow: `lunad` checks the signed feed hourly, and Windows Desktop checks it every 6 hours; Linux Desktop updates through Flatpak and Android through F-Droid or a sideloaded APK, with no in-app updater.

## What holds the rating back

### 1. Physical access reveals almost everything by default (High)

- Default drive formatting is exFAT with no encryption. LUKS2 encryption (AES-XTS, 512-bit key, Argon2id) is optional, requires erasing the drive through the format flow, and is unlocked only while its mapper is open. There is no idle auto-lock. Encrypted drives are locked after boot and after power loss, but a daemon-only restart can leave a mapping open (`docs/drive-format/plan.md`, `api/drive_crypt.rs`).
- The system partition that holds `/var/lib/luna` is not encrypted. It contains `luna.db` (Argon2 hashes, raw share-link tokens, session metadata, device-token usage), `jwt_secret`, `master_key`, `device-token`, `connect-credential`, offsite backup keys, `offsite-signing-seed`, and `mail-credentials/`. Those files are mode 0600/0700, which protects them from other OS users, not from someone with physical access.
- The OS image leaves `root` with an empty password on the tty1 recovery console and prints "Local shell: type root, press Enter at password." The console owns tty1, so anyone with a keyboard can obtain a root shell. USB recovery can also reset an Admin password with physical access (`os/lib/build-rootfs.d/03.frag`, `system/console.rs`, `system/recovery.rs`).
- Private folders are **access control, not encryption**. On disk only the private item's own segment is replaced by `.luna-<uuid>-<id>`; names and contents below it stay plaintext, and the drive database `private_items` table holds the real path and owner (`private.rs`). A private folder on an unencrypted drive is readable by anyone who can mount the drive.
- Email backups (`.lunamailbak`) are plaintext SQLite databases on the drive; the design says the mail "is not separately encrypted; it relies on the drive's permissions and whatever encryption the drive provides". Their saved password or Microsoft refresh token is a plaintext JSON file at mode 0600 under `mail-credentials/`, not sealed with the master key (`docs/email-backup/DESIGN.md`, `secrets.rs`).
- Drive backups store `current/` as plain files readable on any computer unless the target drive is encrypted. Offsite backups are encrypted; drive copies are not.

### 2. Local network traffic is plain HTTP (High)

- By default `lunad` binds `0.0.0.0` and serves HTTP only. The login password, `luna_session` and `luna_csrf` cookies, access tokens, WebDAV Basic credentials, share-link traffic, and file contents can be read or altered by someone on the same network path (for example a compromised IoT device, hostile guest network, or ARP spoofing). Cookies get `Secure` only when the request is HTTPS (`auth.rs`, `net/listen.rs`).
- The mobile and desktop apps deliberately allow cleartext HTTP for RFC1918, link-local, `.local`, `.lan`, and `.home` addresses (`mobile/app/src/main/res/xml/network_security_config.xml`, `PrivateLan.kt`, `desktop/src/luna_url.rs`). Public addresses are upgraded to HTTPS.
- The product has no built-in LAN TLS or certificate pinning. Connect makes remote access HTTPS through Cloudflare, and while bound closes the LAN listener, which mitigates the issue on a Connect-only Luna. A LAN-only or LAN-using Luna stays plain HTTP.
- Avahi remains enabled so `luna.local` resolves, advertising the box name and interface addresses on the LAN (the old SSH mDNS service files are removed). Update checks add a predictable hourly HTTP request to the project feed host (`gt.plainskill.net`), and the OS syncs time from `pool.ntp.org` and falls back to public DNS (`1.1.1.1`, `9.9.9.9`) when DHCP provides none.

### 3. "Private" items do not protect against an Admin (Medium-High)

- The UI tells Members and Admins that an Admin cannot open other people's private items (`UsersCategory.jsx`), and private items are hidden from the Admin's file browser and API. But the Admin user API lets an Admin set a new password for any user without their current password; the password is hashed and saved, sessions and device tokens are revoked, and the Admin knows the new password and can sign in as that user to read their private items (`api/users.rs`, `EditUserModal.jsx`).
- An Admin can also remove a Member; the removed user's private folders become "orphans" that an Admin can hand to any remaining user on the Luna, including themselves (`api/users.rs`, `private::give_orphan`). A drive moved from another Luna has ownerless private folders that an Admin can adopt.
- Local private folders therefore protect against other Members, not against an Admin who is willing to take over the account. Private **offsite** backups are different: their keys are sealed to the owner's recovery phrase, so an Admin cannot open them without the phrase.
- The in-product statements that an Admin cannot see private items should either exclude account-recovery paths explicitly or the design needs a stronger boundary (for example requiring the owner's recovery phrase or re-authentication before private items unlock).

### 4. Plaintext tokens and sensitive local browser data (Low-Medium)

- `access_links.token` stores the raw public share-link token in `luna.db` so the owner can re-copy the URL; only lookups use the BLAKE3 hash. Someone who obtains the database or a backup of it can use live links until they expire. New links default to 30 days, but "Never expires" is an option and is stored with the same exposure (`db.rs`, `api/access/access_admin.rs`). No password is leaked because link passwords are Argon2id-hashed.
- Connect staff can reveal a Luna's device token after a password step-up, by design; backup contents are still encrypted. The Connect admin console can delete a customer account and its backups, but there is no self-service account deletion in the Connect web UI (`connect/web/src/pages/AdminAccountsPage.jsx`, `connect/internal/api/server.go`).
- On shared computers, the web apps keep non-secret convenience data in `localStorage`: recent items, saved filters, display preferences, form drafts, and recent link URLs. Form drafts are never sent to Luna until submitted, but they are not encrypted at rest and remain visible to the next browser user on that profile.

### 5. No MFA for household or Connect customer accounts (Medium)

- Luna users and Luna Connect customer accounts have passwords only. TOTP two-factor authentication exists only for Luna Connect staff accounts (`connect/internal/api/handlers/admin_auth.go`). A stolen household password, a sniffed LAN session, or a reused Connect password gives full account access until the password is changed or sessions are revoked.
- Password policy is reasonable (12+ characters, letter and number, breach check) and rate limits are present, but they do not replace a second factor, especially for an Admin who can manage all drives and users.

### 6. Feature-driven external requests leak some context (Medium)

These are not telemetry and are narrow, but they are not visible in one user-facing network notice or individually disableable in the UI:

- **Updates:** `lunad` requests `https://gt.plainskill.net/LibreLoom/LibreServ/raw/branch/feeds/luna/<channel>.json` and its `.pq` signature hourly; Windows Desktop does the same for `luna-desktop` every 6 hours. The feed host sees the source IP and timing. A custom feed address can be configured. The OS image also talks to NTP and DNS as described above.
- **Have I Been Pwned:** on account creation or password change, a five-character SHA-1 hash prefix is sent to `api.pwnedpasswords.com` when internet is available. The service sees the prefix and source IP, not the password.
- **Connect:** a bound Luna polls Connect every 5 minutes and refreshes its credential; a paired OpenStreetMap public-IP fallback queries `api64.ipify.org` and `icanhazip.com` only if Connect's status did not include the WAN IP. Connect records the Luna's last public IP and request IPs for rate limiting. Missing `cloudflared` is downloaded from GitHub releases when Connect needs a tunnel and the OS image lacks the helper.
- **Photos maps:** the Places view, photo info panel, and geozone filter load map tiles from `{s}.tile.openstreetmap.org`. Viewing a map reveals approximate viewed places, IP, and browser origin to the OpenStreetMap tile servers. The CSP allows only this remote image host.
- **Form media and payments:** forms can embed YouTube (via `youtube-nocookie.com`) or Vimeo players, which contact those services when the form is viewed. Payment questions load `https://js.stripe.com/v3` and Stripe APIs; Stripe sees payment metadata and card data, while Luna stores its own payment records (intent id, amount, currency, status, and the response it belongs to).
- **Email backup:** provider detection queries DNS MX/SRV records and `https://autoconfig.<domain>/mail/config-v1.1.xml`; IMAP sync and Microsoft OAuth go directly to the mail provider. Microsoft sign-in sends the person to `microsoft.com/devicelogin`.
- **Luna Connect website and cloud:** the customer web app loads local fonts/assets, uses Stripe Checkout/Link for payment, sends transactional mail through Nightmail, and is served through Cloudflare. Its CSP allows Cloudflare Web Analytics (`static.cloudflareinsights.com` and `cloudflareinsights.com`), though no analytics script is present in the Connect source; whether the beacon is injected depends on the Cloudflare zone. The Connect server also uses Cloudflare for DNS/tunnels and optionally Backblaze B2 for object storage.

### 7. Offsite metadata is visible to Connect and the storage backend (Medium)

- Luna encrypts file contents, trees, snapshot metadata, and key copies before upload. It does not hide everything. Connect's database and the object store see the account, Luna id, device/token metadata, object and record names, sizes, counts, upload/download timing, and server request IPs. Administrative screens show stored totals and backup status, and private-scope isolation hides names/layout but not the existence of opaque objects.
- Connect stores the customer's email address, bcrypt password hash, verified state, session hashes, device entries, Luna names/addresses, Stripe customer and subscription ids, billing status, storage samples, and the provider credentials needed to operate the service. Staff can reveal a device token after a password step-up. Cloudflare sees remote tunnel traffic and terminates TLS at its edge; Stripe/Link handles card data; Nightmail handles transactional email.
- Deleted offsite objects wait in a 7-day safety queue before physical removal; turning off payment schedules a 30-day backup purge with warning emails; account deletion is done from the staff admin console and also removes backups. These behaviors are documented internally in `docs/backups/ARCHIVE_MODEL.md` and `connect/internal/api/handlers/retention.go`, but are not collected in one user-facing privacy explanation.
- No standalone user-facing privacy notice or policy was found in this repository. The quick-start leaflet's statement that remote access and offsite backup stay off until Connect is linked is accurate.

## Recommended changes, in order

1. **Protect the physical boundary.** Put the system data partition or at least the secret store under at-rest encryption, require a console password (or remove the root shell from the normal tty1 console), and stop keeping saved mail credentials in plaintext JSON even though they are 0600. Consider encrypting private-item contents (or at minimum renaming descendants and documenting that private folders are access control only). Offer an auto-lock option for encrypted drives.
2. **Fix LAN transport privacy.** Add optional HTTPS for `luna.local` with certificate pinning in the mobile/desktop apps, or at least make enabling local TLS a first-class setup step and warn clearly when cleartext HTTP is in use. If cleartext stays, document the LAN threat model in the product and quick-start.
3. **Close the Admin bypass of private items.** Either require the owner's recovery phrase or a separate private-item unlock for private folders, or state plainly in the UI that an Admin can reset a Member's password and adopt a removed user's private folders. Update the "Admin cannot open other people's private items" copy to match the recovery paths.
4. **Add a second factor.** Support passkeys/WebAuthn or TOTP for Luna Admins (and ideally all users) and for Luna Connect customer accounts. Require step-up for destructive offsite actions as today, and consider it for private-item recovery.
5. **Publish a user-facing privacy notice and network disclosure.** Explain in one place what stays on Luna, what Connect sees, what the storage backend sees, retention and deletion, physical/LAN assumptions, and every external request (with toggles where practical). Add self-service Connect account export/deletion.
6. **Harden tokens and metadata.** Keep share-link tokens hash-only with a show-once flow (or re-copy via a re-mint action), make the "Never expires" option less prominent, and consider padding/aggregating offsite object sizes and timestamps if Connect/B2 metadata is in the threat model.
7. **Make third-party UI contacts opt-in.** Load OpenStreetMap tiles, YouTube/Vimeo embeds, and Stripe.js only after explicit user action where the feature can still work without them, and consider a local/opted-out map placeholder.

## Method and limits

Reviewed: `luna/crates/lunad`, `luna/crates/luna-core`, `luna/web`, `luna/desktop`, `luna/mobile`, `luna/os`, `luna/quick-start`, `luna/connect` (Go service and web app), and the relevant Luna design/audit documents.

Not reviewed live: no physical Luna, router, phone, or browser network trace; no Connect production configuration, Cloudflare zone settings, Stripe/B2 dashboard, or live payment; no test run (per the repository's test-run policy). Deployment-specific providers and Cloudflare analytics injection may differ from the repository defaults. Line references in this document are to code paths and symbols at the reviewed commit; later changes may shift them.
