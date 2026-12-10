# Sol performance measurements

Sol had no performance harness while Luna has `luna/perf`. This directory holds
the Sol side: a first-load size report for the web app and Go benchmarks for
the request paths that used to do the most work per call.

## Web first load

`server/frontend/scripts/bundle-report.js` reads the built app and reports the
entry script, its modulepreloads, the CSS, and every shipped font face. A TTF
next to a WOFF2 is a fallback and is not counted. Route chunks are reported
separately as `lazy`. Font faces are an upper bound on a first load: the
browser only downloads the faces the rendered page uses.

```sh
cd sol/server/frontend
npm ci
npm run build
npm run perf:bundle
```

`SOL_BUNDLE_REPORT=1 npm run build` writes the same report as part of the
build. Results land in `perf/results/` (gitignored); `bundle-latest.json` is
the most recent one.

## Backend hot paths

Two benchmarks cover the changes to per-request work. Both are standard Go
benchmarks, so `-benchtime` and `-count` work as usual.

```sh
cd sol/server/backend
go test -run '^$' -bench 'Benchmark(HealthCheck|IntegrityCheck)' ./internal/database
go test -run '^$' -bench 'BenchmarkIsComplete' ./internal/setup
```

`HealthCheck` is the cheap liveness query used by every probe.
`IntegrityCheck` is the full page walk it used to be; the benchmark shows what
a probe no longer pays. `IsComplete` shows the cached path against a forced
cache miss.

Luna's browser journey budgets live in `luna/perf/budgets.json`; Sol has no
journey budgets yet.

## Reproducing the font files

The regular and oblique WOFF2 faces are tiered by unicode-range (base Latin,
symbols, extended scripts) so a page downloads only the tier its text uses.
Every codepoint in the TTF `cmap` is kept across the three tiers. Regenerate
with:

```sh
python3 sol/perf/subset-fonts.py
```

That rewrites the six regular/oblique tier files in `shared/ui/fonts/`
(`FreeMono{,Sym,Ext}.woff2`, `FreeMonoOblique{,Sym,Ext}.woff2`; the bold
faces are untouched), copies them to `sol/server/frontend/public/fonts/`,
and prints the CSS `@font-face` snippet (with each tier's unicode-range) for
`luna/web/src/index.css` and `sol/server/frontend/src/index.css`.

The two bold faces stay single-file subsets covering Latin-1, Latin
Extended-A and common symbols; a few mono labels use a 500 weight or bold text
inside a mono container, so widen those subsets if such a string ever needs
characters outside that range:

```sh
SRC=shared/ui/fonts
UNICODES='U+0020-007E,U+00A0-024F,U+2000-206F,U+20A0-20CF,U+2190-21FF,U+2200-22FF,U+2500-257F,U+2580-25FF,U+2600-26FF'
for f in FreeMonoBold FreeMonoBoldOblique; do
  pyftsubset "$SRC/$f.ttf" --unicodes="$UNICODES" --flavor=woff2 --output-file="$SRC/$f.woff2"
done
cp "$SRC"/*.woff2 sol/server/frontend/public/fonts/
```

The same `shared/ui/fonts` directory is copied into Luna's build by
`shared/ui/vite/sharedFonts.js`.
