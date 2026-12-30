# EuroOffice on Luna

Luna opens office files in the browser with **EuroOffice only**. There is no
built-in Luna office editor — and no Document Server. The editor runs entirely
client-side; lunad is a thin storage + collaboration relay.

## How it works

1. Opening a supported office file mounts `OfficeEditor` in the fullscreen
   shell immediately — there is no pre-flight probe. Which formats count is
   defined by `OFFICE_FORMATS` in `web/src/lib/fileKinds.js`: every ext there
   is verified by a real `x2t.wasm` conversion in
   `web/src/components/files/office/x2tFormats.test.js` (the api.js
   "supported types" regex advertises ~100 exts, but most of those
   converters aren't in the shipped wasm — doc, csv, pdf, epub, vsdx, iWork,
   WPS and friends all fail or hang, so they're not classified as office at
   all; pdf/epub open in their own modal viewers, csv/tsv in a table preview).
2. Luna mints an office session (`POST /api/v1/office/session` -> doc key +
   office token; lunad gates on the same verified list) and loads DocsAPI.
3. **If the pack is missing or the DocsAPI script fails to load:** the
   fullscreen shell shows a "This Luna can't open office files" card with
   Download + Close. A conversion failure shows a similar card naming the
   file in plain language — never the raw `x2t exit N` code.
4. **First opener** downloads the file, converts it to the editor's internal
   `Editor.bin` in a Web Worker with `x2t.wasm`, and uploads the bundle
   (`PUT /s/office-bundle/{key}/{bundle_id}/Editor.bin`, `origin.<ext>`,
   `media/*`) with the session's office token. Joiners find the bundle already
   on Luna.
5. The editor connects to the docstorage socket
   `/eurooffice/{ver}/doc/{key}/c` — Engine.IO v4 + Socket.IO v5 over
   WebSocket. Lunad authenticates the office token, relays changes/cursors,
   tracks strict-mode block locks, runs the single-saver election, and replays
   the op log to late joiners. It never parses document content.
6. **Saving:** any connected client serializes its live document
   (`asc_nativeGetFile()`), fetches the bundle's `media/*` into the converter's
   working dir so image references resolve, converts `Editor.bin` -> the
   original format with the same wasm, uploads through the normal files API,
   and refreshes the bundle. Only formats verified to round-trip through x2t are writable —
   `OFFICE_SAVE_EXT` (docx/dotx/docxf/oform, xlsx/xltx/xlsb, pptx/ppsx/potx,
   odt/ott, ods/ots, odp/otp, rtf). Everything else opens read-only so
   unsaveable edits can't silently vanish — that includes macro-enabled OOXML
   (docm/dotm, xlsm/xltm, pptm/potm/ppsm: x2t writes them but strips the VBA
   project), flat ODF (fodt/fods/fodp: no writer in this build), and legacy
   xls/xlt/ppt/pps (readers exist, writers don't). Autosave runs the
   same path on a debounced dirty-flag timer: ~2s after typing stops, and
   never more than 15s stale while edits continue.
7. **Downloads and printing:** the editor's File -> Download menu is patched
   to use the same browser pipeline (nativeGetFile -> x2t -> blob download) —
   for every target this wasm build can actually write (docx/dotx, odt/ott,
   rtf, txt; xlsx/xltx/xlsb, ods/ots; pptx/ppsx/potx, odp/otp). Spreadsheet
   CSV converts through an intermediate xlsx because x2t has no direct
   Editor.bin -> csv writer. JPG/PNG entries render the live pages and zip the
   page images, and PDF/PDFA renders the pages and downloads a locally built
   image-backed PDF. Entries this build can't produce safely — HTML, EPUB,
   FB2, Markdown, and macro-enabled OOXML formats that would lose their VBA
   projects — are hidden from the Download / Save copy panels instead of
   failing on the absent Document Server. Printing is also fully client-side:
   Ctrl+P, File -> Print, quick print, and print selection render the live
   pages with the editor's own page renderer (only once the document has
   finished loading, so an early print never emits blank pages) and hand them
   to the browser print dialog with per-page paper sizes; Print to PDF /
   Export as PDF uses the same page images to build and download a local PDF.
   No `/downloadas` request is made — nothing in Luna converts document
   formats to PDF.

## Version history

Version history is on for every office open. Each checkpoint keeps a snapshot
of the file before the next save:

- the first save of a file always keeps the original as version 1;
- later saves by the same person coalesce until 10 minutes have passed;
- an explicit restore checkpoints the current file first, so a restore can be
  undone from the same panel.

Snapshots live on the drive in `{prefix}-versions/` with metadata in the
`office_versions` table of the drive's microdb. ZIP-based formats (OOXML/ODF)
are stored as deduplicated, zstd-compressed ZIP members, so an edit that
changes one part costs only that part. RTF falls back to one compressed
whole-file blob. Each file keeps the newest 20 versions; older ones and unused
blobs are pruned. Renames and moves carry a file's history with it, and
deleting a file drops it.

The editor's callbacks ride inside the session's bundle URL: `GET
/s/office-bundle/{key}/{bundle_id}/__history` lists versions,
`/__history/<version>/v.<ext>` serves one for preview (and `/__history/current`
serves the live file), and `PUT .../__history/restore/<version>` restores one
with the office token's write permission. A view-only session can browse and
preview history but does not get the restore callback.

Previewing an older version converts that snapshot to `Editor.bin` in the
browser (the same x2t worker as saving) and stages `Editor.bin` and its media
under the session bundle's `__preview/<version>/`. Each history entry carries a
view-only preview token whose docstorage room serves that staged bundle, so the
old version opens in the editor without touching the live document room.

## Installing the pack (required to edit)

EuroOffice is AGPL-3.0. Sol does **not** ship the binaries in git.

```bash
cd luna
make eurooffice        # extract assets + generate fonts + fetch x2t.wasm
# Restart lunad so it mounts the /eurooffice pack routes
```

`eurooffice` wraps `scripts/install-eurooffice-assets.sh`; `LUNA_DATA_DIR`
defaults to `luna/dev`, `EUROOFFICE_IMAGE` overrides the source image,
`X2T_VERSION` and `X2T_SHA512` pin the converter release (the zip must match
the sha512 kept in the script, and the release's own `.sha512` must agree).

The installer stamps `web-apps/apps/api/documents/api.js` with a hash of the
whole pack tree, including the repo-owned `x2t/office-x2t-worker.js`, so an
updated pack gets a new versioned URL. When iterating on the worker against an
existing dev pack, copy it into the dev pack and update that stamp (or re-run
`make eurooffice`); otherwise browsers keep the old worker from their 1-year
`immutable` cache and saves keep using the old conversion bugs.

What the script produces under `{data_dir}/eurooffice`:

```text
web-apps/            DocsAPI + editor apps (from the image)
sdkjs/               document engine (from the image)
dictionaries/        spellcheck (client-side, no server needed)
core-fonts/          TTFs and OTFs the wasm converter loads into its filesystem
                     (including bundled extra fonts such as Times Newer Roman)
fonts/               generated web fonts (allfontsgen) — duplicates of core-fonts
                     are replaced by aliases.json and rebuilt by lunad on request
fonts/aliases.json   masked first <=32 bytes + source path + sha256 per alias
sdkjs/common/AllFonts.js + Images/   generated font index + font-list sprite
                                      (fonts_thumbnail* — the font dropdown
                                      crashes the editor hard on a 404)
x2t/x2t.js + x2t.wasm                browser-side converter (CryptPad build)
fonts-manifest.json                  font list the worker fetches
```

## Shipping the pack (inside the OS image)

`make eurooffice-pack` (or `scripts/build-eurooffice-pack.sh`) produces
`os/dist/eurooffice-pack.tar.zst` — the pack minus `web-apps/*/resources/help`
(~500MB of offline-help PNGs; the Help menu is already hidden via
`customization.help: false`) and `*.js.map` (debug-only source maps lunad never
serves). The x2t zip's own `.br` variants are kept. Generated font
files whose body matches a core TTF are replaced by `fonts/aliases.json`;
lunad rebuilds them from the core font at request time. Every core font and
all 50 dictionaries ship. Building the pack needs `python3` for the font
dedupe step (the release image installs it).

The pack is a program file, so it lives in the OS image, not on the data
partition. The release tool builds it before the rootfs and mounts it in;
`os/lib/build-rootfs.d/05.frag` unpacks the tarball into the pack root
(`/usr/share/luna`), landing it at `/usr/share/luna/eurooffice`. The tarball
already carries its own `eurooffice/` top-level dir, so it is never unpacked
into a `eurooffice/` dir of its own (that nests `eurooffice/eurooffice/`).
Every image build refuses missing packs or checksums. `os/build-iso.sh` builds
the packs into `os/dist/` before its
`os/build-rootfs.sh` step, and `build-rootfs.sh` mounts `os/dist` (or
`LUNA_PACKS_DIR`) at `/in/packs`, so a dev image carries them too. lunad serves it from
there (`crates/lunad/src/packs.rs`). Luna OS uses only the image copy;
data-directory copies are for development. A device whose image lacks the pack shows the
normal "not installed" card on office files.

There is no separate pack update: a new pack is a new OS image, which
**Install update** replaces as a whole, and a feed without an `os` part offers
nothing. See
[the feed contract](../../infra/ci-source/internal/feed/README.md).

## Load speed

Every editor type (documents, spreadsheets, presentations) shares one load
path, tuned for slow links:

- `scripts/precompress-pack.sh` writes `.gz` (and `.br` when `brotli` is
  installed) next to the pack's js/css/wasm/json files; lunad serves them with
  no on-request compression. `x2t.wasm` goes from 36 MB to 9.6 MB (gzip) or
  6.8 MB (brotli, HTTPS only).
- Versioned `/eurooffice/<ver>-<hash>/...` URLs are `immutable`, so repeat
  opens download nothing.
- The converter worker no longer downloads the ~100 MB core fonts before each
  conversion; it only loads them as a retry if a conversion fails.
- The worker boots (wasm download) while the file downloads, and bundle
  uploads run in parallel.

## Endpoints (all cookie-authed except where noted)

| Endpoint | Purpose |
|---|---|
| `POST /api/v1/office/session` | Mint doc key + office token; register key -> file binding |
| `GET/HEAD/PUT /s/office-bundle/{key}/{bundle_id}/{*name}` | Converted bundle files (Editor.bin, media/*, origin); scoped to the session's office token (the iframe's `luna_office` cookie on GET/HEAD, `X-Office-Token` on PUT) |
| `POST /eurooffice/{ver}/upload/{key}` | Image-file insert/drag-drop: raw image body, bearer office token; stored in bundle `media/` and answered with the `media/<name>` -> URL map the editor expects |
| `GET /eurooffice/**` | Pack assets via one dispatcher — strips the `9.3.4-<hash>` version segment and upgrades `doc/{key}/c` sockets inside it |
| `GET /sdkjs/**` | Root-level sdkjs alias — the editor iframe resolves `../../sdkjs/` against the root like Document Server's nginx layout |
| `GET /api/v1/collab/ws` | Presence room (existing) |

Bundle dirs live in `{data_dir}/office_bundles/{key}` and are swept at boot
once untouched for a week. The doc key embeds the file's size+mtime, so a
replaced file gets a fresh key, bundle, and room automatically.

## Protocol notes (vs ONLYOFFICE Document Server)

The socket speaks the subset of `DocsCoServer` the pack needs:

- EIO4 `open` -> Socket.IO CONNECT (carries `{data:{docid, token, user…}}`) ->
  CONNECT-ack -> `license` message (developer-mode, edit rights) -> client sends
  `auth` -> `authChanges` replay + `auth` reply (`participants`, `locks`,
  `settings`, `indexUser`) -> `documentOpen` with the bundle url map.
- `saveChanges` appends to the op log and relays wrapped change records;
  `isSaveLock` grants the save election (`saveLock:false` = granted — the
  field is inverted vs the name); `getLock`/`releaseLocks` manage the
  strict-mode block-lock table; `cursor`/`message` fan out in DS's
  `messages` array shape.
- Lock-map keys are the raw block id (`block.guid || block` in DS terms):
  bare strings for word docs, `guid` for excel/present objects. A mutex is
  taken on every `saveChanges` (DS `lockSave`) with a 60s expiry so a dead
  writer cannot starve the room; `unSaveLock` replies to the asker alone
  with `-1` sentinels, and only stays silent while a *live* foreign hold
  exists (DS `unlockSave`: expired holds count as `Empty` and are answered).
- The manual-save election is a separate Luna hold (`lunaSaveLock` /
  `lunaSaveEnd`), not the sdk's `isSaveLock`: the sdk parks its connection
  in `AskSaveChanges` until `unSaveLock` lands and buffers every `askLock`
  meanwhile — holding it across a whole serialize+upload freezes the
  saver's own editor. The election only excludes concurrent
  serialize+uploads; op flushes flow through while someone saves. It is
  released by `lunaSaveEnd`, by the bundle PUT itself, on disconnect, or
  after a 300s backstop TTL.
- `deleteIndex` on `saveChanges`/`unLockDocument` rewinds the op log
  (undo-past-save); `releaseLocks`/`isSave` flags release the sender's
  blocks and save hold. A disconnect broadcasts `releaseLock` for the
  departed user's blocks before `connectState`.
- Rejoin (`auth` with a non-null `sessionId`) is a session *restore*: the
  client's newest seen foreign op is checked (`lastOtherSaveTime` vs the
  log's newest op time) and stale restores get `{type:error, code:4010}`
  so the editor reloads instead of silently diverging. Empty rooms are kept
  for the 24-hour office-token lifetime so a backgrounded tab's socket drop
  restores in place; capacity stays capped by `MAX_DOC_SESSIONS`, with idle
  rooms reclaimed LRU when a new one needs a slot. Restores never
  replay `authChanges` (the sdk ignores them); owned `block`s are
  re-granted and peers get a `getLock` refresh. On the client side, coded
  stale drops (4008/4009/4010, or `isCloseCoAuthoring` set without the
  reconnect patch owning it) make EuroOfficeHost remount the whole editor —
  the sdk would otherwise park in permanent view mode, since Luna doesn't
  implement the DS `refreshFile` callback.
- `openDocument` with `message.c = "imgurls"` is the clipboard/URL image path:
  lunad decodes `data:image/...` entries and fetches public `http(s)` URLs
  (private/loopback targets and redirects to them are refused), converts
  TIFF/BMP/WebP/GIF to PNG, rejects SVG and unidentifiable bytes, stores each
  image in the bundle's `media/imageN.<ext>`, and answers the sender with a
  `documentOpen` frame of
  `{type:"imgurls", status:"ok", data:{urls:[{path,url}], error}}` so the
  editor's `LoadImage` spinner ends instead of waiting forever. Failed
  entries are rewritten client-side to an empty entry so the paste handler
  skips them instead of inserting an invisible shape whose media name is
  `error`.
- The client rasterizes pasted/filed SVG (and other browser-decodable formats
  x2t can't embed) to PNG before upload; raw SVG media crashes x2t on save.
  The converter worker also validates every media target its output
  relationships reference before returning it, so a save can't replace a
  document with a package whose images are missing.
- `binaryChanges` is advertised `false`, so ops travel as JSON/base64 strings;
  binary socket.io frames are counted off and dropped (none occur with this
  flag).
- On a refreshed `Editor.bin`, ops the saver had already been sent are dropped
  from the replay log so joiners don't double-apply them.

## Converting adjacent formats

Formats the bundled x2t can't read (csv/tsv, epub, ics, vcf, ipynb, plain
text, markdown, geo files) keep their own previews, but the viewer offers
**Convert & open**: `web/src/lib/officeConvert.js` builds the adjacent OOXML
file in the browser (csv/tsv -> xlsx via `xlsxFromRows`; the rest -> docx via
`blankDocx`), uploads it next to the original under the first free name
(`name.xlsx`, `name (2).xlsx`, …), and opens it in the editor. The original
file is never touched. pdf and formats with no preview at all (doc, pages,
numbers, key…) get the hint text without the button — no in-browser
converter exists for them.

## Creating blank office files

"New document / spreadsheet / presentation" still creates minimal OOXML stubs
on the drive. Opening them still requires the EuroOffice pack.

## Licensing

Distributors who ship EuroOffice/x2t assets must comply with AGPL-3.0 (source
offer, license notice). See
[`THIRD_PARTY_EUROOFFICE.md`](THIRD_PARTY_EUROOFFICE.md) and the
**About -> Open source licenses** card in Settings.
