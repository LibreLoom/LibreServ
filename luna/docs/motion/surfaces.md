# Motion surface ledger

This is the map behind the contract in `plan.md` for the M3 Expressive scheme.
Every surface that can appear, disappear, grow, shrink or move is listed with
the recipe it uses. A text or icon swap inside a box that keeps its size and
place is not movement, and stays instant.

The one exclusion by decision: hover. Hover colour, ring and border changes
answer at once; `m-state` carries no transition and `m-press` animates only
`scale`.

## Page and segment switches

| Surface | Change | Recipe |
| --- | --- | --- |
| Every route (`App.jsx`) | New page after the first paint | `m-page-enter` |
| Shared tabs (`SharedPage.jsx`) | Shared with you / Manage sharing | `SlidePages`, 350ms fast spatial spring |
| Photos segments and detail (`PhotosPage.jsx`) | Library / Albums / Places / Favorites / detail | `SlidePages` |
| Settings categories (`SettingsPage.jsx`) | Desktop and mobile category change | `m-page-enter` fade, not a page slide |
| Settings mobile list to content | Open a category, Back | `m-axis-x` gated on the change |
| Form builder tabs (`FormBuilder.jsx`) | Questions / Responses | `SlidePages`, 350ms fast spatial spring |
| Mailbak views (`MailbakShell.jsx`) | Mail, People, Attachments, Calendar, Storage, Settings | `SlidePages`, 350ms fast spatial spring |
| Mailbak phone list to reading pane (`MailView.jsx`) | Open a message, Back | `m-page-enter` fade, not a page slide |
| Form responder stages (`FormResponder.jsx`) | Picking / form / done | Motion `AnimatePresence` + `StageMotion` |
| Setup steps (`SetupPage.jsx`) | Each wizard step | `m-axis-x`, first step still |
| Login / recovery substeps | Sign in / register / recover | `m-axis-x` or `m-expand` with the card's measured height glide |

## Shell and overlays

| Surface | Change | Recipe |
| --- | --- | --- |
| Navbar menus (`Navbar.jsx`) | Open/close | `m-menu` + `usePresence` |
| Mobile menu button (`Navbar.jsx`) | Drag, release, snap to corner | Inline `left`/`top` while dragging; on release parks on CSS edge classes and glides with a `translate` WAAPI animation (`M3_TIME.direct`, spatial fast), instant when motion is off |
| Mobile navigation sheet | Open/close | `m-sheet` + `m-scrim` |
| User menu | Open/close | `m-menu` |
| File search (`FileSearch.jsx`) | Open/close | `m-dialog` + `m-scrim`, first-frame hold |
| File operations dock and rows | Insert, remove, status swap, progress | Motion (sanctioned file-ops exception) |
| Toasts (`Toaster.jsx`) | Enter, leave, drag, row fold | `m-toast`, `m-toast-row` |
| Tooltips | Open/close | `m-tooltip` |
| Dialogs (`ModalCard.jsx`, `ConfirmModal`) | Open/close | `m-dialog` + `m-scrim` + `usePresence` |
| Dropdowns and popovers | Open/close | `m-menu` + `usePresence` |
| Fullscreen viewer | Open/close | `m-layer` |
| Loading progress | Indeterminate and determinate | `m-progress-bar-*`, `m-progress-fill` |
| Theme change | Preset, custom palette, light, dark or system switch | root palette variables and palette dots, slow 1.5s melt on the effects-slow spring |
| Elevation | Any surface that used a shadow | a border or a ring; box shadows are banned |

## Dashboard

| Surface | Change | Recipe |
| --- | --- | --- |
| Settled dashboard content | Arrives after the first reveal | `m-late` gated on `waited` |
| Needs-you card | Expanded list | `useSpringExpand` rows; inserted rows `m-late` |
| Notices card | Row arrives | `PageNotice` (`Card late`) |
| Devices card | Dismiss / fold | `m-expand-margin` |
| Drive home card | Unplugged, ejected, summary or ready body | `m-late` per branch |
| Recents and Drives grid | First data | Stays still by design (test-pinned) |
| Header pills | A pill appears after its query | `m-late` |
| Greeting name | User identity resolves | `m-rise` |

## Files

| Surface | Change | Recipe |
| --- | --- | --- |
| Files page drive groups | Loaded, locked, unrecognized | `m-late` per group |
| Drive card body | Problem alert, ready summary or locked-stick prompt | `m-late` per branch |
| Drive explorer branches | Access spinner, upload-only, browser | `m-late` |
| File browser folder change | New listing | keyed `m-late`; first folder still |
| Selection bar / browse bar | Flip between modes | `m-late` / `m-late-down` |
| File browser empty and error states | Listing resolves | `m-late` |
| Sort and filter reorder | Rows move | `useFlipList` on `Table`; virtualized file rows stay still |
| Hover actions (share, download) | Appear beside a row | `SlideCollapse` |
| Upload drop chip | Enter / leave | `m-late` / `m-fade` with a timed unmount |
| File search results | Each result | `m-late` |
| File viewer panes | Open/close | `m-layer`, `m-late` |
| Slow-load notice | After 8s | `m-late` |
| Properties sheet | Late sections | `m-late`, modal height glide |
| Folder picker | Body resolves | `m-late`, `m-expand` |
| Mailbak list rows | Insert / reorder | `m-late`, `useFlipList` |
| Mailbak reading pane | Message loads | `Card late` |
| SQLite table / result | Switch | `m-handoff` with an exit timer |
| SQLite panels | Resize | `m-resize-x`, `m-resize-y` |
| Forms builder question body | Type change | `m-late` on the new option panel |
| Form responder page header | Page change | `m-late` keyed by page |
| Payment and signature controls | Async state change | `m-late` |
| Responses toolbar | Date popover | `m-menu` + `usePresence` |
| Responses filter list / selection bar | Appear | `m-late`, `m-late-down` |
| Responses content | Load | `m-late` |

## Photos

| Surface | Change | Recipe |
| --- | --- | --- |
| Filter chips | Apply / clear | `m-expand` container, `m-late` chips |
| Detail chrome | Enter a date, place, album or filter | `m-late` |
| Timeline day | Collapse / expand | `useSpringExpand` measured height |
| Timeline results | First page arrives | `m-late` on the results wrapper |
| Photo tile | Press and hold | `m-press-photo`, deeper with hold time, 90% cap |
| Segmented control (`SegmentedControl.jsx`) | Press a segment | `m-segment` + `m-indicator` swell the pill 6% while held; labels stay still |
| Toggle (`Toggle.jsx`) | Press the switch | `m-switch-thumb` grows 18% while held |
| Thumbnail image | Load | `m-fade` on the image; `m-skeleton` placeholder until it arrives |
| Lightbox thumbnail | Load | `m-skeleton` placeholder while the carousel pane's thumbnail arrives; `m-fade` on the thumbnail |
| Selection badge | Select / deselect | `m-check` with `data-checked` |
| Favorite heart (`FavoriteHeart.jsx`, lightbox actions) | Favorite or unfavorite; backend confirms, rejects, or takes too long | Favoriting: `favoriteFlight.js` rAF loop on M3E spatial springs, springing out through four spline poses with overshoot and squash-and-stretch then hanging in continuous slow float/sway; quick results reverse the spline from the live pose, and after 1000ms it returns home on the same spring with a landing squash and shows the comet `Spinner` beside it until the answer arrives. Unfavoriting: the filled heart layer fades on the effects spring in place, with the same slow-timer spinner; instant motion skips the flight |
| Toolbar | Search widens, Select appears | `m-flex-resize`, `m-slide` |
| Index status | Background work | `m-late`, busy spinner |
| Album grid | Sort | `useFlipList`; first load `m-late` |
| Info panel | Open / close | `m-resize-x`, `m-panel-in` |
| Lightbox | Open / close, page, zoom settle, photo swap | Open / close expands the clicked thumbnail into the fitted photo on a damped spring; paging and zoom settle run on the default spatial spring with release velocity, pinned at the target; the full photo grows from the thumbnail footprint and squares its corners with `m-media-grow`; the photo tracks the finger while dragging and pinching (videos skip zoom and pinch); the filename follows the same live progress at low amplitude (a 12px slide and crossfade) so it stays smooth at low frame rates |
| Lightbox thumbnail loading ring | Full media still in flight on the active pane, including while lite | `m-thumb-ring` fades in / out while `ThumbRingArc` runs a 1200ms M3 Expressive breath: a quick stretch from 16% to 54% of the perimeter with a fixed stroke whose inner edge stays flush with the thumbnail, then a longer recoil with a spring-kicked rotation surge |
| Lightbox video player (`VideoPlayer.jsx`, `MediaSlider.jsx`; Photos and Files) | Video ready, playback state, fullscreen chrome, speed menu, slider drag | Center play/replay (`m-fade`, `m-press`) and the buffering pill (`m-fade`) appear while paused or buffering; controls arrive with `m-late` (`m-fade` in fullscreen, hidden after 2.5s idle); the speed menu uses `m-menu` + `usePresence`; seek and volume sliders move their fill and thumb with `m-indicator-fit` / `m-indicator`, buffered fill uses `m-progress-scale`, the scrub preview uses `m-late`, and the controls use `m-press` / `m-press-row` |
| Selection action bar | Select mode | WAAPI M3 Expressive spatial + effects springs |
| Places map | Pinned still on first paint | No entrance by design |
| Places map draw control | Enter draw, area drawn | M3 keyframes (fast spatial + fast effects) on the content; pill width on `useSmoothResize` fast spatial |

## Shared, settings and setup

| Surface | Change | Recipe |
| --- | --- | --- |
| Shared page body | Access query resolves | `m-late` |
| Shared table rows | Sort / filter | `useFlipList` |
| Share sheet | Sections and rows arrive | `ModalCard` height glide, `m-late` |
| Settings category content | Switch | `m-page-enter` fade |
| Settings search results | Query resolves / reorders | `m-late`, `useFlipList` |
| Settings search clear button | Query appears | `SlideCollapse` |
| Settings sidebar | Category inserted / removed | `useFlipList` |
| Settings cards | Row appears, collapsible | `Card late`, `useSpringExpand` |
| Appearance palette chips (`AppearanceCategory.jsx`) | Pick a preset | `useSmoothResize` fast spatial chip width spring + `m-check` tick |
| Cloud backup states | Connected / loading / empty / list | `m-late` per branch, `useFlipList` rows |
| Device code panel | Created / dismissed | `m-late` |
| Users private-folder cards | Query resolves | `Card late` |
| System checks / storage / licenses | Loading to result, results already cached on mount | `m-skeleton`, `m-late`, measured height glide (`useAnimatedHeight`) |
| System updates | Status, action block, error | `m-late` |
| Preflight steps | Results, issues, actions | `m-late` |
| Setup card | Step change, loader | `m-axis-x`, `m-fade`; the shared static `Card` sizes with its content in real time |
| Recovery wizard | Selector changes | `Callout` and `InlineError` late; outer `Card` sizes in real time |
| Public share | Loading to album / files, locked card | `m-late`, `Card late` |
| NotFound results | Search resolves | `m-late` on the list/result blocks |

## Shared UI primitives

| Primitive | Motion |
| --- | --- |
| `Button` | Press scale, spring width resize, spinner/label crossfade |
| `Card` | Static, content-sized by default; opt-in measured spring height with `noHeightAnim={false}` (tracks an animated child's height directly instead of double-animating); optional `m-late` |
| `PageNotice`, `EmptyState`, `Callout`, `InlineError` | `m-late` |
| `Table` | Row press, `useFlipList` reorder |
| `Toggle`, `SegmentedControl`, `AnimatedCheckbox` | Switch spring, `m-indicator`, `m-check` |
| `CollapsibleSection`, `SlideCollapse` | `useSpringExpand` measured height, `m-slide` |
| `Spinner`, `LinearProgress`, `LoadingBar` | `m-comet`, `m-progress-*`, `m-loading-bar` |
| `RollingNumber` | `m-indicator` odometer |
| `SettingsSidebar`, `SettingsSearch`, `SettingsCard` | `useFlipList`, `m-late` |

## What is intentionally instant

- Hover: colour, ring and border changes. This is the one exclusion by
  decision.
- A text, number or icon swap inside a box that keeps its size and position.
- The first paint of anything already on screen: header, cards, rows, grids,
  route shell, page title.
- Responsive reflow caused by a window resize.
- Virtualized file rows during sort and filter: recycling rows must not
  animate individually; the container explains the change.

## Verification

```bash
cd luna/web
npm run scan:motion      # recipes, hover rule, switch spring
npm run scan:colors
npm run typecheck
```

For a live check, open any dev page with `?__motionAudit`. The audit starts
after first paint and reports surface-sized elements that appeared or
disappeared without a recipe. It ignores busy placeholders and treats a
`SlidePages` cell as one animated surface. Read the report in the console or
with `window.__motionAudit.report()`.

The component suites cover the open/closed and reduced-motion paths for every
primitive that owns motion. The exact counts and the latest run are in the
commit that changed this file; a run is only started when verification is
authorized.
