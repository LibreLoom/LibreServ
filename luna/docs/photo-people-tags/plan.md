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

## Decisions to settle before Phase 0 ends

| Decision | Recommended default |
| --- | --- |
| Model licence | Block the feature unless both pretrained models pass licence review. Fallback is training on cleared data, which is expensive; do not ship research-only weights. |
| Opt-in | Off by default. An Admin turns it on from Photos -> People; the turn-on explains what is stored and on which drive. Turning it off stops work; deleting removes all of it. |
| Cross-drive identity | One house-wide `people` table in `luna.db`, holding names and links to drive-local anonymous face groups. Embeddings stay in drive microdbs. A moved disk keeps its faces and groups but loses the names until linked again; that matches how albums behave. |
| Who can do what | Any user who can view a photo may name or merge people their visible photos show. "Hide this person" is per user. Turning the feature on/off and deleting data is Admin. |
| Face scan resolution | Target 1024 px longest side for the face pass, 32 px minimum face size. Measure group-shot recall and Atom timing; drop to 800 or 640 on slow boxes only if the measured loss is acceptable. |
| Object tags | Decide after people ship. Prototype with existing TinyCLIP vectors first (days) before committing to a dedicated tagger. |

## What already exists to build on

| Piece | Where | Use for people |
| --- | --- | --- |
| ONNX worker pattern | `luna/os/clip/luna-clip.cpp`, `crates/lunad/src/files/content/clip.rs` | New `luna-face` worker, same sandbox, memory cap, readiness byte, failure rest, `LUNA_FACE_BIN` test override |
| Models pack | `luna/scripts/build-models-pack.sh`, `crates/lunad/src/packs.rs` | Pin the two face models by revision and sha256; ship in the OS image |
| Drive database | `crates/lunad/src/drives/drive_db.rs` | `photos`, `favorites`, `albums` live here; add `faces`, `face_scans`, `face_people` |
| Photo pipeline | `crates/lunad/src/photos/photos_indexer.rs`, `photos/mod.rs` | Change detection, renames, removals, excluded folders, read-only drives, progress pill |
| Background reader | `crates/lunad/src/files/content/indexer.rs` | Follow the same queue/pacing shape for the face pass |
| Photo API and access | `crates/lunad/src/api/photos.rs` | Same `can_view_photos_path` checks and member/guest JSON split |
| Gallery UI | `luna/web/src/pages/PhotosPage.jsx`, `components/photos/` | People row, filter sheet, lightbox info, search |
| Precedent for a model comparison | `luna/docs/research/tinyclip/` | Same kind of licence and measurement writeup for face models |

## How the face pipeline works

```text
photo pixels -> detector -> boxes + 5 landmarks -> aligned 112x112 crop -> embedder -> vector
vector -> compare with people -> assign silently | suggest | leave ungrouped
```

### The worker: `luna-face`

One program, same shape as `luna-clip`, linked against Alpine's ONNX Runtime and
started by lunad as `nobody` under an address-space cap (start with 512 MiB; both
models are small). It loads a detector (SCRFD/RetinaFace-class, int8) and an
embedder (ArcFace/MobileFaceNet-class, int8) once and serves one request at a time.
Unlike `luna-clip`, the reply is variable length, so the protocol needs a count.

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

### Resolution and decoding

The 640 px gallery thumb is enough for portraits but misses faces in group and
wide shots. The face pass works from the original at up to 1024 px. To avoid
decoding a HEIC or RAW twice, the photos indexer sends its already-decoded image
to the face worker when it is generating a thumbnail; a photo that already has a
thumbnail but no face scan is decoded once by the face pass. Faces under 32 px at
the scan size, or below the detector's confidence floor, are stored as "looked,
no usable faces"; they are not embedded.

### Models and licence gate

The model architectures are commodity; cleared pretrained weights are the risk.
Strong face embedders are usually trained on research-only identity datasets
(MS-Celeb-1M, Glint360K, VGGFace2 and similar), and some widely used ONNX packs
inherit research-only terms. Phase 0 follows the TinyCLIP comparison format:

- shortlist at least two detector and two embedder candidates whose model cards
  and training-data terms allow redistribution in a sold appliance;
- pin revisions and sha256 in `build-models-pack.sh`;
- record sizes, verification accuracy, licence and source in
  `docs/research/face-models/model-comparison.md` and in THIRD_PARTY notices;
- reject any candidate that cannot be shipped with the OS image.

If nothing clears, the feature stops before any UI work.

### Grouping and corrections

Grouping is arithmetic in Rust over rows in the drive microdb, not a network.

- Each face vector is compared by cosine similarity with existing groups.
- `ASSIGN_MIN` (silent assignment) and `SUGGEST_MIN` (offered in the naming UI)
  are per-model constants, calibrated and documented with the data behind them.
  Start conservative: a wrong merge is much worse than two groups of one person.
- Compare against the group's average / several members, not a single
  neighbour, so one lookalike cannot chain two people together.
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

- A group with no link is an unnamed cluster shown as one unnamed face stack. Once
  named, a `people` row is created and linked; merging two people relinks groups.
- Face crops are not stored as files. The UI draws a square crop from the existing
  640 px photo thumbnail using the stored box; the API serves the thumbnail with
  the usual access check.
- Cleanup must reuse the existing photo removal and rename hooks
  (`remove_indexed_path`, `rename_indexed_path`, album/cleanup walks) so a
  deleted, renamed or replaced photo leaves no faces, scans or dangling covers.
- No migrations: early development, add the tables in the schema.

## Indexing lifecycle

A new face scanner following `files/content/indexer.rs`:

- Enabled only after opt-in. It queues photos with no current `face_scans` row,
  oldest first, one at a time.
- Waits when free memory is low (use the same ~320 MiB floor as the content
  reader) and stops when a drive disappears.
- Read-only drives are visible but never scanned or written.
- Hidden folders, Luna's own folders and `.nomedia` exclusions keep applying.
- Videos and `.lunamailbak` photos are skipped.
- Per-photo timeout and cap on faces; failure records `error` in `face_scans` and
  retries with backoff, never blocking other photos.
- Progress appears in the existing Photos indexing pill ("Finding people in
  photos") while work remains. A system check row reports ready, off, missing
  models, too little memory, or paused after repeated worker failures.
- Turning the feature off stops new scans. "Delete face data" removes the drive
  tables, crops and house links/names/hides, and bumps a stored opt-in state so
  nothing restarts by accident.

## API

All routes use the same photo access checks as today; every count only includes
photos the caller can see. New or changed handlers in `api/photos.rs`:

- `GET /api/v1/photos/people` - named and unnamed groups the caller can see,
  visible photo count, cover face URL, hidden marker for the caller.
- `GET /api/v1/photos/people/:id` - a person's visible photo count and a link
  into the normal photo listing filter.
- `PUT /api/v1/photos/people/:id/name` - name or rename; creates a `people` row
  if the id is a local group.
- `POST /api/v1/photos/people/merge` - merge chosen people/groups; pins faces.
- `POST /api/v1/photos/people/:id/split` - move chosen faces to a new group.
- `POST /api/v1/photos/faces/:face/not-person` - detach from a person and block
  re-suggestion.
- `PUT /api/v1/photos/people/:id/hidden` - per-user show/hide.
- `PUT /api/v1/photos/people/settings` - Admin: enabled, delete-all.
- `GET /api/v1/photos` gains a `person` filter (and the filter-facets response
  gains visible people with counts); the search path matches person names at
  the name tier so it stays fast.
- `GET /api/v1/photos/:id` gains the visible face boxes and their person names
  for the lightbox. Public album responses stay unchanged.

## UI

- **People row** at the top of Photos: face circles with names (or a stack for
  unnamed groups), plus a "Show all" view. Hidden people are left out. Empty
  state offers to turn finding people on and explains what is stored.
- **Person view**: the existing photo grid filtered by person, with rename, merge,
  hide and delete actions in a small menu.
- **Naming flow**: type a name; while typing or after saving, show likely
  matching unnamed faces and groups ("Looks like the same person") with merge.
- **Lightbox**: face tags in the info panel and tappable faces on the photo to
  name or open that person. Same rule for known and unnamed faces.
- **Filter sheet**: a People section with visible names and counts.
- **Search**: gallery free-text search matches people names without a model pass.
- **Settings**: the on/off, explanation and delete-all live in the Photos People
  area, not a new Settings category unless placement testing says otherwise.
- All copy follows the plain-language rules: one short sentence, no biometrics
  jargon, say what is stored and that it never leaves Luna.

## Privacy and access rules

- Face vectors, boxes and group links stay in the drive microdb; names and links
  live in `luna.db`. Neither is sent to Connect, backups make of the box, or any
  network request.
- A person's visible photo count and cover come only from photos the caller may
  see; naming through a photo in a restricted folder must not reveal that folder
  exists.
- Guests and public album links never receive people fields, face boxes or names.
  The guest projection in `photos/mod.rs` keeps serializing only media metadata.
- Excluded and hidden folders are never scanned. Deleting a photo removes its
  face rows through the normal cleanup path; password-protected drives that are
  locked are not scanned or queried.
- The delete-all path must be tested as a complete erasure: drive tables, house
  links, names, hides, in-memory caches.

## Verification and measurement

- **Daemon tests**: grouping math and threshold bands, chaining guard, pinned
  corrections across rescans and model bumps, merge/split/not-person, rename and
  remove cleanup, hidden/excluded and read-only drives, per-user visibility and
  guest responses, enable/delete lifecycle. Use a stub `luna-face` worker via
  `LUNA_FACE_BIN` for pipeline and API tests.
- **Web tests**: People row, naming and merge flow, hide, filter sheet, lightbox
  faces, search matching a person name, empty/off states, contrast checks. Run
  `npm run scan:colors` after UI work.
- **Calibration**: a small harness and a private household-like photo set (not
  committed) plus openly licensed faces, measuring verification separation and
  cluster precision/recall by threshold, including children, glasses, profiles
  and multi-year gaps. Record chosen thresholds and sample sizes in
  `docs/research/face-models/`.
- **Hardware timing**: per-photo cost and first-pass time for 1,000 and 20,000
  photos on the test PC and a Wyse 3040 (2 GB). Check the models-pack addition
  against the OS image slot budget.
- **Checks**: `./ci check -r` after edits; a full `./ci run -p luna` only when
  authorized. Update `search-content-design.md` for people-name matching in
  search and add model licences to third-party notices.

## Phases and rough size

Single experienced developer, estimate ranges; the model work is a small part.

| Phase | Work | Rough size |
| --- | --- | --- |
| 0 | Candidate models, licence review, ONNX exports, pinned pack entries, comparison doc | 2-4 days plus licence review |
| 1 | `luna-face` worker, protocol, sandbox wiring, stub worker, pack build | 4-6 days |
| 2 | Face tables, scanner lifecycle, opt-in, settings, progress and health rows | 4-6 days |
| 3 | Grouping, thresholds, pinned corrections, model-upgrade matching, API and access checks | 7-10 days |
| 4 | People row, person view, naming and merge flow, lightbox, filter, search | 5-8 days |
| 5 | Privacy/erasure paths, calibration harness, tuning on real photos, hardware timing, tests, docs | 6-10 days |
| 6 | Later, optional: object tags | 2-4 weeks |

Total for people: roughly **6-10 weeks**, dominated by calibration, corrections
and access/privacy edge cases. Object tags share the tag tables, scanner, filter
and correction UI, and have no clustering, naming or biometric rules. First check
whether they earn their place next to existing photo search:

- **Cheap prototype:** reuse `photo_vecs` and the existing text encoder to score
  a curated tag list against every indexed photo, no new model or image pass.
  Days of work, mediocre precision, enough to judge value.
- **If it earns its place:** a dedicated multi-label tagger on the 640 px
  thumbnail, curated vocabulary, per-tag thresholds, a Things section in the
  filter sheet, per-tag user remove/block, and optional boxes for "this dog".
  Manual tags can ride the same tables and are about a week on their own.

## Open questions

- Do people need a "photos of Emma and Maya together" filter, or is one person
  at a time enough for v1? One is simpler.
- Should unnamed groups expire or be capped so a library of strangers does not
  fill the People row? Show only groups above a small size threshold and let
  the rest stay ungrouped.
- Should people be available in file search results too, or only the gallery?
- Is a prompt on first opening Photos enough to discover the feature, given it
  stays off until turned on?
