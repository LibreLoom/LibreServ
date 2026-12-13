# Performance pass: Sol and Luna (2026-11-22)

All numbers below were measured on this checkout before and after the changes
in this branch. Raw reports are in the gitignored `perf/results/` directories.

## First-load bytes

`npm run perf:bundle` reports the entry script, CSS and all shipped font
faces. Fonts are an upper bound on a real first load because the browser only
downloads the faces the page uses. The main lever was the four FreeMono faces:
TTF replaced with WOFF2, TTF kept as a fallback for older browsers. The
regular face is preloaded in both products.

A few places use a 500 weight or bold text inside a mono container, so the two
bold faces still exist. `FreeMonoBold` keeps Latin-1, Latin Extended-A and
common symbols in a 51.4 KiB WOFF2 subset and `FreeMonoBoldOblique` does the
same in 52.0 KiB. Today's strings are covered; a future non-Latin bold-mono
string would need the subsets widened. The regular and italic faces retain every
codepoint in the original TTF `cmap`. Conversion commands are in
`sol/perf/README.md`.

| Product, basis | Before | After | Ratio |
|---|---|---|---|
| Sol, regular face actually fetched by the dashboard | 709.0 KiB | 323.6 KiB | 2.19x |
| Sol, all faces (upper bound) | 1668.3 KiB | 571.8 KiB | 2.92x |
| Luna W1, regular face actually fetched | 1298.9 KiB | 912.4 KiB | 1.42x |
| Luna W1, all faces (upper bound) | 2258.2 KiB | 1160.6 KiB | 1.95x |
| Shared font faces (raw) | 1530 KiB | 433 KiB | 3.53x |

The 1.5x claim applies to Sol's transferred bytes and hot paths. Luna clears
1.5x only for the all-faces upper bound; the face the browser actually fetches
gives 1.42x, and the daemon hot paths have no before/after benchmark in this
pass. That limit is stated rather than folded into the headline.

The "face actually fetched" rows use the regular WOFF2 (189,468 B, or 185.0 KiB)
and the regular TTF (584,424 B, or 570.7 KiB); the browser run confirmed only
that face was requested. `sol/connect/web/customer` still ships TTF faces and
a TTF preload; it is a separate build and is outside this pass.

How each side was produced, so the numbers can be reproduced:

- Both sides use the **current** `bundle-report.js`. The "before" build is the
  parent commit with the font edits reverted; the "after" build is this branch.
  Each build was made with `npm run build` and then `npm run perf:bundle`.
- The figure is `totals.initial.wire`: JS and CSS at their prebuilt `.gz` size
  (what the servers send), fonts at raw bytes (servers do not gzip fonts). The
  raw JSON is in the gitignored `*/perf/results/bundle-*.json` files.
- Sol serves the `.gz` sibling for JS/CSS, so its wire total uses those bytes:
  before = 138.3 KiB JS/CSS + 1530.0 KiB TTF;
  after = 138.56 KiB JS/CSS + 433.2 KiB WOFF2 = 571.8 KiB.
  Lunad embeds `web/dist` and serves every file verbatim with no compression
  layer, so Luna's total is raw bytes throughout: before = 728.2 KiB JS/CSS +
  1530.0 KiB TTF; after = 727.4 + 433.2 = 1160.6 KiB WOFF2. Both sides were rebuilt with
  a clean output directory. An earlier draft measured Luna against a server
  that does not exist; the report now uses each server's real transfer basis.
- A browser check against the built Luna app with the luna/perf "remote"
  profile (80 ms RTT, 20 Mbit/s) saw the actually fetched regular face fall
  from 584,424 bytes (TTF) to 189,468 bytes of font data, 3.08x. The browser
  reported 189,768 B including headers. W1 p50 fell from
  1394 ms to 1286 ms (1.08x) with API responses mocked; the remaining time is
  JS parse, layout and round trips, so the byte win does not become a 1.5x
  wall-clock win there. That limit is stated rather than hidden.
- Interleaved A/B on that built app, the regular-face preload lowered W1 p50
  from 1652/1606 ms without it to 1422 ms with it (8 runs each). The preload
  stays in both products.
- The same built-app setup for Sol (mocked API, remote profile) put the first
  usable Dashboard at p50 1562 ms before and 1414 ms after (1.10x, 8 runs
  each). Neither product reaches 1.5x in wall-clock on this setup: JS parse,
  layout and round trips dominate once the font bytes are removed. A real
  Wyse 3040 journey run was not done, so no 1.5x end-to-end claim is made.

Sol's dashboard ticker is a leaf component, so its once-a-second update no
longer reconciles the health card and app list with it. The polling hooks opt
out of refetching on tab focus; the app-wide React Query default is unchanged.

## Backend hot paths

Go benchmarks from `sol/server/backend`, `GOMAXPROCS=3`, three runs each:

| Benchmark | Before (old behaviour) | After | Ratio |
|---|---|---|---|
| Database health probe | 21.4–45.4 ms (full `integrity_check`) | 22.3–23.3 us | ~1000x |
| `IsComplete` per authenticated request | 15.8–69.8 us | 40–84 ns | ~1000x |

The integrity scan still exists as `DB.IntegrityCheck()` for the admin endpoint.
A restore checks its replacement file before the swap through
`integrityCheckFile`, with a 10 s budget on the caller's context: the two-minute
page walk never sits in the restore request, and a timeout refuses the restore
while leaving the old database in place. A large database on a 3040 could
exceed 10 s, but the old post-swap 5 s check was worse. Decision: keep the
pre-swap budget bounded so a restore cannot outlive the HTTP write timeout;
a database large enough to need more than 10 s for a page walk belongs in a
background job, which is outside this pass. The admin endpoint
starts its check in the background (`POST /api/v1/system/database/integrity`)
and is polled through `GET /api/v1/system/database/integrity/status`.
The setup cache has a 30-second safety TTL and explicit invalidation on
completion, factory reset, and state changes.

API-token validation now uses one JOIN instead of three round-trips and
throttles the visible `last_used_at` write to once a minute per token. Sol
Connect's `last_seen_at` UPDATE is conditional, so it still round-trips on
every device poll but writes the row at most once per 90 seconds; the admin
usage query gained a timestamp index.

## Luna daemon

Drive marker detection is cached for 60 seconds and validated by the marker
file on each hit. Photo work used to rescan the drive root for every image and
every thumbnail request. A proposed `/proc/meminfo` cache was removed after
review: a stale `MemAvailable` could keep handing out large decode caps during
a scan on the 2 GiB target.

## Verification

- `go build ./...` and `go vet` pass for both Go modules.
- `npm run typecheck` and `npm run lint` pass for both web apps (only
  pre-existing warnings in untouched files).
- `npm run scan:colors` passes for Sol. Luna's scan reports two pre-existing
  hex values in untouched test files (`FileSearch.test.jsx`,
  `FileSearchRow.test.jsx`).
- Targeted Go tests pass (`internal/database`, `internal/setup`, `internal/auth`,
  `internal/api/handlers/system`, `internal/api/middleware`), as do Sol's
  Dashboard tests and Luna's PhotoThumb and FileBrowser tests. One Luna
  PublicSharePage form test fails identically on clean HEAD, so it is not from
  this branch.
- `cargo check -p lunad` with Rust 1.99.1.

## What is not claimed

These are transfer-size and hot-path measurements, not a full browser journey
run on the Wyse 3040 stand-in. The existing `luna/perf` harness remains the
source of truth for W/D/K/C journeys. Several of those journeys sit at a
network or hardware floor and a 1.5x end-to-end improvement there would be
dishonest to claim without a clean A/B run.

## Backend catalog request comparison

The catalog HTTP handler was built from `b66b67c3` and `7a8f386d` and called
in-process with the same GET for page 2 of a case-insensitive search. The
fixture held 2,000 apps across ten categories, with one in five featured.
All four runs returned byte-identical JSON with 20 apps, ten categories,
and 2,000 total matches.

Each run recorded 600 requests after 30 warmups. Runs alternated in
before/after/after/before order on one pinned host CPU with `GOMAXPROCS=1`
and `GOGC=50`. The server's middleware, network, and container runtime were
outside this measurement.

| Build | Median per run | p95 per run | Allocated bytes per request |
|---|---:|---:|---:|
| Before | 2.41–3.58 ms | 5.78–7.78 ms | 176,134 |
| After | 0.21–0.28 ms | 0.49–0.67 ms | 15,041 |

Both complete Sol backend binaries also built successfully.

An instrumented container runtime also exercised the dashboard refresh with
40 running apps. Container listing calls fell from 40 to one. Both versions
made 40 stats calls and returned the same CPU and memory values for the
sampled app. This counts runtime calls without measuring Podman latency.

## First-load bytes and backend memory (2026-12-10)

Same basis as the font pass above: the shipped faces are an upper bound, and
the honest first-load figure is what a dashboard actually fetches (entry JS/
CSS plus preloads plus the regular face). Three changes move it:

- The regular and oblique WOFF2 faces are split into base/symbols/extended
  tiers by `unicode-range` (`sol/perf/subset-fonts.py`). An English dashboard
  fetches only the 38,192 B base tier instead of the 189,468 B full face. No
  glyph is dropped; the tiers partition the TTF cmap.
- The build writes `.br` siblings next to `.gz`, and `serveStaticPath`
  serves brotli first (then gzip, then raw) based on a token parse of
  `Accept-Encoding`.
- The shared shortcuts sheet (ModalCard tree) is lazy-loaded on first `?`
  open in both apps, out of the entry chunk.

| Sol basis | Before | After | Ratio |
|---|---|---|---|
| Initial load, regular face actually fetched | 334,950 B | 161,844 B | 2.07x |
| Dashboard chain (initial + MainLayout + Dashboard + shared chunk) | 383,324 B | 204,906 B | 1.87x |
| Initial load, all shipped faces (upper bound) | 589,082 B | 609,468 B | 0.97x |

The upper-bound row goes the wrong way on purpose: the tiers ship 42,216 B
(about 41 KiB: regular tiers +23,520 B, oblique tiers +18,696 B over the
single faces) more font data, but an English page never fetches the symbols
or extended tiers. Entry JS also shrank (283,388 B to 272,506 B raw, same
reports as the table) with the lazy sheet. The siblings cost disk instead:
about 0.7 MiB of `.br`/`.gz` next to Sol's dist.

Runtime check: the rebuilt backend served the entry asset as brotli
(272,506 B raw -> 75,203 B br, 86,849 B gz), gzip when brotli was not
accepted, and raw otherwise; both compressed bodies decode byte-identical
to the raw file.

Backend memory, idle after the same workload (40 rounds of the entry asset
plus `/`, fresh database each run, three interleaved pairs on this host):
process-owned anonymous memory (heap plus stacks, from `smaps_rollup`) fell
in every pair.

| Run | Before (KiB) | After (KiB) |
|---|---|---|
| Median | 18,460 | 15,404 (-16.6%) |
| Mean of 3 | 18,427 | 16,180 (-12.2%) |

Total RSS medians were 44,820 KiB before and 42,092 KiB after (-6.1%), with
run-to-run variance of about +/-5% from file-backed page residency on this
shared host, so the anonymous figure is the reliable one. The changes: GC
goal `GOGC` 50 -> 25 (code default and Docker image), `debug.FreeOSMemory()`
after startup initialization, and the SQLite page cache on the single
connection from the 2 MiB default to 512 KiB. The follow-up protocol below
found the GC goal itself made no idle difference across 0/10/25/50, so the
idle drop should be attributed to `FreeOSMemory()` returning startup
transients plus the smaller SQLite cache.

Verification: `./ci check -r` passes 9 of 10 checks. `luna-pq-guardrails`
fails building its CI image on this ARM host (the image downloads x86_64
Node/Rust and the shell reports `Exec format error`); the guardrail script
itself passes on the host under Rust 1.99.1 (`ring` is in neither graph).
As before, no Wyse 3040 wall-clock journey was re-run: on LAN the remaining
time is JS parse and round trips (the earlier pass measured 1.10x wall-clock
for a font-only change), so the 2x claim here is first-load bytes fetched,
which is what a slow or remote link pays.

### Wall-clock and RSS follow-up measurements (2026-12-10)

Throttled-browser journeys (Playwright Chromium, CPU throttle 4x, fresh
context per run, marker = setup screen usable, 8 samples per side in
interleaved before/after blocks with the serving binary on the port
verified per block), plus a tighter RSS protocol (persistent database,
same workload, 4 interleaved pairs):

| Journey (median ms) | Before | After | Ratio |
|---|---|---|---|
| Sol remote (80 ms RTT, 20 Mbit/s), to setup | 1675 | 1634 | 1.03x |
| Sol LAN (CPU throttle only), to setup | 1614 | 1469 | 1.10x |
| Sol FCP, LAN | 700 | 610 | 1.15x |

The wall-clock ratio is not 2x on either profile, and the breakdown shows
why: first paint lands at ~600-700 ms on both sides, and the remaining
~900 ms to the usable setup screen is raw JS parse/execute (~560 KB to
this marker) plus sequential API round trips and the lazy setup chunk —
all unchanged by compression, which only reduces wire bytes (worth ~70 ms
at 20 Mbit/s). Halving wall-clock would require halving the raw JS parsed
to first screen; the framework floor (react-dom, router, query, shared
chrome) is most of it. The 2.07x figure above stands as first-load wire
bytes fetched, which is what a bandwidth-bound link pays in time.

| Sol idle memory after workload (median KiB) | Before | After | Ratio |
|---|---|---|---|
| RSS | 42,166 | 38,786 | 0.920 |
| PSS | 40,940 | 37,576 | 0.918 |
| Anonymous (heap + stacks) | 16,330 | 12,436 | 0.762 |
| Peak (VmHWM) | 42,166 | 40,952 | 0.971 |

The process-owned (anonymous) memory is 76% of before. Total RSS is 92%
because ~26 MiB of the resident set is file-backed binary pages, which
are reclaimable page cache on the 2 GiB target rather than process-owned
memory; GC goal changes made no further difference at idle (live-heap
dominated, verified at GOGC 0/10/25/50).
