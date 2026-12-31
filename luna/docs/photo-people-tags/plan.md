# People and things in Photos: plan

Status: proposed; nothing implemented. This covers automatic person tagging first,
the shared tag plumbing, and object tags after it. The face pipeline is described
in enough detail to build against; numbers marked "measure" need calibration with
the chosen models before they become constants.

## Goal

Photos answers "show me photos of Emma" and lets someone name a face once, then
find that person across the library without typing search words. Search by what a
photo shows stays as it is; people add what search cannot do: telling two people
apart and matching one face against every photo.

Later, the same machinery can filter photos by things they show (dog, beach,
birthday cake), if that still seems worth building after people ship.

## Not doing

- No cloud, no uploaded face data, no external API. Everything runs on the box.
- No guessing names from mail, contacts, signed-in users, or file names. A person
  is named only by someone typing a name.
- No estimated age, gender, emotion, or ethnicity. The models answer only "are
  these two faces the same person".
- No people, face boxes, or names in public album links, guest share pages, CSV
  exports, or any response that already strips drive coordinates.
- Videos are not face-indexed in v1. That needs frame sampling and doubles the
  worker work; revisit after photos.
- Photos inside `.lunamailbak` email backups are skipped in v1 (they do not exist
  as drive files and would pull mail attachments into biometric processing).

## Settled decisions

| Decision | Choice |
| --- | --- |
| On or off | On by default on every Luna. Admin-only switch in Settings -> Security (and the People menu) turns it off. Turning off stops scanning and hides the People UI but keeps existing faces, groups and names; a separate Admin-only Delete face data action erases them. |
| Notice | Quiet background. No first-run notice or modal; people appear as groups form, with the switch in Settings -> Security and the People menu. |
| Model licence | Block the feature unless both pretrained models pass licence review. Fallback is training on cleared data, which is expensive; do not ship research-only weights. |
| Hardware baseline | Everything, including face scanning, must work on a 1 GB box. Do not set a 2 GB floor or skip low-memory boxes. |
| Cross-drive identity | One named person across all drives the viewer can see. Names and links live in `luna.db`; embeddings and anonymous groups stay in each drive microdb. A moved disk keeps its faces and groups but loses the names until linked again. |
| Who can name | Only picture editors: a user with Write access to the photos being changed. Viewers can see people, hide people for themselves, and filter by them, but cannot name, merge or split. |
| Who can turn off / delete | Admin only. |
| People filter | Several people at once in v1: pick two or more and see photos showing all of them. |
| Unnamed groups | Unnamed stacks show in the People row only once at least two faces cluster together. The all-people view has no cap: it lists every unnamed group of 2+ faces and lone ungrouped faces at the end. |
| Hide for me | Any viewer can hide a person for themselves; naming and grouping stay editor-only. |
| Names in search | Typing a person's name matches their photos in Photos search and in the main file search bar. In the main search they appear as ordinary photo results, with no separate people row or chip. |
| Face scan input | Pick the largest scan input that fits 1 GB comfortably, measured. Start at 640 px longest side and test 800 and 1024 on a 1 GB box; adopt the biggest that leaves headroom. |

## What already exists to build on

| Piece | Where | Use for people |
| --- | --- | --- |
| ONNX worker pattern | `luna/os/clip/luna-clip.cpp`, `crates/lunad/src/files/content/clip.rs` | New `luna-face` worker, same sandbox, memory cap, readiness byte, failure rest, `LUNA_FACE_BIN` test override |
| Models pack | `luna/scripts/build-models-pack.sh`, `crates/lunad/src/packs.rs` | Pin the two face models by revision and sha256; ship in the OS image |
| Drive database | `crates/lunad/src/drives/drive_db.rs` | `photos`, `favorites`, `albums` live here; add `faces`, `face_scans`, `face_groups` |
| Photo pipeline | `crates/lunad/src/photos/photos_indexer.rs`, `photos/mod.rs` | Change detection, renames, removals, excluded folders, read-only drives, progress pill |
| Background reader | `crates/lunad/src/files/content/indexer.rs` | Follow the same queue/pacing shape for the face pass |
| Memory budgeting | `crates/lunad/src/budget.rs` | Same free-memory checks that pace content reading, tuned for 1 GB boxes |
| Photo API and access | `crates/lunad/src/api/photos.rs` | Same `can_view_photos_path` checks and member/guest JSON split |
| Photos search | `crates/lunad/src/api/search.rs`, `files/search.rs` | Match person names in Photos and the main search bar |
| Gallery UI | `luna/web/src/pages/PhotosPage.jsx`, `components/photos/` | People row, filter sheet, lightbox info, search |
| Precedent for a model comparison | `luna/docs/research/tinyclip/` | Same kind of licence and measurement writeup for face models |

## How the face pipeline works

```text
photo pixels -> detector -> boxes + 5 landmarks -> aligned 112x112 crop -> embedder -> vector
vector -> compare with people -> assign silently | suggest | leave ungrouped
```

### The worker: `luna-face`

One program, same shape as `luna-clip`, linked against Alpine's ONNX Runtime and
started by lunad as `nobody` under an address-space cap sized for a 1 GB box.
It loads a detector (SCRFD/RetinaFace-class, int8) and an embedder
(ArcFace/MobileFaceNet-class, int8) once and serves one request at a time. Unlike
`luna-clip`, the reply is variable length, so the protocol needs a count.

- Request from lunad: width, height, then RGB8 pixels, no alpha (or the
  preprocessed float tensor, whichever calibration prefers). lunad does file
  decoding and resizing with the code it already has, and sends only pixels.
- Worker: detect, non-maximum suppression, cap at 32 faces, align each face to
  112x112 using its landmarks, embed, L2-normalise.
- Reply: face count, then per face: normalised box `x1 y1 x2 y2` (0..1 of the
  sent image), confidence, and the embedding (int8 quantised with a float scale,
  or float32 at first; decide in calibration).
- Failures follow `clip.rs`: non-zero exit on a bad request, lunad restarts the
  worker, three failed starts in a row pause people indexing for 30 minutes and
  surface it in the system check. `LUNA_FACE_BIN` lets daemon tests use a stub
  worker with deterministic boxes and vectors, so no test needs a real model.

### Resolution, memory and decoding

The memory budget is 1 GB total, so the worker and the image decode cannot both
be large. The models are small and the worker cap stays tight; lunad decodes and
shrinks the photo, the worker holds one resized image at a time, and the face
pass stops while free memory is below its floor. Calibration measures peak RSS on
a 1 GB box and sets the input size, worker cap and free-memory floor together.

The scan input is deliberately smaller than a camera original; faces in wide and
group shots may be missed. That trade is accepted so the feature works on every
box. Detection runs on the original decoded at the scan input size, not on the
640 px gallery thumb, unless measurement says the thumb is free and sufficient.
When the photos indexer is already decoding an original for a thumbnail, it hands
the same decoded image to the face pass to avoid a second HEIC/RAW decode. A photo
that already has a thumbnail but no face scan is decoded once by the face pass.
Faces under the minimum face size at the scan size, or below the detector's
confidence floor, count as "looked, no usable faces" and are not embedded.

### Models and licence gate

The model architectures are commodity; cleared pretrained weights are the risk.
Strong face embedders are usually trained on research-only identity datasets
(MS-Celeb-1M, Glint360K, VGGFace2 and similar), and some widely used ONNX packs
inherit research-only terms. Phase 0 follows the TinyCLIP comparison format:

- shortlist at least two detector and two embedder candidates whose model cards
  and training-data terms allow redistribution in a sold appliance, and whose
  memory and CPU cost fit a 1 GB box;
- pin revisions and sha256 in `build-models-pack.sh`;
- record sizes, verification accuracy, licence and source in
  `docs/research/face-models/model-comparison.md` and in THIRD_PARTY notices;
- reject any candidate that cannot be shipped with the OS image.

If nothing clears, the feature stops before any UI work.

### Grouping and corrections

Grouping is arithmetic in Rust over rows in the drive microdb, not a network.

- Each face vector is compared by cosine similarity with existing groups.
- `ASSIGN_MIN` (silent assignment) and `SUGGEST_MIN` (offered when naming) are
  per-model constants, calibrated and documented with the data behind them. Start
  conservative: a wrong merge is much worse than two groups of one person.
- Compare against the group's average / several members, not a single neighbour,
  so one lookalike cannot chain two people together.
- A face matching no group starts an unnamed group. Unnamed groups can merge with
  each other by the same rule; named or user-touched groups are never merged or
  split automatically, though new faces may still be assigned to them.
- User actions are pinned:
  - naming a group sets `source = 'user'` on its faces;
  - merging joins groups and pins the result;
  - "not this person" detaches the face and records a cannot-link so it is not
    offered to that group again;
  - split moves selected faces to a new pinned group;
  - hide is per user and only affects what that user sees, not grouping.
- `FACE_VERSION` covers model files, preprocessing, input size and scan recipe.
  When it changes, photos are rescanned. Unnamed groups are rebuilt. For pinned
  groups, old faces are matched to new detections by box overlap (IoU) and keep
  their person; a user decision is never silently dropped. This path needs tests
  as careful as rename and removal.

## Storage

Drive microdb (`drives/drive_db.rs`), so vectors and scan state stay on the drive
and inside drive encryption:

```sql
CREATE TABLE IF NOT EXISTS face_scans (
    path TEXT PRIMARY KEY,
    size INTEGER NOT NULL,
    mtime INTEGER NOT NULL,
    version INTEGER NOT NULL,
    -- faces found, 0 for none, NULL when the scan failed
    count INTEGER,
    error TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS faces (
    path TEXT NOT NULL,
    idx INTEGER NOT NULL,
    size INTEGER NOT NULL,
    mtime INTEGER NOT NULL,
    version INTEGER NOT NULL,
    x1 REAL NOT NULL, y1 REAL NOT NULL, x2 REAL NOT NULL, y2 REAL NOT NULL,
    score REAL NOT NULL,
    embedding BLOB NOT NULL,
    -- local anonymous group; NULL until assigned
    group_id TEXT,
    source TEXT NOT NULL DEFAULT 'auto',     -- 'auto' | 'user'
    PRIMARY KEY (path, idx)
);
CREATE INDEX IF NOT EXISTS faces_group ON faces(group_id);

CREATE TABLE IF NOT EXISTS face_groups (
    id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    -- representative face crop
    cover_path TEXT NOT NULL DEFAULT '',
    cover_idx INTEGER NOT NULL DEFAULT 0
);
```

House database (`luna.db`):

```sql
CREATE TABLE IF NOT EXISTS people (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS person_links (
    person_id TEXT NOT NULL,
    drive_id TEXT NOT NULL,
    group_id TEXT NOT NULL,
    PRIMARY KEY (person_id, drive_id, group_id)
);
CREATE TABLE IF NOT EXISTS person_hidden (
    user_id TEXT NOT NULL,
    person_id TEXT NOT NULL,
    PRIMARY KEY (user_id, person_id)
);
```

- A group with no link is an unnamed cluster shown as one unnamed face stack in
  the all-people view. Once named, a `people` row is created and linked; merging
  two people relinks groups. The People row shows an unnamed stack only when at
  least two faces are in it.
- Face crops are not stored as files. The UI draws a square crop from the existing
  640 px photo thumbnail using the stored box; the API serves the thumbnail with
  the usual access check.
- Cleanup must reuse the existing photo removal and rename hooks
  (`remove_indexed_path`, `rename_indexed_path`, album/cleanup walks) so a
  deleted, renamed or replaced photo leaves no faces, scans or dangling covers.
- No migrations: early development, add the tables in the schema. Also store the
  enabled flag in `luna.db` (default true) so an Admin turning it off survives
  restarts.

## Indexing lifecycle

A new face scanner following `files/content/indexer.rs`:

- Starts by default. Once photos are indexed, the scanner queues photos with no
  current `face_scans` row, oldest first, one at a time.
- Pauses while free memory is below the measured floor; must stay inside a 1 GB
  box with lunad, the web UI and the OS running. Stops when a drive disappears.
- Read-only drives are visible but never scanned or written.
- Hidden folders, Luna's own folders and `.nomedia` exclusions keep applying.
- Videos and `.lunamailbak` photos are skipped.
- Per-photo timeout and cap on faces; failure records `error` in `face_scans` and
  retries with backoff, never blocking other photos.
- Quiet progress: no banner or prompt. The People view and the existing indexing
  status show a brief "Finding people in photos" line while work remains. A
  system check row reports ready, off, missing models, too little memory, or
  paused after repeated worker failures.
- Turning the feature off (Admin) stops new scans and hides the People UI; faces,
  groups and names stay in the databases so turning it back on resumes without
  rescanning. Delete face data removes the drive tables, crops and house
  links/names/hides, and leaves the feature off until an Admin turns it on again.

## API

All routes use the same photo access checks as today; every count only includes
photos the caller can see. New or changed handlers in `api/photos.rs` and
`api/search.rs`:

- `GET /api/v1/photos/people` - named people and unnamed groups of at least two
  faces the caller can see, visible photo count, cover face URL, hidden marker
  for the caller. All-people view also returns lone ungrouped faces.
- `GET /api/v1/photos/people/:id` - a person's visible photo count and a link
  into the normal photo listing filter.
- `PUT /api/v1/photos/people/:id/name` - name or rename; creates a `people` row
  if the id is a local group. Requires Write access to the photos being changed.
- `POST /api/v1/photos/people/merge` - merge chosen people/groups; pins faces.
  Requires Write access to the photos being changed.
- `POST /api/v1/photos/people/:id/split` - move chosen faces to a new group.
  Requires Write access to the faces being split.
- `POST /api/v1/photos/faces/:face/not-person` - detach from a person and block
  re-suggestion. Requires Write access to that photo.
- `PUT /api/v1/photos/people/:id/hidden` - per-user show/hide for any viewer.
- `GET /api/v1/photos/people/settings` - Admin: enabled state, whether face
  data exists, and scan status for the Settings card.
  `PUT /api/v1/photos/people/settings` - Admin: enabled (default true).
  `DELETE /api/v1/photos/people` - Admin: delete face data.
- `GET /api/v1/photos` gains a `person` filter accepting several ids (photos
  showing all of them); filter-facets returns visible people with counts. The
  `q` path matches person names at the name tier so it stays fast in Photos.
  `api/search.rs` runs the same name match so the main search bar finds their
  photos.
- `GET /api/v1/photos/:id` gains the visible face boxes and their person names
  for the lightbox, plus whether the caller may edit them. Public album responses
  stay unchanged.

## Visual structure

People uses the shapes Photos already has: cards, pill buttons, the album-card
grid and the pushed detail header with Back. It adds no top-level page, no new
toolbar segment and no new Settings category. Surfaces, type, spacing, icons and
motion come only from the Simplex Mono tokens and `shared/ui` primitives.

### Where People sits in Photos

Keep the four toolbar segments (Library, Albums, Places, Favorites). People is a
shelf in Library plus two pushed detail views, using the same pattern as an
opened album (Back button in the detail-chrome row, browser Back returns to
Library):

```text
[search | index chip | filters | Library  Albums  Places  Favorites]
[active filter chips]
[People row]                         only in Library, no search/filters,
[On this day pill]                   feature on, and at least one group
[photo timeline grid]
```

- The People row sits above the On this day pill and timeline. It is hidden
  while search text or any filter is active, on the Albums, Places and Favorites
  segments, inside an album or duplicate view, and when the feature is off or
  there are no groups. No placeholder, skeleton or empty card ever stands in for
  it.
- When the feature is off, every People surface disappears for everyone. The
  way back on is the Admin-only **People in photos** SettingsCard in Settings ->
  Security (see below), also linked from the People menu while on.
- People, Person, naming, merge and face-editing views use the existing
  detail-chrome Back pattern. No new route is needed for a person.

### People row

```text
┌ People                                                   Show all > ┐
│  (Emma)   (Maya)   (stack)   (Liam)                                │
│   Emma    Maya     Add name   Liam                                 │
└────────────────────────────────────────────────────────────────────┘
```

- One `surface-secondary` rounded-large-element card, the same layer as other
  Photos shelves. Heading row: `People` in regular-weight mono, and a ghost
  `Show all` button with a trailing ChevronRight (flow action).
- A horizontal scrolling row of face tiles, no wrapping, no count badge. Named
  tile: 56 px circle on phones, 64 px on desktop; name below in mono text-xs,
  one line, truncated, full name in `aria-label` and title. Unnamed tile (group
  of 2+ faces): two or three overlapping face circles separated by a surface ring,
  label `Add name` in secondary text.
- The whole tile is one button-like control with `selection` haptic and press
  scale (shrink in place, never translate). Named opens Person view; unnamed
  opens the naming sheet. Hidden people do not appear.
- The row arrives late with `m-late`; hover keeps the surface still and only
  changes border color instantly. It owns no page-level haptics.

### People view ("Show all")

- Pushed Library detail: detail-chrome row with Back, title `People`, and a
  search pill on the right (below the Back row on phones). The search field
  matches the toolbar search pill: surface-secondary shell, surface-primary
  field, Search icon, X clear, Escape clears. It filters people cards by name;
  unnamed groups are hidden while a query is typed.
- Card grid mirrors AlbumsPanel: two columns on phones, three on small tablets,
  four on desktop, gap-4. Card shell `rounded-large-element surface-secondary
  overflow-hidden`; square cover area `aspect-square surface-primary` with a
  large circular FaceCrop centered (named: one face; unnamed: overlapping stack).
  Below, a `p-3` strip: name in mono text-sm truncated, or `Add name` for an
  unnamed group, then the visible count in text-xs (`12 photos`).
- Named card opens Person view; unnamed card opens the naming sheet. Hidden
  people are omitted. When the caller has hidden people, a quiet `Show hidden
  people (N)` button sits under the grid; it reveals those cards with a `Hidden`
  pill and a `Show` action. Search with no matches uses the Photos EmptyState:
  Users icon, `No people match`, one sentence, and a Clear search button.
- The view has no cap: named people first (by count descending, then name),
  unnamed groups of 2+, then lone ungrouped faces at the end.

### Person view

- Pushed detail with the normal photo timeline grid below (same open, select,
  favorite, lightbox behavior).
- Header in the detail-chrome row: Back, 32 px FaceCrop, person's name in mono,
  and the visible photo count in secondary text (`42 photos`). On the right,
  editing actions render only for picture editors: `Rename` (Pencil), `Faces`
  (Users), `Merge` (GitMerge). Every viewer sees `Hide for me` (EyeOff). An Admin
  gets a MoreHorizontal menu holding `Turn off people` and `Delete face data`.
  Labeled buttons carry their icon at `ICON_SIZE.sm`; actions wrap on phones.
- Scale: this is the only place with destructive Admin actions, so they stay
  behind the overflow menu, not beside the normal edits. People with read-only
  access see Back and Hide for me only.
- Rename opens the naming sheet in rename mode. Merge opens the merge modal.
  Faces opens the face picker for splitting faces out of this person. Hide closes
  the view, drops the person from this user's People surfaces, and confirms with
  a short toast pointing to Hidden people.

### Naming sheet

```text
┌ Name this person ──────────────────────────────────────── x ┐
│  (face)  Unnamed group · 12 photos                          │
│  Name                                                       │
│  [                                                        ] │
│  Looks like the same person                                 │
│  ┌ (face) Emma             12 photos              [Merge] ┐ │
│  └ (face) Unnamed group     4 photos              [Merge] ┘ │
│  Names stay on this Luna.                                   │
│                                        [Cancel]  [Save]     │
└─────────────────────────────────────────────────────────────┘
```

- ModalCard titled `Name this person` (`Rename person` when renaming), opened
  over Photos or above the lightbox with the same z-index rule as other dialogs.
  It is only reachable by picture editors.
- Identity row: 64 px FaceCrop, `Unnamed group` (or current name) and visible
  photo count in secondary text. Then a FieldLabel `Name` and a single-line
  input following the AddToAlbumModal field pattern, auto-focused, no
  placeholder. Helper sentence at the bottom: `Names stay on this Luna.`
- Suggestion block appears only while at least one candidate exists: heading
  `Looks like the same person` and up to three rows, each a face circle, name
  (`Unnamed group` when unnamed) in mono, visible count, and a trailing `Merge`
  button. Merging joins the group into the suggested person or unnamed group and
  closes the sheet with a toast such as `Merged with Emma` (name wrapped in
  InlinePill because it sits inside a sentence).
- Footer: Cancel (X) and Save (Save). Save stays disabled for a blank name;
  while saving, a spinner overlays the label in place. Failures show inline at
  the top of the modal, never as a bare toast.

### Merge and face picker modals

- **Merge with another person**: ModalCard titled `Merge with another person`,
  helper line `Both sets of photos will appear under one name.`, a Find a person
  search field, and a scrollable list of other visible named people (face circle,
  name, count, trailing `Merge` button). Unnamed groups are not merge targets
  here; naming them first is the normal path. No matches shows one inline line.
- **Faces of a person**: ModalCard title using the person's name (name in mono,
  no quotation marks), helper line `Pick faces that belong to someone else.`,
  and a scrollable grid of circular face tiles from photos the editor may edit.
  Selected tiles show an accent ring and Check badge; unselected show a plain
  ring. Footer: Cancel (X) and `Remove from Emma` (UserX; name as InlinePill if
  it sits in the label sentence, otherwise title holds the value). Removal
  splits those faces out and returns them to unnamed grouping. This is the only
  split UI.

### Lightbox and info panel

- **Info panel**: insert a `People` Section (Users icon, same Section component)
  first in PhotoInfoBody, above Where. Rows are face circles (32 px), name in
  mono text-sm, and a secondary action:
  - named face: tapping the row opens that person (or their view); for editors a
    trailing UserX icon button with tooltip and aria-label `Not Emma` removes the
    face from that person;
  - unnamed face: row label `Add name` opens the naming sheet above the
    lightbox;
  - hidden people are left out of this user's rows and face labels.
- **Face boxes on the photo** (desktop, while the info panel is open): transparent
  buttons positioned over each face inside the same zoomable pane so they scale
  and pan with the image. Each box uses a 2 px accent ring and a rounded-chip
  corner with a small surface-secondary pill label (`Emma`, or `Add name`). Taps
  open the person or the naming sheet; keyboard focus reaches every box and its
  aria-label names the person (`Emma, in this photo`) or the action (`Name this
  face`). Boxes are not drawn for neighboring transit panes, in slideshow, or in
  guest and public album mode. Outside boxes, zoom and swipe behave unchanged.
- **Phones**: the info panel is a modal sheet covering the photo, so boxes on the
  photo would sit behind the sheet and be too small to hit. On phones the People
  rows in the sheet are the tap target; no face overlay renders there. Same rows,
  same naming sheet, same `Not Emma` action.
- **Guest and public album links**: no People section, no face boxes, no names,
  no controls.

### Filter sheet and toolbar chips

- A new `People` section sits in PhotosFilterSheet after When and before Where,
  so it is visible before the tall map section. It is omitted entirely when the
  feature is off or the caller sees no named people; unnamed groups and hidden
  people are not listed.
- Visual: section card (surface-primary, same `sectionClass`), heading `People`
  in mono, one helper sentence `Luna shows photos that include everyone you
  pick.`, then wrapping pill chips matching the Look section style. Each chip
  holds a 24 px FaceCrop, the name, and its count in text-xs; selected chips use
  the active secondary style with `aria-pressed`. Long lists scroll inside a
  short max-height area; a `Clear` button (X) appears when anything is picked.
- Toolbar: one combined chip label `People: Emma and Maya` (joined with `and`,
  truncated like other chips) with the standard pill remove control; removing it
  clears all people. A person filter counts as one active filter for the Filters
  badge and the detail-chrome title. Saved filters store person ids, so renames
  keep working and deleted people drop out quietly.

### Search

- Photos free-text search and the main search bar match people names at the name
  tier with no new UI block. Matching photos are ordinary photo results; the main
  file search gets no people row, column or chip.

### Admin controls and Settings

- New Admin-only `People in photos` SettingsCard in Settings -> Security, built
  from SettingsCard/SettingsRow so settings search indexes it automatically.
  Rows: `Find people in photos` (Toggle, on by default; turning off opens the Turn
  off confirmation) with a one-sentence description, and `Delete face data`
  (Trash2 button, accent danger styling) opening the delete confirmation. This
  card is the permanent home for the controls and the only way back on when the
  feature is off.
- In the Person view overflow menu an Admin also gets `Turn off people` and
  `Delete face data`, using the same two confirm dialogs.
- **Turn off people** ConfirmModal: title `Turn off people`; body `Luna will stop
  finding people in new photos. People and names already in Photos stay there.`
  Cancel (X) and Turn off (Power). Turning off never deletes data.
- **Delete face data** ConfirmModal: title `Delete face data`; body `This
  removes every face and name from every drive on this Luna. Photos stay as they
  are.` Cancel (X) and Delete face data (Trash2, accent variant). On success the
  People views close, any People filter chips are cleared, and all People
  queries are invalidated.
- A system check row in the existing SystemChecksCard reports ready, off, missing
  model, low memory, or paused after repeated worker failures.

### States, motion, accessibility and files

- **Loading**: first paint never animates; the People row fades in with `m-late`
  when its data arrives. No skeletons. A failed People fetch hides the shelf
  quietly (photos still work); a failed save shows inline in its modal.
- **Scanning**: the existing toolbar ProgressStatusChip shows `Finding people`
  with a count or `N left` while the scan runs; Person and People views may show
  the same quiet line. No banners or popups.
- **Motion and haptics**: use only `m-late`, `m-expand` (filter chips), ModalCard's
  own dialog motion, and the existing panel animations; no new keyframes or shadows.
  Face tiles, face boxes and face picker tiles are new reusable controls and own
  their `selection` haptic inside the control; shared Button/CardButton/ModalCard/
  Toggle/ConfirmModal keep their own haptics. Hover never moves or transitions.
  Press shrinks in place. Reduced motion comes from the global path.
- **Accessibility**: decorative face crops use empty alt beside visible text;
  icon-only actions (Not Emma, Show hidden people reveal, admin menu) carry
  tooltips and aria-labels; focus order flows Back, search, cards/rows, actions;
  dialogs move and restore focus via existing primitives; selected chips expose
  `aria-pressed`; counts and names use full tokens with no opacity or uppercase.
- **Copy**: all plain-language rules apply: sentence case, one short sentence per
  hint, names inside sentences wrapped in InlinePill, no biometrics jargon, no
  Unicode arrows.
- **Proposed files**: `components/photos/FaceCrop.jsx` (crop from an existing
  thumbnail and stored box), `PeopleRow.jsx`, `PeopleView.jsx`,
  `NamePersonModal.jsx`, `MergePeopleModal.jsx`, `PersonFacesModal.jsx`,
  `FaceOverlay.jsx`; extend `PhotosPage.jsx` (view state and filter),
  `PhotoLightbox.jsx`, `PhotoInfoPanel.jsx`, `PhotosFilterSheet.jsx` (filter state,
  chips and People section), `PhotoIndexStatus.jsx`; add `PeopleSettingsCard.jsx`
  under Settings -> Security. Use ConfirmModal, ModalCard, EmptyState, Card,
  Button, FieldLabel, Tooltip, InfoHint and InlinePill from `shared/ui`; do not
  fork them.

## Privacy and access rules

- Face vectors, boxes and group links stay in the drive microdb; names and links
  live in `luna.db`. Neither is sent to Connect, backups make of the box, or any
  network request.
- A person's visible photo count and cover come only from photos the caller may
  see; naming or splitting through a photo in a restricted folder must not reveal
  that folder exists. Only users with Write access to the photos being changed
  can change names, merges and splits; everyone else sees people read-only.
- Guests and public album links never receive people fields, face boxes or names.
  The guest projection in `photos/mod.rs` keeps serializing only media metadata.
- Excluded and hidden folders are never scanned. Deleting a photo removes its
  face rows through the normal cleanup path; locked drives are not scanned or
  queried.
- The delete-all path must be tested as a complete erasure: drive tables, house
  links, names, hides, in-memory caches.

## Verification and measurement

- **Daemon tests**: grouping math and threshold bands, chaining guard, pinned
  corrections across rescans and model bumps, merge/split/not-person, Write-access
  checks on every edit route, multi-person AND filter, rename and remove cleanup,
  hidden/excluded and read-only drives, per-user visibility, guest responses,
  on-by-default and off/delete lifecycle. Use a stub `luna-face` worker via
  `LUNA_FACE_BIN` for pipeline and API tests.
- **Web tests**: People row, People view with search and hidden-people reveal,
  naming and merge flow, person view with editor-only controls, face picker
  split, hide, multi-person filter and saved filters, lightbox People section
  and desktop face overlay, mobile sheet rows, Admin Settings card and both
  confirm dialogs, search matching a person name, empty/off states, contrast
  checks. Run `npm run scan:colors` after UI work; every new component/page gets
  a render test so contrast and surface checks cover it.
- **Calibration**: a small harness and a private household-like photo set (not
  committed) plus openly licensed faces, measuring verification separation and
  cluster precision/recall by threshold, including children, glasses, profiles
  and multi-year gaps. Record chosen thresholds and sample sizes in
  `docs/research/face-models/`.
- **Hardware**: peak memory and per-photo cost on a 1 GB box (the baseline every
  box must meet), then timing for 1,000 and 20,000 photos there and on the test
  PC. Tune scan input, worker cap and free-memory floor to fit 1 GB with headroom.
  Check the models-pack addition against the OS image slot budget.
- **Checks**: `./ci check -r` after edits; a full `./ci run -p luna` only when
  authorized. Update `search-content-design.md` for people-name matching in
  search and add model licences to third-party notices.

## Phases and rough size

Single experienced developer, estimate ranges; the model work is a small part.

| Phase | Work | Rough size |
| --- | --- | --- |
| 0 | Candidate models, licence review, ONNX exports, pinned pack entries, comparison doc | 2-4 days plus licence review |
| 1 | `luna-face` worker, protocol, sandbox wiring, stub worker, pack build | 4-6 days |
| 2 | Face tables, scanner lifecycle, on-by-default with Admin off and delete, quiet progress and health rows | 4-6 days |
| 3 | Grouping, thresholds, pinned corrections, model-upgrade matching, multi-person filter, name search in Photos and main search, API and Write-access checks | 8-11 days |
| 4 | People row and People view, person view, naming, merge and face picker modals, editor-only controls, lightbox People section and overlay, multi-person filter and chips, saved filters, Settings -> Security card, dialogs, search | 6-9 days |
| 5 | Privacy/erasure paths, calibration harness, tuning on real photos, 1 GB hardware tuning and timing, tests, docs | 7-11 days |
| 6 | Later, optional: object tags | 2-4 weeks |

Total for people: roughly **6-10 weeks**, dominated by calibration, corrections,
access rules and making it fit a 1 GB box. Object tags share the tag tables,
scanner, filter and correction UI, and have no clustering, naming or biometric
rules. First check whether they earn their place next to existing photo search:

- **Cheap prototype:** reuse `photo_vecs` and the existing text encoder to score
  a curated tag list against every indexed photo, no new model or image pass.
  Days of work, mediocre precision, enough to judge value.
- **If it earns its place:** a dedicated multi-label tagger on the 640 px
  thumbnail, curated vocabulary, per-tag thresholds, a Things section in the
  filter sheet, per-tag user remove/block, and optional boxes for "this dog".
  Manual tags can ride the same tables and are about a week on their own.

## Open questions

- Go/no-go on object tags once people ships. Everything else in this plan is
  settled as of the decisions table above.
