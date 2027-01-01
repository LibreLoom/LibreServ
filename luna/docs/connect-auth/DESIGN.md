# Luna Connect device authentication

This is the implementation contract for Luna Connect device identity and authentication. It replaces the Device ID plus six-hex Verification code pair with a single **device token**, and keeps the rolling device credential for everything after pairing.

The first redesign (commit `1c76679e`) split the old token into a public Device ID and a short reusable code. That made pairing weak (six hex characters, reversibly stored at Connect), added a dead-end "Not available" state, and needed a separate one-time setup grant for off-LAN setup. This revision goes back to one token, keeps the rolling credential, and removes the extra machinery.

Backup formats, backup keys, retention, and offsite archive behavior are out of scope.

## Decisions

- The **device token** is 20 random Crockford-base32 characters (about 100 bits), displayed in groups of four (`7K4M-2Q9X-R8N3-6T5W-1PZH`) and stored and compared ungrouped, uppercase, case-insensitive, with lookalike letters normalized.
- The device token does three jobs. It **identifies** the device to Connect, it **pairs** the device to an account, and it **proves** whoever is at an off-LAN setup page holds this Luna's token.
- The device token is **never** the ongoing credential. After pairing, Luna authenticates with the rolling `auth_token`.
- Tokens are **minted only** by Connect staff (admin console, singly or in bulk) and by the DIY flow after its $1 card check. Nothing else mints, rotates, or replaces a token. A lost token is shown again to the account owner after email step-up, or to support after their staff password step-up; minting a new one is the fallback for a row saved before Connect kept a sealed copy.
- Connect stores a **hash** for lookup and comparison plus a **sealed copy** encrypted with the at-rest key. The token is displayed when it is minted and can be shown again only after the account owner confirms the browser by email or staff re-enter their password (step-up).
- Pairing may happen any number of times. The token is accepted only while the device is `unbound` or has an active `pairing` attempt, and is ignored while `bound`.
- Pairing requires a verified Connect account and a running Luna. The first valid claim wins and closes pairing.
- An account may **reopen** pairing for a Luna that is still linked, after email step-up. Reopening keeps the account link, name, address, tunnel, and port, invalidates the current credential, and opens the same ten-minute window. A Connect-managed Luna claims it automatically.
- A reopened window that lapses or is cancelled leaves the Luna linked and keeps its details; it only needs a new window.
- The ongoing device credential (`auth_token`) is 32 random bytes encoded as unpadded base64url. It is never displayed to a user.
- The auth token does not expire with time. Luna refreshes it every five minutes when possible and immediately after reconnect.
- Refresh invalidates the old token. Connect may accept the previous token for 60 seconds on the refresh endpoint only, to tolerate a lost response.
- Unbind, reopen, and explicit revocation invalidate the auth token immediately.
- The device token survives credential refresh, unbind, reopen, and factory reset; the Connect device row survives unbind. Factory reset clears the local offsite identity, backup tables, and offsite key files, so backups after a reset start as a new identity on the account.
- Off-LAN first-Admin setup requires the full device token, **checked by Luna against its own file**. Connect is not asked, and no separate setup grant or setup key exists.
- An Admin may **replace or remove** the saved device token in Settings -> About -> Advanced -> Device token, in any Connect state. Both are local-only and make no Connect request: they delete the rolling credential, clear the bound and remote fields, save the state as unbound, and stop the tunnel. Connect still lists the Luna until it is unbound on the website, and the managed marker stays, so a provisioned Luna with a new token may claim an opened pairing window.
- An Admin may **show** the saved token in that same section after re-entering their Luna password. The HDMI status screen also shows it while Luna is not bound, because physical access to the console already proves ownership; while bound, Connect ignores the token (Luna uses the rolling credential), so the screen hides it. Any other read of a full token is a step-up action.
- Physical access to a Luna is ownership. The token is not rotated on resale or handover.
- An account may hold up to 25 active Lunas (linked or pairing). Past, unlinked Lunas stay listed for downloads and do not count toward the cap.
- The old permanent-token authentication path stays removed.

## Connect device states

| State | Meaning | Device token | Auth token |
| --- | --- | --- | --- |
| `unbound` | No account owns the device | Accepted | None |
| `pairing` | A verified account started pairing, or reopened it for a linked Luna, and Luna has not claimed it | Accepted for the active attempt | None |
| `bound` | Account linked and Luna authenticated | Ignored | Valid |
| `revoked` | Emergency invalidation | Rejected | Invalid |

Transitions:

```text
unbound -- account starts pairing with a valid token --> pairing
pairing -- Luna claims pairing online --> bound
pairing -- fresh attempt lapses or is cancelled --> unbound
pairing -- reopened window lapses or is cancelled --> bound (no credential; another window needed)

bound -- refresh --> bound (auth token replaced)
bound -- email-stepped-up reopen --> pairing (link and details kept, credential invalidated)
bound -- unbind --> unbound (auth token revoked)
bound -- revoke --> revoked (auth token invalidated)
revoked -- email-stepped-up account disconnect --> unbound
revoked -- email-stepped-up account recovery --> pairing
```

Only one pairing attempt may exist per device. Starting another attempt replaces an expired attempt but must not displace a live attempt for another account.

## Connect API contract

Account-authenticated routes use the existing Connect session cookie, verified-email requirement, Origin check, and CSRF protection.

Customer accounts are passwordless. `POST /api/v1/account/register` takes only an email address and answers `{ "ok": true }` whether or not the address is new; it emails a verification link to a new account or a sign-in link to an existing one, and the link signs the browser in. `POST /api/v1/account/login` takes an email address and emails a one-time sign-in link; it answers `{ "ok": true }` whether or not an account exists, and the link signs in and verifies the account. Registration never starts a session, so a pre-registered address cannot leave a session behind for the real owner's verification to activate. `POST /api/v1/account/verify-email` consumes any emailed token. There is no `check-email` route, password field, password reset, or breach check for customer accounts. Sensitive actions require a recent browser step-up: `POST /api/v1/account/step-up` emails a link bound to this session, and `POST /api/v1/account/verify-email` with that token opens a 30-minute step-up window. Deleting offsite copies (including through turning off payment or disconnecting a Luna) requires it too.

### Start pairing

`POST /api/v1/devices/pair`

```json
{ "device_token": "7K4M-2Q9X-R8N3-6T5W-1PZH" }
```

Returns:

```json
{ "pairing_id": "..." }
```

Creates a ten-minute pending pairing attempt. Errors are generic and must not reveal whether a token exists.

### Poll pairing as the account

`GET /api/v1/devices/pair/{pairing_id}`

Returns `{ "status": "waiting" }`, `{ "status": "bound", "device_id": "..." }`, `{ "status": "unbound" }`, or `{ "status": "expired" }`.

- `waiting`: the window is open and no Luna has claimed it.
- `bound`: the claim succeeded; `device_id` is the paired Luna.
- `unbound`: a first-time window closed without a claim. The attempt is gone and a new start is needed.
- `expired`: a reopened window closed without a claim. The Luna is still linked and keeps its name, address, tunnel, and port. The attempt keeps answering `expired` until the account opens a new window.

The account device list (`GET /api/v1/account/devices`) reports `pairing_id` for each Luna with a live window (`""` when there is none) and `pairing_reopen`, which says whether that window was a reopen, so the page can cancel a reopened window without unlinking the Luna.

### Claim pairing as Luna

`POST /api/v1/devices/pair/claim`

```json
{ "device_token": "7K4M-2Q9X-R8N3-6T5W-1PZH" }
```

Verifies the active attempt and atomically binds the device. A valid token with no active pairing attempt returns the same generic 404 as an invalid token, but does not consume a failure attempt; unbound Luna polls here every ten seconds. An invalid token does consume failure attempts.

Returns:

```json
{
  "auth_token": "...",
  "device_id": "...",
  "refresh_after_seconds": 300
}
```

### Refresh the rolling credential

`POST /api/v1/token/refresh`

Authorization: `Bearer <auth_token>`

Returns a new `auth_token`. The current token never expires. The previous token is accepted only here for 60 seconds after replacement.

### Existing device routes

`GET /api/v1/status`, `POST /api/v1/domain`, `POST /api/v1/unregister`, signing-public registration, and all `/api/v1/storage/*` routes use `Authorization: Bearer <auth_token>`.

Credential failures use distinct machine codes:

- Invalid or unknown token: `401`.
- Previously valid token after unbind: `403` with `code: "device_unbound"`.
- Previously valid token after revocation: `403` with `code: "device_revoked"`.

User-facing messages remain generic. Luna uses `device_unbound` to stop the tunnel and return to unbound, and `device_revoked` to enter the recovery-required state.

### Unbind and revoke

Unbinding happens only from the Connect account: the unbind route atomically sets the device to `unbound`, clears its account link and remote fields, and invalidates the auth token. Luna has no unbind route. Unbind retains the device token.

Account revoke sets the device to `revoked` and invalidates the auth token. Account recovery, with email step-up, moves `revoked` to `pairing`; Luna then claims it with its device token.

### Reopen pairing

`POST /api/v1/devices/{device_id}/reopen-pairing`

Requires email step-up like recovery; no request body is needed. It keeps the account link, name, subdomain, tunnel, and local port, invalidates the current credential immediately, and opens a ten-minute window marked as a reopen. The old credential fails as an invalid credential (`401`, no machine code), not as `device_unbound` or `device_revoked`, so Luna does not treat it as an unbind. Luna claims the window with its device token and a Connect-managed Luna does so automatically. A device with no saved device token cannot be reopened, because no Luna could claim the window. Only a Luna that is already linked (`bound`) or is already inside a reopened window (`pairing` with a reopen marker, which a second reopen refreshes, whether it is still running or has lapsed) qualifies; a first-time onboarding pairing (`pairing` without a reopen marker, or `pairing` with no window row) is refused with `409` and its original window is not replaced.

## Minting

A token is created in exactly two places:

- **Staff:** the admin console mints unbound tokens, singly or in bulk, optionally against an order reference and kind. Each token is returned for the `TOKENS` magazine or quick-start print, and staff can show it again later with their password.
- **DIY:** after the one-time $1 card check, the DIY flow mints one token for that account and shows it once. The account owns the device from the start.

Connect stores `hash(token)` as the lookup and comparison value, a short non-secret hint for support, and the full token sealed with `server.at_rest_key` (`device_token_sealed`). The account owner reveals the token for their own linked Luna on the Lunas page after confirming their browser by email; support looks up devices by order reference, hint, or the Luna's address, then reveals the token for that one device by re-entering their staff password. Lists and device details never carry the token. Every read of a full token requires that step-up.

## Pairing rate limits

All verification paths, including unauthenticated Luna polling, share persisted counters. Each submitted token hash gets its own bucket first, so one stale or unknown token polling repeatedly cannot exhaust the shared client-IP budget for a whole household. Limits also apply per account (when known) and per trusted client IP.

Default limits:

- Five failed attempts per submitted token hash per ten minutes; twenty when the client IP matches the device's last public IP from the last ten minutes.
- Twenty failed attempts per account per hour.
- Fifty failed attempts per trusted client IP per ten minutes.

Connect derives client IP only through trusted proxy configuration. It must not trust a client-supplied `Origin` header as proof of network location. A shared address (carrier-grade NAT) can group unrelated users, so these are abuse limits, not authentication.

Errors remain generic. Counters and limits survive restarts. Successful pairing closes the attempt immediately.

## Luna local files and state

- `device-token`: the ungrouped uppercase Crockford token, mode `0600`. Written by the installer, read from the factory `TOKENS` magazine, or set later in Settings -> About -> **Advanced** -> Device token. It survives factory reset, unbind, and pairing.
- `connect-credential`: the rolling auth token, mode `0600`, never returned by an API.
- `connect.json`: hostname, tunnel, and bound-state configuration.

Factory `TOKENS` lines contain exactly one field:

```text
7K4M2Q9XR8N36T5W1PZH
```

The installer and factory-magazine reader take the first line and write `device-token`. Manual setup asks for the device token as one value, and an empty value skips Connect.

The Device ID, Verification code, `device-uid`, `pairing-code`, `setup-token`, and `first_user_secret` files and fields are removed. No compatibility reader is required under the repository's early-development policy.

Replacing or removing the token in Settings -> About -> Advanced is local-only. It performs no Connect request, deletes `connect-credential`, clears the bound and remote fields, saves the state as unbound, and stops the tunnel. Saving the same token again changes nothing. The Connect account still lists the Luna until it is unbound on the website; the managed marker stays, so the next opened pairing window may be claimed.

## Luna behavior

### Unbound

Luna polls the pairing-claim route with its device token. If no pairing is active, it remains unbound. It must not start a tunnel or accept the token as local login proof. With no token on disk, Luna does not poll and Connect stays off.

### Pairing

A successful claim stores the auth token, marks Connect bound, and starts normal status polling. The account then provisions the domain.

### Reopened pairing

When the Connect account reopens pairing, the saved credential stops working and is answered as invalid (`401`, no machine code), never as `device_unbound` or `device_revoked`. A Connect-managed Luna keeps its local data and polls the claim route with its device token; claiming the open window stores a new credential and returns to bound with its account link, name, address, tunnel, and port unchanged. A local-only Luna with no device token does not poll, while a provisioned or unbound Luna with a token keeps polling the claim route. Only a Luna that is still on the account can claim a reopened window.

### Bound

Luna uses the auth token for all Connect requests. It refreshes every five minutes when possible and before normal work after reconnect. Refreshing never changes the device token or account. The device token stays on disk but Connect ignores it.

### Unbind

Unbinding happens only on the Luna Connect website. Connect sets the device to `unbound`, clears its account link and remote fields, and invalidates the auth token. Luna's next request fails with `device_unbound`; it stops the tunnel, removes bound configuration, deletes the auth token, and returns to unbound with its device token intact. There is no pending state to retry and no Luna-side unbind.

### Revoked

A rejected auth token stops tunnel and Connect operations and shows a reconnect-required state. Recovery must be initiated from the Connect account or staff tooling.

### Factory reset

Reset keeps the rolling credential, `connect.json`, the device token, and the connect-managed marker, while clearing local Luna data. `db::factory_reset` wipes the database tables, including offsite identity, user keys, and index, and removes offsite signing seed and backup-key files, so offsite backups after a reset start as a new identity on the account. Reset makes no Connect request and never deletes the only credential while Connect still considers the device bound.

## First local Admin

- LAN first registration remains available under the existing Host, Origin, and client-IP checks.
- Off-LAN first registration requires the full device token. Luna compares it, case-insensitively and ignoring grouping, with `device-token` on disk and creates the first Admin only on a match. A missing or wrong token is refused with plain-language copy, and a Luna with no token says to set up from the same network. Remote first login never fails open.
- Connect's onboarding links to `/setup#token=<token>` to prefill the field. The token is in the URL fragment, never the query string, and Luna removes it from the visible URL after reading it.
- The setup page asks for the token only when the request is off-LAN. The daemon makes the authoritative client-IP decision.
- The auth token and the setup URL query string are not accepted as substitutes.
- Once any local user exists, normal Admin-only registration rules apply.

## USB account recovery

Preserve the existing physical recovery-file envelope and account selectors for every Connect state.

- A clean recovery USB with the existing `luna-recover.luna` JSON file is sufficient for bound, unbound, pairing, and revoked Lunas.
- No device token, rolling credential, or Connect approval is required.
- Connect binding does not change local USB recovery.
- Changing the local device token does not affect USB recovery.
- The recovery flow remains browser-only and does not require a terminal.

This is a local physical-recovery mechanism, separate from Connect authentication. It accepts physical possession of Luna and clean recovery media as the recovery authority. Protection against a stolen powered-off device is a separate disk-encryption/secure-boot concern.

## User-facing terminology

The device token's only settings home is **Settings -> About -> Advanced -> Device token**, and its one field is the **device token**. Settings -> Luna Connect only links there. Connect never calls it a setup code, device code, Device ID, or Verification code. The rolling credential is never named in product copy.

Factory reset tells the person that resetting does not unlink the Luna from Luna Connect, and that it can be unlinked on the Luna Connect website.

## Tests required

- Pairing state transitions, expiry, cancellation, and first-claim-wins behavior.
- Generic errors and persisted rate limits.
- Rolling-token refresh, overlap, lost-response retry, and immediate unbind/revoke invalidation.
- Token reuse across unbind and factory reset without remaining valid while bound.
- Token minting by staff and by the DIY flow only; hash plus sealed storage; no list or detail route carries a token; every reveal requires email step-up (account owner) or password step-up (staff).
- Local-only token replacement in Advanced.
- Factory reset keeping the rolling credential, `connect.json`, and the device token while clearing local data.
- Off-LAN first-Admin refusal without the token, refusal with a wrong token, success with the correct token, and no fallback to the auth token.
- Existing status/domain/storage routes reject legacy permanent tokens.
