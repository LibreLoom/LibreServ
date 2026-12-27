# Animation performance pass

Every animation in the Luna web UI, measured while it runs. A case opens a
real scenario against the fake lunad, performs one interaction, and samples
frame pacing, long tasks and Chrome's own layout/style counters for the whole
animation (see `measure.js` and `sample.js`).

A case **fails** when a 60Hz frame is missed, when one frame is long enough to
read as a hitch, when a main-thread task over 50ms blocks the animation, or
when nothing animated at all (a case that measured nothing is a gap, not a
pass). Budgets live in `budgets.json`.

## Running

```sh
cd luna/web
npm run dev                       # fake lunad + app, http://127.0.0.1:5199

# everything, dev server (pessimistic: StrictMode, unminified)
LUNA_MOTION_BASE_URL=http://127.0.0.1:5199 npm run perf:motion

# one group
LUNA_MOTION_CASES=dashboard/ npm run perf:motion

# what index.html will see in production, with the fake still in it
npm run perf:motion:build
npm run perf:motion:serve         # http://127.0.0.1:5201
LUNA_MOTION_BASE_URL=http://127.0.0.1:5201 npm run perf:motion
```

| Variable | Default | Meaning |
|---|---|---|
| `LUNA_MOTION_BASE_URL` | `http://127.0.0.1:5199` | running app (dev server or `perf:motion:serve`) |
| `LUNA_MOTION_CASES` | all | comma-separated case id prefixes, e.g. `dashboard/,ui/toast` |
| `LUNA_MOTION_CPU` | 1 | CDP CPU throttle factor; 4 emulates a slow machine |
| `LUNA_MOTION_SOFT` | — | `1` reports failures without failing the run |
| `LUNA_MOTION_HEADED` | — | `1` shows the browser |
| `LUNA_MOTION_SOFTWARE` | — | `1` forces SwiftShader; by default the host GPU is used through ANGLE |

Headless Chromium defaults to SwiftShader (software rasterization), which
makes every masked or large composited layer look much worse than on a real
machine. The config passes `--use-gl=angle --use-angle=gl` when the host has a
GPU, and records which raster was used in the result file. Measure both when a
composited animation looks slow: if it is clean on the GPU and dirty in
software, the recipe is fine and the device's rasterizer is the story.

Results go to `luna/perf/results/web-motion-<run>.json` and
`web-motion-latest.json` (gitignored). Each row carries the frame p50/p95/max,
missed frames, longest task, layout and style counts, and the animations that
actually ran, with their properties and target size.

**Run one at a time.** Frame pacing is only comparable when nothing else is
drawing; a run beside another browser measures the machine, not the animation.

## Writing a case

`cases/<group>.js` default-exports an array. A case is a scenario, an optional
setup, one measured interaction, and what should animate:

```js
export default [
  {
    id: "ui/button-press",
    group: "ui",
    covers: ["m-press"],                 // recipes or JS animations this proves
    scenario: { id: "dashboard/calm", url: "/" },
    ms: 500,                             // sampled window, ms
    async trigger(page) {
      await page.getByRole("button", { name: "Open" }).first().dispatchEvent("click");
    },
  },
];
```

Rules that keep the numbers honest:

- `trigger` starts the animation. Do the cheap setup in `setup(page)` (open a
  menu, scroll into view) so the measured window holds only the animation.
- Use `dispatchEvent("click")` (or `dispatchEvent("pointerdown")` + `up`) so
  Playwright's actionability checks do not sit inside the measured window.
  Use `page.mouse` for real drags, and add `steps` so the pointer moves.
- `ms` covers the animation plus its tail; 400ms for a 150ms recipe, 900ms for
  a page change.
- A case that reloads the page mid-run needs the fake's world to survive:
  set `persist: true`. By default the fake does not serialise its world, because
  a big world is a multi-megabyte sessionStorage write inside the measured
  window.
- An animation driven from JavaScript with no Web Animation to observe (a drag
  transform, a Leaflet pan) sets `allowNoAnimation: true`; the row records
  `js_driven` and still enforces frame pacing and long tasks.
- `covers` must name the recipe(s) the case proves. Coverage is checked
  against the recipes in `shared/ui/motion/motion.css` and the JS animation
  modules listed in `coverage.json`.
- A case that cannot run on the fake (office editors, real lunad only) belongs
  in `cases/real-lunad.js` with `skip: "reason"`; it is reported as skipped,
  never as a pass.

Scenario ids and their start routes are in `SCENARIOS.md` (generated from
`src/dev/scenarios/*.scenarios.js`).

## The groups

The pass is split into 32 groups; each owns a set of files and recipes so two
people never measure the same animation twice. `covers` in the case files is
the record of who proved what.

| # | Group | Owned files | Recipes | JS |
|---|---|---|---|---|
| 01 | Buttons, cards, pills | `shared/ui/components/ui/Button.jsx`, `CardButton.jsx`, `LayeredPill.jsx`, `CopyableValue.jsx`, `TextLink.jsx`, `cards/{Card,ClickableCard,HeaderCard}.jsx`, `common/{Callout,InlineError}.jsx`, `hooks/useSmoothResize.js` | m-press, m-press-card, m-late, m-fade | js:header-card-strip, js:smooth-resize |
| 02 | Toggles, checkboxes, tables | `shared/ui/components/common/{Toggle,SegmentedControl,Table}.jsx`, `ui/AnimatedCheckbox.jsx`, `utils/shake.js` | m-switch, m-switch-thumb, m-indicator, m-tick, m-check | js:shake |
| 03 | Menus and tooltips | `shared/ui/components/common/Dropdown.jsx`, `ui/Tooltip.jsx` | m-menu, m-chevron, m-tooltip | |
| 04 | Dialogs | `shared/ui/components/cards/ModalCard.jsx` | m-dialog, m-scrim | js:animated-height |
| 05 | Toasts | `shared/ui/components/common/Toaster.jsx`, `context/ToastContext.jsx` | m-toast, m-toast-row, m-toast-ring, m-clamp | |
| 06 | Spinners and progress | `shared/ui/components/ui/{Spinner,DotMatrixLoader}.jsx`, `common/{LoadingBar,LinearProgress}.jsx` | m-comet, m-comet-dot, m-comet-center, m-spin, m-progress-bar, m-progress-bar-1, m-progress-bar-2, m-progress-fill, m-progress-scale, m-skeleton | js:dot-matrix-loader |
| 07 | Navbar and settings rail | `shared/ui/components/ui/Navbar.jsx`, `settings/{SettingsSidebar,SettingsUserCard}.jsx` | m-sheet, m-morph, m-scrim | |
| 08 | Folding panels, steps | `shared/ui/components/common/{CollapsibleSection,SlideCollapse,StepTransition}.jsx`, `luna/web/src/components/common/SlidePages.jsx` | m-expand, m-slide, m-axis-x, m-page-enter | js:slide-pages |
| 09 | Typing, counters, search | `shared/ui/components/ui/Typewriter.jsx`, `common/RollingNumber.jsx`, `settings/SettingsSearch.jsx`, `common/forms/FieldLabel.jsx`, `motion/useFlip.js` | m-caret | js:flip-list |
| 10 | Dashboard | `luna/web/src/pages/DashboardPage.jsx`, `components/dashboard/*`, `components/common/{SystemHealthPill,SoftwareUpdatePill,CheckStatusIcon,CheckStatusTag}.jsx` | m-rise, m-expand, m-expand-margin, m-menu, m-spin | |
| 11 | Files shell and drive menus | `luna/web/src/pages/FilesPage.jsx`, `App.jsx`, `components/files/{DriveFileExplorer,DriveMenu,NewItemMenu,UploadFilesPanel,ProtectSheet,FileRow,SlowLoadNotice,CreateNameModal,FolderPickerModal,InspectModal}.jsx` | m-late, m-layer, m-fade, m-menu, m-indicator, m-press | |
| 12 | File browser | `luna/web/src/components/files/FileBrowser.jsx` | m-late, m-late-down, m-layer, m-collapse-x, m-fade, m-skeleton | js:file-browser-reveal |
| 13 | Search overlay | `luna/web/src/components/files/{FileSearch,FileSearchRow,FileSearchStatus,FileSearchButton}.jsx` | m-dialog, m-scrim, m-resize-y, m-skeleton, m-fade | |
| 14 | Viewer and fullscreen editor | `luna/web/src/components/files/{FileViewer,FullscreenEditorFrame,DocumentLoadingScreen,EditorLoadingScreen}.jsx`, `editorLoadingContext.js`, `editorWarm.js` | m-layer, m-fade, m-press, m-spin | |
| 15 | File operations dock | `luna/web/src/components/files/fileOps/*`, `src/lib/fileOps/motion.js` | m-position-y | js:file-ops |
| 16 | Photos timeline | `luna/web/src/pages/PhotosPage.jsx`, `components/photos/{PhotoTimeline,PhotoThumb,PhotoIndexStatus,PhotosFilterSheet,DayJumpModal}.jsx` | m-expand, m-skeleton, m-check, m-press-row, m-late | js:timeline-scroll |
| 17 | Photo lightbox | `luna/web/src/components/photos/{PhotoLightbox,LightboxMedia,PhotoInfoPanel,VideoPlayer}.jsx`, `shared/ui/components/ui/MediaSlider.jsx` | m-layer, m-fade, m-late, m-menu, m-press, m-press-row, m-media-grow, m-resize-x, m-panel-in, m-progress-scale, m-indicator, m-indicator-fit | js:lightbox-zoom, js:lightbox-media-grow |
| 18 | Photos toolbar and selection | `luna/web/src/components/photos/{PhotosToolbar,SelectionActionBar,AddToAlbumModal}.jsx` | m-slide, m-flex-resize, m-press-row | js:selection-bar |
| 19 | Maps | `luna/web/src/components/photos/{PlacesMap,PlacesMapShell,GeozoneMap,GeozoneMapFrame,MapPlaceholder,MapAreaDraw,MapAreaFields,MapZoomControl}.jsx` | | js:places-map, js:map-area-draw |
| 20 | Forms builder and responses | `luna/web/src/components/files/forms/{FormBuilder,FormResponses,ResponseSummaries,ResponsesToolbar,FormResponseBadge}.jsx` | m-indicator, m-press, m-fade, m-late | js:form-reorder, js:form-responses |
| 21 | Forms responder and inputs | `luna/web/src/components/files/forms/{FormResponder,ResponderBlocks,FormBehaviorSettings}.jsx`, `forms/inputs/*` | m-tick, m-check, m-expand, m-slide, m-fade, m-press | js:form-responder |
| 22 | SQLite and data views | `luna/web/src/components/files/forms/sqlite/*`, `src/components/files/SqliteFileEditor.jsx` | m-resize-x, m-resize-y, m-handoff, m-fade | |
| 23 | Settings shell and appearance | `luna/web/src/pages/SettingsPage.jsx`, `components/settings/{SettingsContent,useSettingsSearch}.jsx`, `categories/{AppearanceCategory,StorageBreakdown,AccessCategory}.jsx` | m-page-enter, m-late, m-resize-x, m-fade, m-handoff | js:appearance-preview |
| 24 | Settings cards | `luna/web/src/components/settings/categories/{SystemUpdatesCard,SystemChecksCard,CloudBackupCategory,RemoteCategory,DeviceTokenAdvanced,UsersCategory,OpenSourceLicenses,DevicesCategory,LunaConnectCategory,AboutCategory,UpdateSourceCard,EditUserModal,ResetLunaCard}.jsx` | m-late, m-spin, m-expand, m-menu | |
| 25 | Setup | `luna/web/src/pages/SetupPage.jsx`, `components/setup/*` | m-axis-x, m-dot, m-progress-fill, m-expand, m-late | |
| 26 | Sign-in, 404, share pages | `luna/web/src/pages/{LoginPage,NotFoundPage,PublicSharePage,SharedPage}.jsx`, `components/share/*` | m-clamp-fade, m-slow-fade, m-late, m-dialog | |
| 27 | Recovery phrase and encryption | `luna/web/src/components/cloud/*`, `components/protect/*`, `pages/*` encryption surfaces | m-late, m-fade, m-expand | |
| 28 | Drives and formatting | `luna/web/src/components/drives/*`, `components/files/DriveHealthDetails.jsx`, `pages` drive setup | m-spin, m-late, m-progress-fill, m-dialog, m-slide | |
| 29 | Mail backup | `luna/web/src/components/files/mailbak/*` | m-press-row, m-page-enter, m-spin, m-late | |
| 30 | Document viewers | `luna/web/src/components/files/viewers/*`, `office/*`, `MarkdownTableEditor.jsx`, `markdownTables.css` | m-progress-scale, m-fade, m-late | js:epub-page-turn |
| 31 | Whiteboard and canvases | `luna/web/src/components/files/whiteboard/*`, `diagram/*`, `MermaidDiagram.jsx`, `office` canvas | | js:whiteboard, js:excalidraw |
| 32 | Motion system and global | `shared/ui/motion/*`, `shared/ui/context/ThemeContext.jsx`, `luna/web/src/index.css`, `luna/web/src/dev/motionAudit.js` | (theme fade, reduced motion) | js:theme-transition |
