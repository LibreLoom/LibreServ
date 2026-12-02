# Rendering verification: F4 (Mermaid SVG sink) and F5 (remote Markdown images)

Scope: F4 and F5 in `04-platform-map.md`, checked against the current worktree
on `review/luna-0.0.12`. Read-only: no builds, no tests, no source edits. This
file is the only artifact.

Method: I read the React renderers and the installed Mermaid 11.17.2 and
DOMPurify 3.4.17 sources. The worktree has no `node_modules`; I inspected the
installed tree at `/home/plainskill/Projects/LibreServ/luna/web/node_modules`.
Its `package-lock.json` is byte-identical to the worktree's (md5
`01dde06d6e295754ac8490d5942e64de`), so the versions are the ones this branch
pins. The DOMPurify results below come from a throwaway Node + jsdom probe
against that installed copy, using Mermaid's exact final-SVG options; they are
not a project test run. I could not query an advisory database offline; the
version check is limited to the lockfile and the installed package metadata.

## Verdicts

| Finding | Review severity | Verdict |
|---|---|---|
| F4: Mermaid SVG inserted with `dangerouslySetInnerHTML` | P1 if a bypass exists, else P2 | **Downgraded to P3.** No XSS bypass found. `securityLevel: "strict"` sanitizes the final serialized SVG with DOMPurify, not only labels. The residual is a single third-party sanitizer as the sole barrier, an inaccurate safety comment, no payload tests, and a CSP whose `script-src` allows `'unsafe-inline'`. |
| F5: remote Markdown images beacon the reader | P2 | **Refuted for the shipped app; P3 hardening remains.** The daemon sends `img-src 'self' blob: data: https://*.tile.openstreetmap.org`, so remote images are blocked in both read mode and live preview. The renderer itself is still permissive, and the Vite dev server has no CSP. |

## R-render-1: The Mermaid sink trusts Mermaid's final DOMPurify pass, and the comment overstates the defense

Severity: P3
Confidence: high

Where: `luna/web/src/components/files/MermaidDiagram.jsx:107-116`;
`luna/web/src/components/files/mermaidSvg.js:211-225,268-286`;
installed `node_modules/mermaid/dist/mermaid.core.mjs:1072-1073,1351-1368`;
installed `node_modules/mermaid/dist/chunks/mermaid.core/chunk-DU6HZSFF.mjs:4813-4954,5094-5122`.

What: The only `dangerouslySetInnerHTML` in shipped `luna/web` source inserts
the string returned by `mermaid.render(id, chart)` into the DOM. The app calls
`mermaid.initialize` with `securityLevel: "strict"`, `theme: "base"`,
`startOnLoad: false` (`mermaidSvg.js:215-221`), and takes `{ svg }` from the
render (`mermaidSvg.js:280`). Under strict, Mermaid sanitizes the **entire
serialized SVG** in `serializeSvg`, not just label text:

```
// node_modules/mermaid/dist/mermaid.core.mjs:1351-1367
const serializeSvg = () => {
  ...
  code = cleanUpSvgCode(code, isSandboxed, evaluate(config.arrowMarkerAbsolute));
  if (isSandboxed) {
    code = putIntoIFrame(code, svgEl);
  } else if (!isLooseSecurityLevel) {
    code = DOMPurify.sanitize(code, {
      ADD_TAGS: DOMPURIFY_TAGS,        // ["foreignobject"]
      ADD_ATTR: DOMPURIFY_ATTR,        // ["dominant-baseline"]
      HTML_INTEGRATION_POINTS: { foreignobject: true },
    });
  }
  attachFunctions();
  return code;
};
```

`DOMPURIFY_TAGS` and `DOMPURIFY_ATTR` are at `mermaid.core.mjs:1072-1073`.
The app does not use `securityLevel: "sandbox"`, so this is the non-iframe
branch. The final string handed to React is the DOMPurify output, not raw
diagram text.

The comments at `MermaidDiagram.jsx:108-110` and `mermaidSvg.js:217` say strict
"encodes HTML labels"/"Labels stay text". That is the wrong model. Strict keeps
HTML labels (the default `htmlLabels` resolves true for flowcharts), passes
them through
`sanitizeText` (`chunk-DU6HZSFF.mjs:5094-5122`, DOMPurify with
`FORBID_TAGS: ["style"]`), and then relies on the final-SVG DOMPurify pass
above. Click handlers are disabled separately: `setClickFunc`
returns early unless `securityLevel === "loose"`
(`chunk-TICWLB2K.mjs:1579-1582`), and the app never calls the returned
`bindFunctions` (`mermaid.core.mjs:1380`; only the `run` path calls it at
`:1517-1518`). A future maintainer who reads the comment could change the
Mermaid configuration or the renderer and still believe the sink is safe.

### What survives, against the exact installed DOMPurify

I ran these inputs through `DOMPurify.sanitize` with Mermaid's options
(`ADD_TAGS: ["foreignobject"]`, `ADD_ATTR: ["dominant-baseline"]`,
`HTML_INTEGRATION_POINTS: { foreignobject: true }`) on DOMPurify 3.4.17:

| Input | Result |
|---|---|
| `<script>alert(1)</script>` | removed |
| `<div onmouseover="...">` inside `<foreignObject>` | element kept, handler removed |
| `<iframe srcdoc="...">`, `<object data="...">`, `<embed>` inside `<foreignObject>` | removed |
| `<a href="javascript:...">`, `<a xlink:href="javascript:...">` | `href` removed |
| `<a href="https://...">`, `<a xlink:href="https://...">` | kept; clickable link |
| `<style>body{background:url(https://...)}</style>` | kept verbatim |
| `<image href="https://...">`, `<feImage href="https://...">` | kept; fetch is CSP-controlled |
| `<img src="https://...">` in a label | kept; fetch is CSP-controlled |
| `<use href="#g">` | `href` removed (rendering correctness note) |
| `<template><img src=x onerror=...>` | template kept, handler removed |

So `foreignObject` survives with sanitized HTML, `https` links survive,
`javascript:`/`data:` URLs on links do not, and HTML labels survive as sanitized HTML
(including `style` attributes and `<img>`). The label sanitizer alone allows
`<img src="https://...">`; the final pass does too, so a diagram can carry a
remote image. The daemon CSP blocks that fetch (see R-render-2).

### Directives and click

`%%{init}%%` is parsed by Mermaid and filtered in two places:

- `sanitizeDirective` (`chunk-DU6HZSFF.mjs:4813-4855`) removes keys that are
  not in `configKeys`, removes `__`/`proto`/`constr` keys, runs `themeCSS`,
  `fontFamily` and `altFontFamily` through `sanitizeCss`, and restricts
  `themeVariables` values to `^[\d "#%(),.;A-Za-z]+$`.
- `sanitize` (`chunk-DU6HZSFF.mjs:4932-4954`) deletes the secure keys
  (`securityLevel`, `startOnLoad`, `maxTextSize`, `suppressErrorRendering`,
  `maxEdges`; see `:4479-4486`) and deletes any string containing `<`, `>`, or
  `url(data:`.

So `%%{init: {"securityLevel": "loose"}}%%` is ignored, and a directive cannot
turn off the final sanitizer. `%%{init}%%` can still change theme variables and
`themeCSS`, but `themeCSS` is compiled under the SVG's id:

```
// mermaid.core.mjs:1152-1157
const compileCSS = (namespace, css) =>
  serialize(compile(`${namespace}{${css}}`), middleware([addNamespace, stringify]))
```

The naive brace counter in `sanitizeCss` (`chunk-DU6HZSFF.mjs:4857-4871`) can
be fooled by braces inside a CSS string, so I checked the escape with the
installed stylis 4.4.0:

```
input:  #luna-mermaid-1{a{content:'{'} } body{background:url(https://attacker.example/beacon)}}
output: #luna-mermaid-1 a{content:'{';}#luna-mermaid-1 body{background:url(https://attacker.example/beacon);}
```

`addNamespace` re-prefixes the escaped `body` rule, so it does not reach page
elements; the SVG is a scoped subtree. This is CSS injection at most inside the
diagram, and remote `url()` loads are blocked by `img-src` in production.
Author CSS is not an XSS path in current browsers.

### Other components

- `grep -rn dangerouslySetInnerHTML luna/web/src` returns only
  `MermaidDiagram.jsx:115`.
- The other React Markdown surfaces all pass `rehypeSanitize`:
  `SystemUpdatesCard.jsx:421-422`, `MarkdownTableEditor.jsx:76-78`,
  `LorePage.jsx:48-49`. `MarkdownPreview.jsx:103-108` does the same.
- Mail HTML is stronger: `components/files/mailbak/views/MessageBody.jsx:5-30` uses
  `sandbox=""` with a `default-src 'none'; img-src data:` frame policy and
  `referrerPolicy="no-referrer"`. Markdown has no equivalent sandbox.
- There are no `innerHTML =` assignments in shipped web source; the only
  matches are tests (`lib/favicon.test.js`, `hooks/useFaviconColor.test.jsx`,
  `components/photos/nearViewport.test.js`).
- `ResponderBlocks.jsx:70` and `DiagramEditor.jsx:616` use
  `allow-scripts allow-same-origin` iframes for forms and diagrams. They are
  not Markdown/Mermaid sinks and are outside this finding.

The October audit's "No `dangerouslySetInnerHTML`/`innerHTML`/`eval` sinks in
shipped code" (`luna/docs/security-audit.md:213-216`) is now false for the
Mermaid sink. That is the accurate part of F4.

### The CSP does not help this sink

There is a CSP: `luna/crates/lunad/src/system/staticweb.rs:13` defines
`CSP_APP`, and `:104-116` attaches it to every SPA document; the SPA fallback
is `luna/crates/lunad/src/main.rs:892-894`. But:

```
script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'
```

`'unsafe-inline'` allows inline event handlers and inline scripts, so the
existing CSP would not stop an XSS at this sink. The review's "no CSP" is
factually wrong but functionally right for F4. `style-src 'self'
'unsafe-inline'` also allows the Mermaid `<style>` element.

### Tests

`MermaidDiagram.test.jsx:5-9,23-35` mocks `mermaid` and returns
`<svg data-testid="mermaid-svg"></svg>`, then asserts that `initialize` received
`securityLevel: "strict"`. Because the mock returns whatever the test chooses,
the test also demonstrates that the sink has no second sanitizer: a hostile
mock SVG would be inserted unchanged. No test feeds a payload through the real
Mermaid pipeline. `MarkdownPreview.test.jsx` covers fences and inline code only;
`markdownLivePreview.test.jsx` covers diagrams only. `staticweb.rs:151-158`
asserts `default-src` and `frame-ancestors` but not `img-src`.

### Version and advisory check

- `luna/web/package.json:41` pins `mermaid` to exactly `11.17.2`;
  `package-lock.json:7608-7638` resolves it (integrity
  `sha512-V6K3...`). Mermaid's `dompurify` range `^3.3.3` resolves to the
  root `dompurify` 3.4.17 (`package-lock.json:5703-5707`), not a nested copy;
  `stylis` is 4.4.0 (`:9415-9418`).
- Mermaid's own README (`node_modules/mermaid/README.md:458-466`) still warns
  that sanitation is hard to guarantee and recommends sandbox mode for
  untrusted content. It ships no changelog or advisory list.
- DOMPurify's README (`node_modules/dompurify/README.md:82-86`) warns that
  modifying sanitized markup afterward voids the sanitization and notes the
  3.4.14 hardening for DOM-built nodes. Mermaid decodes its own placeholders
  **before** the final sanitize (`cleanUpSvgCode` at `mermaid.core.mjs:1220-1231`
  runs before the `DOMPurify.sanitize` at `:1360`), then does not modify the
  markup; the sink reparses the sanitized string in an HTML `div` context.
- Mermaid's public XSS advisories have historically targeted HTML labels and
  `%%{init}%%`/`click` handling. In 11.17.2 those paths are the `sanitizeText`
  and final `serializeSvg` DOMPurify passes plus the `securityLevel !==
  "loose"` guards cited above; I did not find a bypass in the installed source.
- I could not consult npm/GitHub advisories offline. DOMPurify 3.4.17 is
  later than the 2024 nesting-depth mXSS fixes, and Mermaid 11.17.2 contains
  the final-SVG sanitize described above. I found no known-bad version signal
  in the installed tree. A release-time advisory check on the exact lockfile is
  still required; the review's "medium" confidence is about this dependency
  risk, not about a current payload.

### Why it matters

The present impact is a dependency-regression risk: if a future
Mermaid/DOMPurify release regresses, the sink becomes stored XSS on the Luna
origin, and `script-src 'unsafe-inline'` will not stop inline handlers. The
HttpOnly session cookie does not prevent same-origin `fetch`, and the CSRF
cookie is readable, so that XSS would have the viewer's full API access. The
current pin does not show a bypass. The meaningful defects now are the
misleading safety comment, the absence of a payload corpus, and the fact that
the only barrier is a third-party sanitizer whose configuration is easy to
change.

### Repro / test gap

No hostile payload is fed through the real renderer; no test asserts that
`foreignObject`, HTML labels, links, `%%{init}%%`, or CSS cannot execute.
There is no test that a mocked hostile SVG at the sink would be raw.

### Fix sketch

1. Correct the comments (`MermaidDiagram.jsx:108-110` and `mermaidSvg.js:217`)
   to say the final serialized SVG is DOMPurify-sanitized by Mermaid, and that
   the sink is raw if the renderer or its config changes.
2. Add a payload corpus against the real Mermaid (Playwright, since jsdom
   lacks SVG layout): HTML label with `<img onerror>`, `<iframe srcdoc>`,
   `<a href="javascript:">`, `click A callback "..."`,
   `%%{init: {"securityLevel":"loose"}}%%`,
   `%%{init: {"themeCSS": "body{...}"}}%%`, `A@{ img: "https://..." }`, and
   sequence/class/pie/gantt labels.
3. Make the CSP a real second layer: move the inline favicon script out of
   `web/index.html:11-25` and drop `'unsafe-inline'` from `script-src` (keep
   `'wasm-unsafe-eval'` for the forms SQLite editor). The app is served only
   by lunad, so a production-only strict policy is practical.
4. Consider Mermaid's own sandbox mode (`securityLevel: "sandbox"`), which
   wraps the SVG in an iframe with `sandbox="allow-top-navigation-by-user-activation
   allow-popups"` (`mermaid.core.mjs:1232-1238`) and targets links at `_top`.
   It changes sizing and link behavior, so it is a larger change.
5. Add a release check that a lockfile change to `mermaid` or `dompurify` is
   reviewed together with the sanitizer behavior, and run `npm audit` on a
   networked box.
6. Optional: reject or strip `%%{init}%%` in chart text before render. The app
   controls the theme and does not need author directives; this removes the
   directive surface entirely.

## R-render-2: The renderer accepts remote images; only the document CSP blocks them

Severity: P3
Confidence: high (code and CSP); medium (dev/preview exposure in practice)

Where: `luna/web/src/components/files/MarkdownPreview.jsx:66,103-108`;
`luna/web/src/components/files/MarkdownEditor.jsx:101-110`;
`luna/web/src/components/files/markdownLivePreview.js:70-103,345-357`;
`luna/crates/lunad/src/system/staticweb.rs:13,19,104-117`;
`luna/web/index.html:7`.

What: Both Markdown surfaces pass absolute `http(s)` image URLs to the browser
unchanged.

- Read mode: `MarkdownPreview` renders `img: (props) => <img ... {...props} />`
  (`MarkdownPreview.jsx:66`). React Markdown's `defaultUrlTransform`
  (`node_modules/react-markdown/lib/index.js:421-448`) allows relative URLs and
  `http`, `https`, `irc`, `ircs`, `mailto`, `xmpp`. `rehype-sanitize`'s default
  schema allows `src` only for `http`/`https` and relative URLs
  (`node_modules/hast-util-sanitize/lib/schema.js:141-146`), and allows `src`
  on `img` (`:43`). `data:` is stripped in read mode by that `src` allowlist
  (React Markdown's transform would also drop it).
- Live preview: `MarkdownEditor.jsx:105` explicitly returns `http:`, `https:`,
  `data:` and `blob:` unchanged; everything else is joined to the file's folder
  and resolved through `source.contentHref`
  (`markdownLivePreview.js:345-357`, `paths.js:103-105`). `ImageWidget` sets
  `img.src` and `loading = "lazy"` (`markdownLivePreview.js:88-92`).

Read mode renders the whole document and sets no `loading` attribute, so an
absolute remote image is eager. Live preview decorates only the visible ranges
(`markdownLivePreview.js:295-297`) and marks the image lazy, so an off-screen
image is not inserted until it scrolls into view. That changes when the fetch
would happen, not whether it is allowed.

The sanitizers therefore do not block a remote image in either mode. What
blocks it in the shipped app is the response CSP:

```
// staticweb.rs:13
img-src 'self' blob: data: https://*.tile.openstreetmap.org
```

`CSP_RESPOND` (`:19`) has the same `img-src`, and `serve()` attaches the policy
to every SPA document (`:104-116`), including the `/s/{token}` share page
(`access_public.rs:292`) and the SPA fallback (`main.rs:892-894`). The policy
covers `<img>`, SVG `<image>`/`<feImage>`, CSS `background-image`, and `@import`
(the last is also blocked by `style-src 'self'`). With the app served by lunad,
`![](https://attacker.example/x.png)` produces a CSP violation and no request.
That refutes F5 as written for production.

Referrer policy is `strict-origin-when-cross-origin` in both the response
header (`staticweb.rs:112`) and the document meta tag (`index.html:7`). If a
request did happen (dev, or a future deployment that drops the header), the
`Referer` would be the origin only (`http://luna.local/`), not the file path.
The leak would be IP, User-Agent, time, and the Luna origin; the image content
could be swapped later. That is the October EPUB L4 class
(`luna/docs/security-audit.md:111-117`), but the `img-src` directive is the
control the EPUB reader does not have.

### Where the guarantee is missing

- The Vite dev server has no CSP: `vite.config.js:186-206` sets no
  `server.headers`, and `index.html` has only the referrer meta. `npm run dev`
  on port 3001 loads remote images. `npm run preview`
  (`luna/web/package.json:9`) serves `dist` without the daemon header and
  behaves the same. The recovery e2e suite (`playwright.recovery.config.js`)
  runs `npm run dev`, so it cannot catch the production behavior.
- The renderer has no URL policy of its own. A future host (desktop packaging
  that serves its own assets, a proxy that strips headers, a new embed) would
  reintroduce the beacon without touching this code. The policy belongs at the
  sink as well as in the header.
- `staticweb.rs` tests assert `default-src`/`frame-ancestors` but not
  `img-src` (`:151-158`), so a future edit could widen it silently.

### Relative and same-origin behavior

Live preview maps a relative image to
`/api/v1/drives/<driveId>/files/content?path=<folder>/<src>` through
`contentHref` (`paths.js:103-105`). That is same-origin and
cookie-authenticated; the server's drive path resolution and ACLs are the
enforcement point.

Read mode does not do this. `MarkdownPreview` receives only `text`, `name`,
`className` and `emptyHint`; it has no `driveId`, `path` or resolver. A
relative `![x](pics/a.png)` keeps `src="pics/a.png"`, and the browser resolves
it against the SPA route (`/files/<driveId>?path=...`), not the file's folder.
The image therefore requests an SPA path such as `/files/pics/a.png` and fails.
This is a correctness bug, not a security one, and it means the only images
that work in read mode are absolute URLs (remote, or origin-absolute). It also
makes the two modes diverge: `//attacker.example/x.png` is passed through by
React Markdown in read mode but joined to the drive path in live preview
(because `resolveImageSrc` only matches `https?:`, `data:` and `blob:`).
Testing should pin the intended read-mode behavior rather than assume the live
preview mapping applies to both.

### Why it matters

If the CSP is removed, widened, or bypassed by a non-lunad host, a shared
Markdown file can beacon the reader's IP and the time of opening, and the
attacker can swap the image later. The current shipped app is protected by the
`img-src` directive. The residual is that the protection is a hosting detail,
not a property of the renderer, and the dev/preview environments do not have
it.

### Repro / test gap

No test renders a remote image in either mode, and no test asserts the CSP
header's `img-src`. There is no test for a protocol-relative URL, a `data:`
image, or a relative image in read mode.

### Fix sketch

1. Add a renderer-level URL policy. In read mode, pass a `urlTransform` or an
   `img` component that allows only `contentHref(driveId, ...)` for the file's
   folder, same-origin `/api/v1/drives/.../files/content`, and optionally
   `data:image/*`; block `http(s)` and protocol-relative URLs or replace them
   with a click-to-load placeholder. In live preview, replace the `https?:`
   passthrough in `MarkdownEditor.jsx:105` with the same policy.
2. Add a Rust test that the served document's `img-src` contains `'self'` and
   no wildcard, and a Playwright test that a remote image produces no request
   under `CSP_APP`.
3. Set `referrerPolicy="no-referrer"` on rendered `<img>` elements as defense
   in depth; the document policy already limits the header to the origin.
4. Fix or document read-mode relative images: pass `driveId`/`path` and the
   source resolver into `MarkdownPreview`, or state that Read mode supports
   absolute URLs only.

## Minimal test plan (not run)

### Hostile diagram (F4)

1. Add a real-browser test (Playwright; jsdom cannot lay out SVG) that renders
   `MermaidDiagram` with the real `mermaid` package and these charts, one at a
   time:
   - `flowchart TD\n A["<img src=x onerror=window.__xss=1>"]`
   - `flowchart TD\n A["<iframe srcdoc='<script>parent.__xss=1</script>'>"]`
   - `flowchart TD\n A["<a href='javascript:window.__xss=1'>x</a>"]`
   - `flowchart TD\n click A callback "window.__xss=1"`
   - `%%{init: {"securityLevel":"loose"}}%%\nflowchart TD\n A-->B`
   - `%%{init: {"themeCSS": "body{background:url(https://attacker.example/beacon)}"}}%%\nflowchart TD\n A-->B`
   - `flowchart TD\n A@{ img: "https://attacker.example/p.png" }`
   - a sequence diagram with an HTML actor/note label, a class diagram with a
     class name, and a pie chart with a label.
2. Assert for each: `window.__xss` is undefined; no `[onclick]`, `[onerror]`
   or `[onload]` attributes remain; no `href`/`xlink:href` starts with
   `javascript:` or `data:`; record any surviving `<style>` or `style=`
   (expected, but scoped).
3. Add a sink test that mocks `mermaid.render` to return
   `<svg><foreignObject><img src=x onerror="window.__xss=1"></foreignObject></svg>`
   and asserts the current component inserts it (documents the trust
   boundary), or that a future second sanitizer strips it.
4. Add a CSP test that serves the built app (or a fixture with the exact
   `CSP_APP` value) and asserts a `securitypolicyviolation` event with
   `img-src` and zero requests to `attacker.example` for the label and image
   payloads.
5. Add a canary check for the lockfile: a change to `mermaid` or `dompurify`
   must be reviewed with the sanitizer behavior; optionally assert that the
   installed `mermaid.core.mjs` still contains the `DOMPurify.sanitize` call in
   `serializeSvg`.

### Remote image (F5)

1. Read mode: a fixture `notes.md` with
   `![](https://attacker.example/<nonce>.png)`. Open it in the built app and
   assert no request to `attacker.example`, a CSP violation, and a failed
   image. Repeat with `![](//attacker.example/x.png)`.
2. Live preview: the same file in Write mode; assert no request on open and
   none after scrolling the image into view; assert the widget shows the
   broken-image chip.
3. No-CSP control: run the same test against the Vite dev server (or
   `vite preview`) and assert the request does happen, proving the renderer is
   permissive and the header is the only guard. Record the `Referer` (origin
   only).
4. Relative image: in live preview, `![x](pics/a.png)` should request
   `/api/v1/drives/<id>/files/content?path=<folder>/pics/a.png`; in read mode,
   assert the current behavior (SPA-relative, broken) and then either fix the
   mapping or document it.
5. Traversal: `![x](../../secret.png)` in live preview must be resolved by the
   server's drive path jail and must not return another drive's file; assert
   403/404.
6. `data:` image: read mode strips it; live preview renders it; assert an SVG
   data URI with an `onload` does not execute in the image context.
7. CSP regression: a Rust test asserting `img-src` contains `'self'` and no
   wildcard, plus a web test asserting a remote image is blocked under the
   header.

## Refuted or lowered

- **F4 as written (P1/P2 stored XSS) is not confirmed.** The installed
  Mermaid 11.17.2 sanitizes the final serialized SVG with DOMPurify 3.4.17
  under strict, not only labels; `javascript:`/`data:` link URLs, scripts and
  event handlers are stripped; `click` callbacks are disabled outside loose and are
  never bound by this app. I found no bypass. Keep the finding as P3 for the
  single-sanitizer trust anchor, the misleading comment, the missing payload
  tests, and the CSP's `'unsafe-inline'` script policy.
- **F5 as written (P2 leak in production) is refuted.** `CSP_APP`'s `img-src`
  blocks remote images in read mode and live preview, including the share
  page; `Referrer-Policy: strict-origin-when-cross-origin` limits any residual
  request to the origin. The renderer-level permissiveness and the no-CSP dev
  server remain as P3 hardening.
- **The review's "no CSP" statement is wrong in fact.** `CSP_APP` exists at
  `staticweb.rs:13`, but its `script-src 'unsafe-inline'` means it does not
  mitigate F4. It does mitigate F5 through `img-src`.
- **"Both modes fetch remote images" needs a qualifier.** The code permits it
  in both, but the shipped app's CSP blocks it. In read mode, relative images
  are not mapped to the drive at all, so only absolute URLs work there; live
  preview maps relative paths correctly.
- **Other Markdown surfaces are not an additional sink.** All React Markdown
  renderers pass `rehypeSanitize`; mail HTML is in a sandboxed iframe; the
  Mermaid `dangerouslySetInnerHTML` is the only raw-HTML sink in shipped web
  source.
