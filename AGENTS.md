# AGENTS.md - LibreServ monorepo guide

This repo holds multiple products. Each area has its own AGENTS.md — read it before working there.

## Layout

```
sol/      Sol, the home server: server/backend (Go 1.27, chi), server/frontend
          (React 19, Vite, Tailwind 4), connect/ (cloud SaaS), iso/, install.sh, Dockerfile
luna/     Luna, the file box: crates/lunad (Rust daemon), crates/luna-core, web/,
          desktop/ (GTK 4), mobile/ (Android), connect/ (cloud companion), os/
shared/ui @libreloom/ui — shared React components for both product webs
infra/    ci-source/ (CI runner), agents/ (repo bots), docs/ (release process)
ci        CI launcher: ./ci (interactive), ./ci check (fast), ./ci run -p full|sol|luna
release     release tool launcher: ./release (both products; builds infra/ci-source/cmd/release)
keys/     release signing PUBLIC keys
.claude/  Claude Code cloud setup script copy + SessionStart hook
```

**Public paths that must not move:** `sol/install.sh` (fetched by raw URL) and `keys/` (Sol and lunad embed their signing keys at build time; the Connect deploy script and the Flatpak repo server read them from the checkout). Release process: `infra/ci-source/cmd/release/README.md`; feed format: `infra/ci-source/internal/feed/README.md`.

## Plain language (non-negotiable)

The plain-language and length rules govern product UI copy and user-facing strings only. They never apply to your own replies, specs, plans, or technical writing: those are full prose for a developer, with complete sentences, connected reasoning, and no fragment style.

Our users are **not technical**, and **nobody should ever need a terminal**: everything happens in the UI. Write for a smart person who doesn't work in our field. This covers everything a user reads — labels, buttons, hints, onboarding, settings, empty states, notices, errors. When these pull against each other, the earlier one wins:

1. **Be true.** Copy must match what the product actually does. Don't overstate, soften, or guess. If you're not sure, find out, or say less.
2. **Be specific.** The ordinary word (`router`, `backup`, `Admin`, `Read`), the real place (`Settings -> Email`), the actual file, drive, or value.
3. **Give what the person needs at that spot:** what this is, why it matters, where a value comes from, what happens next, or what they can do — whichever the moment calls for, not all of it everywhere.
   - Not `"SMTP connection refused"` but `"Could not connect to your email provider. Check the server address and port in Settings -> Email."`
   - Not a bare "API Token" field but `"Your API token is on cloudflare.com -> Profile -> API Tokens -> Create Token."`
4. **Keep it short.** One sentence is easy; three is too much. Default to one short sentence per element.
5. **Structure and leveled disclosure, not paragraphs.** Use the shapes the UI has — label and value, list, heading, status pill, table — and lead with the words that matter.
   - **Surface:** the name, its state, at most one sentence.
   - **One step in:** the rest — InfoHint/TermHint, a row or section that expands, a details view.
   - Each level must make sense alone. Never hide what someone needs to decide or act safely (like what a delete removes).
6. **Be easy to read.** Everyday words. No commands or developer steps. Not baby talk: never swap a real word for a euphemism or metaphor.
7. **Use the user's own words.** When the user names a feature or says what a control should read ("exclude contents from photos"), use that wording for the label. Don't rephrase it into something softer. Our readers are intelligent adults who aren't technical: write plainly, never cutely or condescendingly.

**Define terms; don't avoid them** — in the sentence (`RJ45 (ethernet) cable`), or with `InfoHint` (ⓘ aside) / `TermHint` (dotted underline) from `shared/ui/components/ui/Tooltip.jsx`. Usually needs a gloss: SMTP, SSH, DNS, TLS/HTTPS, port, subdomain, API, webhook, OIDC, DDNS, RJ45, ethernet.

Not covered: code comments, logs, internal docs. Dashboard greetings (pigeons, snacks) are personality — leave them; roles, permissions, and setup steps are not the place for it.

**Wall of shame** — shipped once, never again:

| Shame | Use instead |
|---|---|
| Takes care of Luna / person who takes care of this Luna | `Admin` + InfoHint |
| Household (role badge) | `Member` |
| Can look / Can add and change | `Read` / `Write` + TermHint |
| internet box | `router or modem` |
| LAN socket — the same kind of socket your home internet uses | `RJ45 (ethernet) cable` |
| Spare copy in the cloud | `Cloud backup` |
| Apps and helper tools | `Apps and access tokens` |
| Luna is asking this drive how it feels | `Checking this drive's health` |
| this box (for Luna) | `Luna` / `this Luna` |
| recovery words / your words / old words / Check my words | `recovery phrase` / `your phrase` / `old phrase` / `Check my phrase` ("words" only for its length or one position: `24 words`, `word 3`) |
| Couldn't do that | Name the action that failed |
| Leave out of Photos / Pictures and videos in this folder won't show | `Exclude contents from Photos` / `Photos and videos in this folder and its subfolders won't appear in Photos.` |

## No Unicode arrows (non-negotiable)

Never type a Unicode arrow character (U+2190 to U+21FF, and the dingbat, long and block arrows: left, right, up, down, both-ways, double, and so on) anywhere: UI, docs, comments, tests, commit messages, or your own replies. They render in a fallback font and look broken.

- **UI copy that points somewhere** (`Settings`, `About`, `Advanced`): `PathTrail` from `shared/ui/components/common/PathTrail.jsx`.
- **UI that shows direction or "from X to Y"**: a drawn lucide icon (`ArrowRight`, `ArrowUp`, ...) or the word `to`. Keyboard keys are worded (`Up`, `Left`), not drawn as glyphs.
- **Strings that cannot hold an icon** (server errors, comments, docs, logs, tests): ASCII `->`, `<-`, `<->`, or words.
- `npm run scan:colors` rejects arrow characters in frontend source.

## Luna setup in T3 Code

T3 Code creates worktrees without installing Luna. When you need the full local Luna development environment, run `make -C luna install` from the repo root. It can request sudo for missing system packages and downloads tools and editor assets. Skip it for unrelated work. T3 Code still runs `make -C luna clean` when the worktree settles.

## Running tests

- After an edit, `./ci check -r` is the whole loop: it runs the static checks (format, vet, lint, typecheck, colour scan) your diff can affect — seconds, not minutes — and stops. Plain `./ci check` only lists them. `-f` runs every static check in the whole monorepo (`./ci check -f -r`), not just your diff's — the slow sweep, so only when asked.
- Checks run on the host when this machine has the toolchain for them and in their container when it does not, which is the fast path and needs no flag; `--host` forces the host, `--podman` forces containers.
- You never start a test run — `./ci run --profile <profile>`, `cargo test`, `npx vitest`, `npm test`, `go test`, any runner, not even to read one output value. A run happens only when the user tells you to verify a change or the release process requires it. Don't propose one: if `./ci check` cannot cover a change, say that and move on.
- When a run is authorized: start it in the background and poll its log for the `EXIT` line (a full luna run takes about 11 minutes; a shell exit is not a result). One run at a time. Bounds live in `.ci.conf` (default: gentle); never pass `--session` unless told. Flags are `-x` short, `--long` long.
- **Luna has two tiers.** `./ci run -p luna-fast` is the edit loop: the web unit tests, then the Rust workspace tests, one after the other (about 2 minutes of web plus a Rust compile and ~90 s of tests; run in parallel they starve each other and time out). `./ci run -p luna` is the release gate: clippy, the Rust and web suites, desktop, Android, the OS script checks and the browser E2E. Each gate lane's time is appended to `luna/target/ci-lane-times.log`, so a green run still shows where its minutes went. Don't add work the `connect` profile or `./release` already does to `luna/ci.sh`.
- Async waits in web tests: never pass a short timeout to `waitFor` / `findBy*` / `vi.waitFor` to make a test pass. Both app test setups install the same 10 s default (`shared/ui/test/waitFor.js`); it returns the moment the condition holds.
- Test runs rewrite `luna/web/testing/results.json`, `luna/crates/lunad/src/backup/cloud/fixture.json` and `luna/web/src/dev/contract/lunad-responses.json` (the JSON shapes lunad's API tests see; written only by a full `./ci run -p luna`). Don't hand-edit them. Keep them out of feature commits unless regenerating them, and commit them separately as `test(luna): ...` or `chore(luna): ...`. If a lunad response changes shape, fix the fake lunad (`luna/web/src/dev/fake/`) in the feature commit, or add an entry with a reason to `luna/web/src/dev/contract/known-gaps.js`.
- A failure in a file you didn't touch: re-run once via `./ci`. Report it as flaky only if it then passes. Never skip it silently.
- Never commit a phase or task with failing or unfinished verification without saying so in the commit body.

## Frontend (all web UIs)

- `.jsx`, not `.tsx` (`npm run typecheck` still checks JSDoc). Vitest + Testing Library. Imports: React -> third-party -> local, with `.jsx` extensions.
- Shared components live in `shared/ui` (`@libreloom/ui`) — edit them there, never fork into an app. App-local copies (settings categories, pages) stay in sync until they migrate.
- No manual cachebusters (`favicon.svg?v=6`): Vite hashes built assets. No `.gz` pre-compression either — Vite emits it.
- **Keyboard shortcuts:** register with `useShortcut(keys, handler, { label, group })` from `shared/ui/context/ShortcutsContext.jsx`, never a raw `keydown` listener. It skips typing fields and open dialogs, and the `?` sheet lists whatever is registered, so `label` is user-facing copy (plain words). A page's own key beats a global one with `priority: 1`. Alt combos match the physical key. Nav is `Alt+Shift+<navbar position>`.
- **Settings search** indexes itself from `SettingsCard` / `SettingsRow` (`shared/ui/lib/settingsSearch.js`), so build settings from those two and nothing else needs updating. A card needs a `title`; a row needs a `label`.
- **Form fields** (`input`, `textarea`, `select`): never `focus:ring-*` — mouse focus must not draw a ring. Use `focus:border-accent`; keyboard focus uses the global `:focus-visible` outline (or `focus-visible:border-*` with `no-focus-outline`). Buttons, links, and toggles may keep `focus-visible:ring-*`.
- **Toasts** (`shared/ui` `ToastContext`) announce something that **just finished**:
  - Do: every user-fired mutation's result (`success`); failures with no inline home (menu, drag-drop, shortcut, closed dialog) — `message` = what failed, `description` = what to try; background/poll/job failures.
  - Don't: errors an open modal or form owns, sync validation (shake + inline), rapid toggles, persistent state (use `PageNotice` or card state), progress.
  - One toast per outcome; never re-fire inside a retry or poll. `addToast` fires its own haptic.

### Design / Theme — "Simplex Mono" (https://gt.plainskill.net/LibreLoom/design)

Agents repeatedly break contrast and flatten the design. Default hard to these rules and question any deviation out loud. Run `npm run scan:colors` after UI edits; it also rejects bare `bg-primary` / `bg-secondary`. Every vitest test fails if it leaves text the same color as the surface behind it (`shared/ui/test/contrast.js`) — fix the markup, don't opt out.

- **Tokens only, never hex.** `surface-primary` (page: primary background + secondary text), `surface-secondary` (card: the inverse), `text-primary` / `text-secondary` for text alone, `bg-accent` (#767676), `bg-success/error/warning` tints. Vars swap on `.dark`, so each surface is the light one in one mode.
- **Accent is reserved** for caution/danger (`Button variant="accent"`, `CardButton variant="danger"`) and true accent pieces: borders, rings, dividers, focus outlines, link underlines, carets. Never `text-accent` for muted text, never `bg-accent` fills or tints. Selected states invert to the surface token — check the real backdrop.
- **Backgrounds come with their text color.** Change a background only with `surface-primary` / `surface-secondary`, never a bare `bg-*` token or a separate bg/text variable pair. Before setting a text color, find the nearest ancestor surface — often a panel in another component, not the card you see — and name it. Status colors (`text-warning/success/error`) are for icons, not text: yellow and green text is unreadable on the light surface.
- **Full opacity by default.** No `text-primary/70` for "muted" text; pick a different token. Opacity is for status tints (and the global placeholder fade) only: `/20` fill + `/30` border (`bg-error/20 border-error/30`).
- **Buttons name their backdrop.** `Button`'s `surface` defaults to `"secondary"` (a card). On the page or any `surface-primary` panel, `outline`/`ghost` need `surface="primary"` or they draw in the backdrop's own color and vanish; solid `primary` goes on cards, solid `secondary` on the page. Read the whole variant definition (its `compoundVariants` too), not just the first line. Every vitest test fails if a button blends into its backdrop (`findSurfaceMismatches` in `shared/ui/test/contrast.js`), but only for what a test renders — so give every new page or component a render test, even a throwaway demo.
- **Organize, don't narrate.** People scan a screen; they don't read it. Give each fact a place: a card, a row, label and value, or an icon list with one short line per item. A stack of prose paragraphs under a card is a design failure. Identifiers (system names, serials, IDs) go behind an `InfoHint`.
- **Consistent structure, existing components first.** Build new screens from the shapes the design already has — card, row, label and value, `SettingsCard` / `SettingsRow`, the `@libreloom/ui` primitives — before inventing a new layout. If a shared component almost does the job, extend it in `shared/ui` rather than forking a copy into an app. A familiar structure on a new page beats a new structure on a familiar one.
- **Labeled action buttons carry an icon that says what they do.** Lead with it at `ICON_SIZE.sm` and `aria-hidden="true"`; a flow action (`Next`, `Continue`, `Go`) puts the arrow at the trailing edge instead. Same action, same glyph everywhere: `X` Cancel/Close/Dismiss/Not now, `Check` Done/Apply/Keep, `Save` Save, `Trash2` Delete/Remove/Move to trash, `Eraser` Erase, `RefreshCw` Retry/Try again/Refresh/Reload/Sync, `RotateCcw` Restore/Reset/Start over/Use defaults, `ArrowLeft` Back, `ArrowRight` Next/Continue, `ChevronLeft`/`ChevronRight` pagination, the app's `ShareIcon` (`shared/ui/components/common/ShareIcon.jsx`) for Share. Filter and choice chips may stay text-only when an icon would just repeat down the row. Icon-only buttons (`size="icon"`/`"iconSm"`) still need a `tooltip` or `aria-label`, never a bare glyph.
- **Two sentences max.** No user-facing text runs past two sentences unless the commit message says why the extra sentence is needed (usually: it says what a destructive action removes or what to do next). This sharpens the plain-language "keep it short" rule above.
- **Layered, pill-based, animated.** Surfaces inside surfaces, each setting its own contrast. `rounded-pill` for buttons, chips, and badges; `rounded-large-element` (24px) for cards and rows. Text chips and badges whose text can wrap use `rounded-chip` (a full pill on one line, a card-like corner on several), never `rounded-pill`. Intentional motion on state changes. One outline per element: never a `border` plus a `ring` at once (`border` = persistent state, `ring` = transient; keep `border-transparent` for size stability).
- **Press feedback scales down, never shifts.** A button shrinks where it sits (`active:scale-95`; full-width cards, rows and section headers use `scale-[0.97]`–`[0.99]`). It never translates, resizes, or grows its content on press: a loading spinner overlays the label in place instead of joining the row. Drag handles and full-screen backdrops opt out with `data-no-press-scale`; `scan:colors` rejects `active:` translate and size utilities.
- **Mono identity, never bold.** Monospace (FreeMono) for headings and code, Noto Sans for body. Never `font-mono` with `font-medium/semibold/bold` or `<strong>`/`<b>`; emphasize with size or color. Tabular data renders in sans (only its header row mono).
- **Names and literals in copy wear a pill.** A thing's name quoted inside a sentence or shown as a value — drive name, file name, path, URL, IP, port, domain, username, token, option name — uses `InlinePill` (`shared/ui/components/common/InlinePill.jsx`), never a bare `font-mono` span: mono alone reads as an accidental font change, not a deliberate chip. Mono stays on whole runs (headings, titles, status lines, meta counters, code, inputs) and conditional component props; `scan:colors` (scan-surfaces) rejects naked `font-mono` — justify a real exception with `// surface-scan: ignore-line -- reason` (or `ignore-next-line` / `ignore-file`).
- **Placeholders are always italic and slightly faded** (the one allowed use of opacity on text besides status tints). A global `::placeholder` rule in each app's `index.css` sets the field's own text color at `opacity: 0.7` plus italic, so typed text and hints never look alike. Never add `placeholder:text-*`, `placeholder:italic`, or opacity per field.
- **Sentence case, never all caps.** Headings, card and modal titles, labels, and table headers capitalize only the first word and proper nouns (`System check`, `Color presets`, `Luna Connect`). No `uppercase` class and no wide tracking to fake it; `scan:colors` rejects `uppercase`. Acronyms keep their caps (`DNS`, `MFA`).

### Haptics (non-negotiable)

Every interaction is felt, through `haptic()` in `shared/ui/utils/haptics.js` (it honors the user's toggle). **Components own their haptics:** the `shared/ui` primitives (Button, CardButton, Toggle, Dropdown, CollapsibleSection, InfoHint/TermHint, ModalCard, ConfirmModal, `addToast`, `shakeElement()`, …) already fire them, so pages add none. Call `haptic()` directly only for custom surfaces (gestures, drag/drop, FAB snap, scrubbers), and put it inside any new reusable control.

| Preset | For |
|---|---|
| `selection` | tabs, segmented controls, nav links, table rows, checkboxes, dropdown items, thumbnails |
| `light` | small toggles, tooltip pins, search open/clear, accordions, pill actions |
| `medium` | card buttons, opening files/folders, lightbox, rescans |
| `heavy` | file drops |
| `rigid` | drag start, snap, edge resistance, long-press threshold |
| `success` / `warning` / `error` | outcomes / destructive prompts opening / validation and failures |

Sync with the animation. Never buzz on hover, scroll, or typing. Never double-buzz for one action.

## Git

- **`origin` (GitHub) and `forgejo` (gt.plainskill.net) are ONE repository, kept identical by a mirror.** Fetch, merge, and diff against the branch's upstream (usually `origin`) only; never treat them as divergent or remark that they match.
- **Push** to the upstream remote; the mirror copies it. Never dual-push commits or branches — it races the mirror. If a forge looks behind, wait.
- **Tags don't sync.** Push release tags to the forge the consumer fetches (Connect servers pull Forgejo), or deploy with `deploy.sh --head` / an explicit SHA.
- Conventional commits (`feat(scope): …`, `fix(scope): …`); branches `feat/`, `fix/`, `docs/`, `chore/`.

## Claude Code cloud environment

- The environment's **Setup script** box holds a copy of `.claude/cloud-setup.sh` — keep them in sync. It installs toolchains only (apt packages, Go 1.27, Rust 1.99, Android SDK, `fj`) to stay under the ~5 min cache limit; needs network access **Full**.
- `.claude/session-start.sh` (cloud only) starts Podman, seeds mock drives and mock Connect (`:18765`), then builds in the background. Wait until `/tmp/sol-session-setup.state` reads `done` before building or testing (log: `/tmp/sol-session-setup.log`).
- Forgejo auth is an environment **API credential** for `gt.plainskill.net` that the agent proxy attaches; the token is never in the session.

## Notes for agents

- **Go 1.27 is real** and every Go 1.27 image exists. Don't question it.
- **Early development, no existing users.** Nobody's data or habits are worth protecting yet, so this is a licence, not a limit: pick the mechanism that makes the product best, and change whatever stands in the way — schemas, concepts, APIs, pricing, provider setup. Don't design around preserving what exists.
  - **SQL:** no migrations or backwards compatibility unless asked. Rewrite the schema, drop the table, squash the migration; don't write a data-preserving path for rows nobody has.
  - **Everywhere else:** don't treat "it's already configured" or "that means re-doing X" as a reason to avoid the better option. If the best design means replacing a Stripe price, redrawing an API, or deleting a concept, say so and do that.
- **If you are confused by the user's instructions, or if they are unclear, ask the user clarifying questions** instead of guessing.
