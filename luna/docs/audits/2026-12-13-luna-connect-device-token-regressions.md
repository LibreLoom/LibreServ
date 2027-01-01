# Luna Connect device-token regression audit - 2026-12-13

Scope: the customer-facing Luna Connect web app (`luna/connect/web`), the Luna
web UI surfaces that touch Connect (`luna/web`), and the daemon/API residue left
by the device-auth transition. Audited at `1bc7358a6`.

Baseline: `1c76679eb^` (before the Device ID redesign). The transition commit
`1c76679eb` replaced device tokens with a public Device ID plus verification
code; `cc9923bdb` switched back to one device token. Commits after that
(`647e968ea` multi-Luna, `6fda5ae77` owner token reveal) added more UI on top of
the half-restored surfaces.

Status: the audit was applied on 2026-12-13. The resolution section at the end
records what changed, what was deliberately skipped, and the verification. The
findings below are kept as the original evidence.

Severity: **High** = broken, dangerous, or contradicts the documented contract.
**Medium** = visibly sloppy composition or inconsistent behavior.
**Low** = polish.

---

## High

### 1. Settings -> Luna Connect is hidden until a token exists

`luna/web/src/components/settings/settingsCategories.js:19-26`

```js
// Luna Connect only shows once a device token is saved ...
(c.id !== "luna_connect" || deviceTokenSet)
```

The contract says "Settings -> Luna Connect always shows for everyone"
(`luna/AGENTS.md`, `luna/docs/connect-auth/DESIGN.md:241`). Introduced by
`4466bdcae`, not reverted when the token model came back.

Consequences:

- A fresh Luna has no sidebar entry for pairing, address, offsite backup, or the
  recovery phrase.
- `/settings#luna_connect` and the retired `/settings#offsite_backup` alias fall
  back to Appearance because `categoryFromHash` filters on the visible ids
  (`luna/web/src/pages/SettingsPage.jsx:24-31`).
- Settings search builds from visible categories only
  (`luna/web/src/components/settings/useSettingsSearch.jsx:42-56`), so searching
  "Luna Connect" finds nothing.
- The wrong behavior is now baked into
  `settingsCategories.test.jsx:15-20`.

**Fix:** show the category unconditionally; stop passing `deviceTokenSet` into
the sidebar. The Connect card already explains that an Admin must set a token.

### 2. `useDeviceTokenSet` collapses "unknown" to false

`luna/web/src/hooks/useConnectActive.js:40-42`

```js
return Boolean(useAuthStatus().data?.device_token_set);
```

Before `/api/v1/auth/status` answers, and after a failed read, this is `false`.
With finding 1 that means the nav item is absent on first paint, then appears -
a visible rail jump on every cold load. A failed read removes the entry for the
whole session.

**Fix:** return `boolean | null`, as `useConnectStatus` already does, or remove
the gate entirely.

### 3. A failed status read still says "Not set" and offers to overwrite the token

`luna/web/src/components/settings/categories/DeviceTokenAdvanced.jsx:151-157`
and `:183-234`

```js
const tokenSet = Boolean(status.data?.device_token_set);
...
<InlinePill>{tokenSet ? "Set" : "Not set"}</InlinePill>
...
<Button>{tokenSet ? "Replace token" : "Set token"}</Button>
```

When `status.isError` (or while pending), `tokenSet` is false. The card shows
"Luna couldn't load the device token" and, in the same card, asserts "Not set"
and offers "Set token". Saving does a real `PUT`; because the modal never shows
the connected-token warning (that is gated on `tokenSet && connected`), an
Admin can replace a live token and disconnect Connect while the UI told them
none existed.

**Fix:** when `status.isPending` or `status.isError`, show only the notice (or a
"Couldn't check" pill) and hide the set/replace/remove rows. Match
`RemoteCategory.jsx:54-56`.

### 4. A revoked Luna cannot replace or remove its token

`luna/web/src/components/settings/categories/DeviceTokenAdvanced.jsx:196` and
`:217`

```js
{isAdmin && state !== "revoked" ? ( ... set/replace ... ) : null}
{isAdmin && tokenSet && state !== "revoked" ? ( ... remove ... ) : null}
```

`DESIGN.md:26` says an Admin may replace or remove the saved token "in any
Connect state". `RemoteCategory.jsx:119` also suppresses its token link when
revoked. The test locks this in (`DeviceTokenAdvanced.test.jsx:220-235`).

A revoked Luna is exactly when a saved token may be wrong or compromised. The
only remaining action is the Connect website, which itself needs a working token
to reclaim the Luna. That is a dead end.

**Fix:** keep replace/remove available while revoked, with copy that says the
website is where the account link is repaired.

### 5. Every "Open Device token" button lands at the top of About

`luna/web/src/components/settings/categories/RemoteCategory.jsx:121-122` and
`:208-209`; `OffsiteBackupCategory.jsx:298-301`; `luna/web/src/lib/needsYou.js:247`

```jsx
<Link to="/settings#about">Open Device token</Link>
```

`#about` only selects the category. The token control is inside the fourth card
on that page (`UpdateSourceCard.jsx:133`) and is a collapsed
`CollapsibleSection` (`DeviceTokenAdvanced.jsx:161`). So the button scrolls
nowhere, does not open the section, and does not highlight it. The one route the
contract requires ("Settings -> Luna Connect ... links there") dead-ends.

**Fix:** add a real target (for example `#about` plus a token focus, reusing the
settings-search `pendingHit` scroll/flash path), and use it in all four links.

### 6. Offsite backup sends a Luna that already has a token back to the token page

`luna/web/src/components/settings/categories/OffsiteBackupCategory.jsx:286-303`

```jsx
? "Offsite backup needs Luna Connect. Pair this Luna with its device token."
...
<Link to="/settings#about"><span>Open Device token</span></Link>
```

The button branch keys only on `state` and `linkGone`, never `tokenSet`. With a
token saved and the Luna unbound, this card says "Open Device token" while the
adjacent `RemoteCategory` correctly says "Open Luna Connect". The file's own
comment at `:153-154` says not to send someone to enter a token they already
have.

**Fix:** `isAdmin && !tokenSet && state === "unbound"` -> token page; otherwise
the Connect website.

### 7. Off-LAN setup with no token is a dead end

`luna/web/src/pages/SetupPage.jsx:353-355`, `:625-629`, `:772-781`

```jsx
{noDeviceToken ? <PageNotice>This Luna has no device token. Set it up from the
same network as Luna.</PageNotice> : null}
...
<Button disabled={!currentAuthField.valid || submitting}>Create account</Button>
```

The notice is correct, but the full account form and submit button stay live.
The person fills four fields, presses Create account, and the server refuses
because there is no token to prove off-LAN setup. There is no action on the page
that resolves it.

**Fix:** when `noDeviceToken`, replace the form with the notice and one action
(go back, or the same-network instruction). Do not offer a submit that cannot
succeed.

### 8. A device-token reveal box is rendered in every Luna card

`luna/connect/web/src/pages/LunaPage.jsx:636-641`

```jsx
<UserDeviceTokenReveal key={luna.id} deviceId={luna.id} hint={luna.code_hint || ""} ... />
```

Before the transition, showing a token was an on-demand toolbar action. Now every
card (bound, offline, revoked, with or without a hint) carries a full bordered
box with a mono value and a "Show token" button between the toolbar and the
confirm dialogs. It is the second-largest block on the card and is almost never
used. On a multi-Luna account it repeats for every Luna.

**Fix:** one account-level "Device tokens" disclosure, or an inline row that
expands in place. Do not put the token form in the card body.

### 9. Admin console labels a hint as the device token

`luna/connect/web/src/components/DeviceTokenReveal.jsx:58-61`

```js
const saved = token || (canReveal ? hint || "None" : hint ? `Hint ${hint}` : "Not saved");
```

`security.TokenHint` returns the last four characters (`…EFGH`). When staff can
reveal, that suffix is printed under `<dt>Device token</dt>`
(`AdminAccountsPage.jsx:411-418`) and in the "Device token" table column
(`AdminTokensPage.jsx:361, 377`) with no hint wording. The customer surface was
fixed to label hints (`UserDeviceTokenReveal.jsx:64`); the staff surface was not.
Support can copy `…EFGH` believing it is the token.

**Fix:** always label a hint as a hint, use one shared value component, and use
one empty string (`None` / `Not saved` / `No hint` currently differ).

### 10. DIY onboarding says staff can show the token again

`luna/connect/web/src/pages/OnboardingPage.jsx:1529`

```jsx
... select Pair Luna here. Staff can show it again if you lose it.
```

Since `6fda5ae77`, the account owner reveals the token on the Lunas page after a
password step-up. Sending them to staff is stale and, for a self-serve product,
a support dead end.

**Fix:** "Find it again on the Lunas page, under Device token."

---

## Medium

### Composition

| Where | Problem |
| --- | --- |
| `luna/connect/web/src/pages/LunaPage.jsx:551-562` and `:606-610` | "Resume setup" and "Finish setup" are the same action twice on one card. |
| `LunaPage.jsx:486-531`, `:615-628`, `:656-672` | Opening a confirm makes its own trigger disappear (toolbar action becomes null), and the confirm appears below the token box. "Change address" keeps its trigger; "Reset tunnel link" does not. |
| `LunaPage.jsx:907-938` | Loading, load error, and empty all share one "My Luna" card. On a request failure the card still instructs the reader to pair a Luna. |
| `LunaPage.jsx:767-772` | Reopen form opens with two stacked prose paragraphs before the password field. |
| `LunaPage.jsx:696-722` | Disconnect confirm offers three buttons, two of them destructive ("keep backups" vs "turn off payment"). |
| `LunaPage.jsx:114-121` | Online pill uses green text on white. Status color belongs on an icon/dot; label in foreground. |
| `OnboardingPage.jsx:1644-1648` | After every successful pairing the naming step says "This Luna is linked. To pair a different Luna, finish setup or open the Lunas page." Irrelevant at that moment and a regression from the multi-Luna pass. |
| `OnboardingPage.jsx:251` | `plug-in` maps to the `done` progress step, so Done is highlighted while Luna is still offline or provisioning. |
| `OnboardingPage.jsx:1712-1765` | Backup step stacks pricing, a button, "You add the card on Stripe's payment page..." and a skip button. The Stripe sentence is repeated on the card step and on Backups. |
| `OnboardingPage.jsx:1772-1797` | Plug-in screen gives the same power/Ethernet instruction twice, with a spinner and "Waiting..." between them. |
| `OnboardingPage.jsx:1531-1533` | "Enter the device token ... then enter the token here." The instruction repeats itself. |
| `OnboardingPage.jsx:1450-1514` | "Did not get it? Resend" and "Want to change your email? Go back" are two centered paragraphs, and the page-level Back button does the same thing. |
| `OnboardingPage.jsx:319` | `w-[calc(100%+3rem)] -mx-6` full-bleed negative margin hack inside the card. |
| `luna/connect/web/src/pages/BackupsPage.jsx:124-250` vs `:513-647` | Two backups implementations ship side by side: the old single `BackupFilesCard` path and the grouped multi-Luna path, with drifted copy. |
| `BackupsPage.jsx:46, 70, 583-585` | `MonthlyCostHighlight` and `CancelPaymentSection` use hard-coded DOM ids; `GroupedBackups` renders one per Luna, so duplicate ids and broken `aria-labelledby` on multi-Luna accounts. |
| `BackupsPage.jsx:379, 417, 442` | `BackupPricingTable` is rendered inside every state branch of every Luna's billing card; a three-Luna page shows the same table several times. |
| `BackupsPage.jsx:233, 430, 767` | The same thing is "Offsite backups", "Your backups", and "Offsite backup". |
| `AdminTokensPage.jsx:296-317` | Five filter buttons plus Refresh in one row, active filter styled as a filled button: a fake segmented control. |
| `AdminTokensPage.jsx:356-368` | The action column has an empty header, and empty values print as "None". |
| `AdminTokensPage.jsx:377-381` | A password form (`DeviceTokenReveal`) is mounted inside a table cell, so the row grows when staff reveal. |
| `AdminTokensPage.jsx:465` | All action errors (mint, bulk, revoke, unlink, purge) render at the bottom of the page, below three cards. A failed "New token" looks like nothing happened. |
| `AdminTokensPage.jsx:208, 265` | "New token" and "Create list" name neither the object nor the count. |
| `AdminAccountsPage.jsx:368-371` | "View" names nothing. |
| `AdminAccountsPage.jsx:411-418` | `DeviceTokenReveal` (a block with a form) sits inside a `<dd>` row. |
| `AdminAccountsPage.jsx:430-447` | The change-address form is always visible under every Luna row, outside the "details" that "View" opens. |
| `AdminAccountsPage.jsx:609-611` | Selected account row has `border` plus `ring-2`, the banned double outline. |
| `AdminAccountsPage.jsx:175-193` | Additive credit uses the destructive button style for its confirmation. |
| `DeviceTokenReveal.jsx` vs `UserDeviceTokenReveal.jsx` | Two near-identical components with different styles (ghost vs outline), different empty strings, and different hint labeling. |
| `luna/web/src/components/settings/categories/DeviceTokenAdvanced.jsx:161-234` | One setting is three rows: status, replace, remove, with the same "Device token" label repeated on the section, row, and field. |
| `luna/web/src/components/settings/categories/DeviceTokenAdvanced.jsx:199-201` | Set and Remove share the same "Saved on Luna only..." description, which is false for Set (nothing is saved yet). |
| `luna/web/src/components/settings/categories/UpdateSourceCard.jsx:77, 133` | The device token lives inside an `AlertTriangle` "Advanced" card shared with update-feed settings. That icon means "something is wrong" everywhere else. |
| `luna/web/src/components/settings/SettingsContent.jsx:34-36` + `RemoteCategory.jsx:61-64` | The page title and the first card are both "Luna Connect". |
| `luna/web/src/components/settings/categories/OffsiteBackupCategory.jsx:286-301` | Two adjacent cards on the same page send an unbound Luna to different places. |
| `luna/web/src/pages/SetupPage.jsx:625-629` | The no-token notice sits above a form that can still be submitted. |
| `luna/connect/web/src/pages/OnboardingPage.jsx:1222-1247` | A second progress indicator ("1 of 2" plus a bar) inside a page that already has a six-step progress bar. |

### Copy and consistency

| Where | Problem |
| --- | --- |
| `OnboardingPage.jsx:59-75` | Step labels mix nouns and verbs: Welcome, Account, Pair, Name, Backup, Done / Account, Confirm, Pair, Name, Backup, Done. "Confirm" is the $1 card check and names nothing. |
| `OnboardingPage.jsx:1810, 1825` | "Setting up your address..." and "Finishing up..." use ASCII dots while the rest of the file uses `…`; both are status text in a row of noun-phrase titles. |
| `OnboardingPage.jsx:1900` | Payment step uses the user icon. |
| `OnboardingPage.jsx:1588` | "Use the 20 characters from the card, with dashes as shown. Letters I, L, and O are read as 1, 1, and 0." Two rules in one line; the lookalike rule belongs in an InfoHint. |
| `OnboardingPage.jsx:1566` | Pairing placeholder is a complete valid-looking token. Pre-transition it was `****-...`; Settings still uses asterisks. |
| `LunaPage.jsx:282, 932`; `Login.jsx:84`; `OnboardingPage.jsx:1218` | The same DIY path is "Add a Luna I installed myself", "I installed Luna myself", "Bring your own device", "Set up your own hardware". |
| `LunaPage.jsx:884-885` | "Signed in as {email}" repeats the email already shown in the sidebar. |
| `LunaPage.jsx:880, 909-934` | Empty card says "My Luna" on a page headed "Lunas", then repeats "No Luna paired yet" in a second empty box. |
| `LunaPage.jsx:662` | Reset-tunnel confirm is three sentences. |
| `LunaPage.jsx:702-706` | Disconnect copy substitutes the Luna name three times and runs long. |
| `AdminTokensPage.jsx:116, 131, 150` | Native `window.confirm` for revoke/unlink/purge, while the customer app uses inline confirm panels. Same operation also has "Reset tunnel link" vs "Regenerate connection" labels. |
| `AdminTokensPage.jsx:278` | "100 Lunas · file name TOKENS" dot-joined meta with an all-caps filename in prose. |
| `AdminAccountsPage.jsx:532` | Delete-account confirm is one ~40-word sentence rendered in `window.confirm`. |
| `luna/connect/web/src/lib/backupRows.js:65` | User-visible reason: "Connect this Luna to Luna Connect in Settings -> About -> Advanced to use offsite backups." Literal ASCII path and it never names the device token. |
| `luna/web/src/components/settings/categories/ResetLunaCard.jsx:45, 60, 80` | Reset copy never says resetting does not unlink the Luna from Luna Connect or that the token survives, which `DESIGN.md:243` requires. |
| `luna/web/src/components/settings/categories/DeviceTokenAdvanced.jsx:21, 220, 243-247` | Remove-while-connected copy says Luna "stays in your account" but not that the address and offsite backups stop working. |
| `luna/web/src/components/settings/categories/RemoteCategory.jsx:169-173` vs `:177-179` | Path is "Settings -> About -> Advanced -> Device token" in one branch and stops at "Advanced" in the other; the adjacent button says a third thing. |
| `luna/web/src/components/settings/categories/DeviceTokenAdvanced.jsx:294`, `SetupPage.jsx:420`, `quick-start/src/App.jsx:236` | One token field, three placeholders: asterisks, a real sample token, and the same real sample. |
| `luna/web/src/components/settings/categories/DeviceTokenAdvanced.jsx:295-304` | Typing 19 characters flags the field invalid and disables Save with no message. Setup already shows "A device token has 20 letters and numbers." |
| `luna/web/src/components/setup/DiscoveryPaths.jsx:47-48` | Stale comment still says "pairing code". |
| `luna/web/src/components/settings/settingsCategories.js:5-7` | Comment still says the device token lives in the Luna Connect category; it moved to About. |
| `luna/web/src/pages/HomePage.jsx:379` | Still navigates to the retired `/settings#offsite_backup` id, kept alive only by an alias. |
| `luna/web/src/components/settings/categories/AboutCategory.jsx:64` | "Made with love" heart uses `text-error`, which reads as a warning. |

### Visual / layout defects

| Where | Problem |
| --- | --- |
| `OnboardingPage.jsx:310` | Error banner uses `bg-error/10` and a 2px border; the repo standard is `/20` fill plus `/30` border. |
| `OnboardingPage.jsx:273` | Current progress dot uses `scale-110` plus a hand-rolled `shadow-[...]` ring. |
| `OnboardingPage.jsx:1253-1254, 1981-1983` | Raw `slide-in-from-*-pop` classes with inline `animationDuration`; the `key={step}` wrapper replays entry animation on every step. |
| `OnboardingPage.jsx:1975` | `shadow-[0_32px_80px_...]` on the onboarding card. |
| `OnboardingPage.jsx:1962-1965` | Absolute theme toggle inside a container with no `relative`, so it is positioned against the viewport and scrolls away. |
| `luna/connect/web/src/components/UserDeviceTokenReveal.jsx:64-73` | Label and value are both `font-mono text-sm`; the empty state puts a two-sentence instruction in the value slot. |
| `luna/connect/web/src/components/TokenReveal.jsx:28` | `tracking-widest` on the token display. |
| `luna/connect/web/src/components/ui/label.jsx:24` | Mono plus `font-medium` on every label; form labels elsewhere are mono at a different size. |
| `luna/connect/web/src/components/ui/input.jsx:9` | Per-field `placeholder:text-muted-foreground`, duplicating the global placeholder rule. |
| `luna/connect/web/src/components/ui/button.jsx:7` | `hover:scale-[1.02]`; hover should change color only. |
| `luna/connect/web/src/pages/BackupsPage.jsx:45-53` | Cost highlight uses `border-2 border-accent bg-accent/10`; in light mode accent is near-white, so the most important number has a nearly invisible frame. |
| `luna/connect/web/src/pages/AdminAccountsPage.jsx:449`; `AdminSecurityPage.jsx:227, 279`; `AdminLayout.jsx:68` | Success messages and "2FA enabled" use green text. |
| `luna/connect/web` error rendering (many files) | Red text as the message in one place, `/10` tinted panels in another, `/20` icon panels in a third; no single inline-error component. |

---

## Other regressions and transition residue

### API and schema still use the discarded vocabulary

- Admin routes: `/admin/device-codes`, `/admin/device-codes/{id}/reveal`,
  `/admin/device-codes/{id}/unlink`, `/admin/device-codes/{id}/purge`
  (`luna/connect/internal/api/server.go:207-213`).
- Handler names: `DeviceCodes`, `RevokeDeviceCode`, `UnlinkDeviceCode`,
  `PurgeDeviceCode` (`luna/connect/internal/api/handlers/admin_console.go:430,
  598, 661, 690`).
- Database columns: `code_hash`, `code_hint`, `code_sealed`
  (`luna/connect/internal/database/schema.go:28-31, 282-285`), and the account
  API still returns `code_hint` (`internal/api/handlers/account.go:617`).
- The staff reveal component calls the `device-codes` route
  (`luna/connect/web/src/components/DeviceTokenReveal.jsx:29`).

The contract says the old Device ID/Verification-code names are removed
(`DESIGN.md:184`). This is not user-facing in the customer app, but it is the
half-renamed API that every future change and support query has to read.

### Onboarding progress contract drifted

`OnboardingPage.jsx:236-257`

- `plug-in` is mapped to `done`, so the progress bar claims completion before
  Luna is online.
- `bind` maps to `diy-code` even on the official path.
- The step ids and labels no longer match the actual render branches
  (`card`, `diy-code`, `code`, `bind`, `plug-in`).

### Token placeholder regression

`3b3b931b9` changed Settings to asterisks so a sample is never mistaken for a
saved token. Setup and Onboarding kept (or reintroduced) `7K4M-...`, which is a
format-valid token. A person can believe the field is prefilled.

### Stale copy in the development fake

`luna/web/src/dev/fake/handlers/settings.js:93` still says "Luna will use this
device token to pair with Luna Connect. Keep this page open." Saving is
local-only and makes no Connect request.

### Quick-start print sheet

`luna/quick-start/src/App.jsx:7-10, 204` seeds two format-valid sample tokens, so
"Print two guides" is enabled on load and can print meaningless tokens.
`:19-26` also does not fold `I`/`L`/`O` before validating, unlike the web and
daemon. `:153` still says "Support link and QR code will go here."

### Admin console still uses native confirms

`AdminTokensPage.jsx:116, 131, 150`; `AdminAccountsPage.jsx:291, 533`;
`AdminSecurityPage.jsx:130`; `AdminProvidersPage.jsx:217`. The customer app has
no shared confirm component either, but at least builds inline panels. Two
different confirmation languages in one product.

### Duplicate token reveal implementations

`DeviceTokenReveal.jsx` (staff) and `UserDeviceTokenReveal.jsx` (owner) are the
same flow copied twice. They diverged within days: ghost vs outline buttons,
different empty strings, hint labeled in one and not the other. One component
with a `surface`/`audience` prop would prevent the next drift.

---

## Low polish

- `LunaPage.jsx:891` uses an empty `<div className="mb-6" />` as spacing.
- `LunaPage.jsx:110-123` wraps a single pill in a flex row with a gap.
- `LunaPage.jsx:209-228` puts a two-sentence description outside the collapsed
  Past Lunas body.
- `OnboardingPage.jsx:1390` prints the signed-in email as an unlabeled mono line
  above the Continue button.
- `OnboardingPage.jsx:1965` theme button has no `relative` ancestor.
- `Login.jsx:75-84` and `ResetPasswordPage.jsx:149, 183` use naked `font-mono`
  links inside sans sentences.
- `VerifyEmail.jsx:92-100` heading and body repeat "confirmed".
- `VerifyEmail.jsx:107` "Sign in to continue" navigates to `/`, not `/login`.
- `ResetPasswordPage.jsx:145-147` puts the "signs out everywhere" consequence
  below the submit button.
- `AdminTokensPage.jsx:348`, `AdminAccountsPage.jsx:383-596`,
  `LunaPage.jsx:915` (and others) hand-roll pulsing `font-mono` loading text with
  three different strings.
- `BackupsPage.jsx:358, 394` mixes curly and HTML-escaped apostrophes.
- `BackupIdentityGroup.jsx:153-155` repeats the Luna name three times in one
  warning.
- `ShareLinksCard.jsx:126-150` stacks a 45-word paragraph and a semicolon-heavy
  second sentence.
- `AboutCategory.jsx:64` uses the error color for a heart.
- `LunaConnectCategory.jsx:11` uses `space-y-5` while every other category uses
  `space-y-4`.
- `luna/desktop/src/luna.rs:208-216` names the local API access-token mint
  `create_device_token`; no user copy is wrong, but the name now collides with
  Connect's device token.

---

## Systemic fixes, in order

1. Restore the contract: show Settings -> Luna Connect unconditionally, and make
   `useDeviceTokenSet` tri-state.
2. Give the Device token control a real deep link and make it a searchable
   `SettingsCard`/`SettingsRow`; point every CTA at that target.
3. Gate the token actions on a successful status read, and allow them while
   revoked.
4. Collapse the token reveal to one shared component and one account-level home;
   never render it inline in every Luna card.
5. Remove the legacy backup implementation and the hard-coded ids; use `useId`
   per rendered group.
6. Replace the bespoke token rows/copy with one SettingsRow pattern; one name,
   one placeholder, one validation message.
7. Rename the API/schema residue (`device-codes`, `code_*`) in one pass.
8. Delete the aspirational/stale copy: "Staff can show it again", the
   "different Luna" line on the naming step, the retired `offsite_backup` id.

---

## Resolution - 2026-12-13

Applied in `e19edf0c7` (Luna Connect UI + API/schema), `0d28a2ffc` (Luna web),
and `a710d455a` (quick-start and desktop naming).

### Fixed

All high, medium, and low findings except the three below. The applied set
includes the token reveal consolidation, one account-level token section, safe
token actions on load/error, the revoked-state actions, the real Device token
deep link, the no-token setup state, the onboarding progress and copy cleanup,
the backups consolidation, the admin confirm/table cleanup, shared inline
errors, the scrim scanner fix, the API/schema rename with in-place column
migration, and the quick-start token defaults.

### Deliberately skipped

- **H1** Settings -> Luna Connect hidden until a token exists: left as-is by
  request. The contract still says it should always show, so this remains a
  known deviation.
- **H2** `useDeviceTokenSet` collapsing unknown to false: left as-is by request.
  The cold-load rail jump and failed-read disappearance remain.
- **H9** Separate admin hint-labeling pass: skipped by request. The M28 shared
  reveal merge now labels hints consistently in the merged component, but no
  separate staff-list pass was made.

### Verification

- `./ci check -r`: 10 passed, 0 failed.
- Targeted workstream tests passed (Connect and Luna web, including the admin,
  backups, onboarding, token, and API rename coverage).
- Full `./ci run -p luna` / connect profiles were not run; they were not
  authorized.
- `luna/connect/web` `scan:colors` is clean. `luna/web` still reports the
  pre-existing `shared/ui/components/ui/CardButton.jsx` surface hits and the
  `FormBuilder.jsx` shadow; neither was caused by this work.
