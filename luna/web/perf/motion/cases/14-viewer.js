// Group 14: the file viewer and the fullscreen editor frame.
//
// Surfaces:
//   - opening a file from the list: a text/markdown file goes straight to the
//     fullscreen frame (m-layer), while images and PDFs open the preview
//     dialog whose contents arrive with m-late;
//   - the cinema "Full view" layer for an image (m-layer) and its exit button
//     press (m-press);
//   - closing a fullscreen editor (m-layer) and the preview dialog opened from
//     a ?file= URL (m-dialog + m-scrim), which used to re-enter once before the
//     router cleared the parameter;
//   - switching the open document from the URL (no arrow-key stepping exists
//     in the viewer; a second file is reached by changing ?file=, the same path
//     Convert & open uses), which must not re-fade the whole layer;
//   - the editor loading screen handing off to the editor with m-fade.
//
// The scenarios are the real ones (the fake seeds real rows):
//   files/one-file       one text file
//   files/long-names     an 80+ character name in the rail
//   files/overview       the photo folder (beach.jpg)
//   files/view-text      ?file=notes.txt (the URL-opened editor)
//   files/view-pdf       ?file=paper.pdf (the URL-opened preview)
//   files/view-csv       ?file=table.csv (the URL-opened preview)

const WIDE = { width: 1280, height: 800 };
const PHOTOS = { id: "files/overview", url: "/files/d1?path=Photos/2024/Spain" };
const ONE_FILE = { id: "files/one-file", url: "/files/d1" };
const LONG = { id: "files/long-names", url: "/files/d1?path=Long" };
const VIEWERS = { id: "files/view-pdf", url: "/files/d1?path=Viewers" };
const TEXT_URL = { id: "files/view-text", url: "/files/d1?path=Viewers&file=notes.txt" };
const PDF_URL = { id: "files/view-pdf", url: "/files/d1?path=Viewers&file=paper.pdf" };

const ROW = "li[data-file-path]";

async function wide(page) {
  await page.setViewportSize(WIDE);
}

/** The editor surface is up and its loading screen has handed off. */
async function waitForEditor(page) {
  await page.waitForSelector('[data-slot$="-editor-surface"]', { timeout: 20_000 });
  await page.waitForFunction(
    () => !document.querySelector('[data-slot="matrix-loader"]'),
    null,
    { timeout: 20_000 },
  );
  // Let the editor's own first layout and content paint settle.
  await page.waitForTimeout(350);
}

/** Open a photo in the preview dialog, then its cinema layer. */
async function openPhotoFullView(page) {
  await page
    .locator('li[data-file-path="Photos/2024/Spain/beach.jpg"]')
    .first()
    .dispatchEvent("click");
  await page.getByRole("button", { name: "Full view" }).waitFor();
  await page.waitForTimeout(450);
  await page.getByRole("button", { name: "Full view" }).first().dispatchEvent("click");
  await page.waitForTimeout(450);
}

/** @type {import("../measure.js").MotionCase[]} */
export default [
  {
    // Text opens the fullscreen frame straight from the list: the whole
    // viewport-sized layer fades in (opacity only).
    id: "viewer/open-text-list",
    group: "viewer",
    covers: ["m-layer"],
    scenario: ONE_FILE,
    ready: 'li[data-file-path="only.txt"]',
    ms: 1200,
    async setup(page) {
      await wide(page);
    },
    async trigger(page) {
      await page.locator('li[data-file-path="only.txt"]').first().dispatchEvent("click");
    },
  },
  {
    // The same opening with an 80+ character name: the rail truncates it, and
    // the layer still fades. (The filename is not part of the animation, but a
    // long name is what makes the rail's writing-mode box big.)
    id: "viewer/open-text-long-name",
    group: "viewer",
    covers: ["m-layer"],
    scenario: LONG,
    ready: 'li[data-file-path$=".txt"]',
    ms: 1200,
    async setup(page) {
      await wide(page);
    },
    async trigger(page) {
      await page.locator('li[data-file-path$=".txt"]').first().dispatchEvent("click");
    },
  },
  {
    // The loading screen hands off to the editor with an opacity fade instead
    // of being removed on one frame. Same cheap open, but the window is long
    // enough to hold the editor's mount and the 200ms fade.
    id: "viewer/loading-handoff",
    group: "viewer",
    covers: ["m-fade"],
    scenario: ONE_FILE,
    ready: 'li[data-file-path="only.txt"]',
    ms: 1600,
    async setup(page) {
      await wide(page);
    },
    async trigger(page) {
      await page.locator('li[data-file-path="only.txt"]').first().dispatchEvent("click");
    },
  },
  {
    // An image opens the preview dialog first. The photo itself would arrive
    // late (preloaded off-DOM, then swapped in with m-late) - but the fake
    // patches only fetch/XHR, so the browser's own <img> request never reaches
    // it and answers 401. ImagePreviewPanel stays on its spinner, so the m-late
    // swap is real-lunad only. The image's fullscreen layer is measured by
    // viewer/fullview-open / -close.
    id: "viewer/open-image-list",
    group: "viewer",
    covers: [],
    skip: "the fake cannot serve <img> content (401), so ImagePreviewPanel never leaves its spinner and m-late never runs; needs a real lunad. The fullscreen image layer is covered by viewer/fullview-*",
    scenario: PHOTOS,
    ready: 'li[data-file-path="Photos/2024/Spain/beach.jpg"]',
    ms: 1600,
  },
  {
    // A PDF opens the preview dialog; the rendered page arrives with m-late.
    id: "viewer/open-pdf-list",
    group: "viewer",
    covers: ["m-late"],
    scenario: VIEWERS,
    ready: 'li[data-file-path="Viewers/paper.pdf"]',
    ms: 1100,
    async setup(page) {
      await wide(page);
    },
    async trigger(page) {
      await page
        .locator('li[data-file-path="Viewers/paper.pdf"]')
        .first()
        .dispatchEvent("click");
    },
  },
  {
    // "Full view" on a photo: the cinema layer covers the viewport. It must be
    // opacity only - no blur, no scale on a viewport-sized surface.
    id: "viewer/fullview-open",
    group: "viewer",
    covers: ["m-layer"],
    scenario: PHOTOS,
    ready: ROW,
    ms: 600,
    async setup(page) {
      await wide(page);
      await page
        .locator('li[data-file-path="Photos/2024/Spain/beach.jpg"]')
        .first()
        .dispatchEvent("click");
      await page.getByRole("button", { name: "Full view" }).waitFor();
      await page.waitForTimeout(450);
    },
    async trigger(page) {
      await page.getByRole("button", { name: "Full view" }).first().dispatchEvent("click");
      // The layer is the same element for the whole fade; assert what it animates.
      await page.waitForTimeout(60);
      const style = await page.locator('[data-slot="file-viewer-fullview"]').evaluate((el) => {
        const css = getComputedStyle(el);
        return {
          filter: css.filter,
          backdropFilter: css.backdropFilter,
          transform: css.transform,
          scale: css.scale,
        };
      });
      if (style.filter !== "none") throw new Error(`cinema layer filters: ${style.filter}`);
      if (style.backdropFilter !== "none") throw new Error(`cinema layer blurs: ${style.backdropFilter}`);
      if (style.transform !== "none" || style.scale !== "none") {
        throw new Error(`cinema layer transforms: ${style.transform} / ${style.scale}`);
      }
    },
  },
  {
    id: "viewer/fullview-close",
    group: "viewer",
    covers: ["m-layer"],
    scenario: PHOTOS,
    ready: ROW,
    ms: 600,
    async setup(page) {
      await wide(page);
      await openPhotoFullView(page);
    },
    async trigger(page) {
      await page.keyboard.press("Escape");
    },
  },
  {
    // The exit button's own press feedback: the icon button shrinks in place.
    // The pointer is held past the sample and released afterwards, so the click
    // that leaves full view never lands inside the measured window.
    id: "viewer/fullview-exit-press",
    group: "viewer",
    covers: ["m-press"],
    scenario: PHOTOS,
    ready: ROW,
    ms: 400,
    async setup(page) {
      await wide(page);
      await openPhotoFullView(page);
    },
    async trigger(page) {
      await page.mouse.up().catch(() => {});
      const exit = page.getByRole("button", { name: "Exit full view" });
      const box = await exit.boundingBox();
      if (!box) throw new Error("Exit full view is not laid out");
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.waitForTimeout(560);
      await page.mouse.up().catch(() => {});
    },
  },
  {
    // Closing a preview opened from a URL. The parent clears ?file= through the
    // router, so `open` stays true for a render or two after the exit: without
    // the local dismiss flag the dialog re-enters once (out -> in -> out).
    id: "viewer/close-pdf-url",
    group: "viewer",
    covers: ["m-dialog", "m-scrim"],
    scenario: PDF_URL,
    ready: '[data-slot="dialog-content"]',
    ms: 900,
    async setup(page) {
      await wide(page);
      await page.waitForTimeout(350);
    },
    async trigger(page) {
      // Watch the whole exit: the dialog must be gone for good, never added back.
      await page.evaluate(() => {
        window.__viewerReentered = 0;
        window.__viewerObserver = new MutationObserver((records) => {
          for (const record of records) {
            for (const node of record.addedNodes) {
              if (node.nodeType === 1 && node.getAttribute?.("data-slot") === "dialog-overlay") {
                window.__viewerReentered += 1;
              }
            }
          }
        });
        window.__viewerObserver.observe(document.body, { childList: true, subtree: true });
      });
      await page.keyboard.press("Escape");
      await page.waitForTimeout(700);
      const result = await page.evaluate(() => {
        window.__viewerObserver.disconnect();
        return {
          reentered: window.__viewerReentered,
          open: document.querySelectorAll('[data-slot="dialog-overlay"]').length,
        };
      });
      if (result.reentered > 0) throw new Error("the viewer re-entered after its close");
      if (result.open > 0) throw new Error("the viewer did not finish closing");
    },
  },
  {
    // The URL-opened text editor, closed with one Escape (m-layer exit).
    id: "viewer/close-text-url",
    group: "viewer",
    covers: ["m-layer"],
    scenario: TEXT_URL,
    ready: '[data-slot="file-viewer-overlay"]',
    ms: 700,
    async setup(page) {
      await wide(page);
      await waitForEditor(page);
    },
    async trigger(page) {
      await page.keyboard.press("Escape");
    },
  },
  {
    // The same close from the list-opened editor.
    id: "viewer/close-text-list",
    group: "viewer",
    covers: ["m-layer"],
    scenario: ONE_FILE,
    ready: 'li[data-file-path="only.txt"]',
    ms: 700,
    async setup(page) {
      await wide(page);
      await page.locator('li[data-file-path="only.txt"]').first().dispatchEvent("click");
      await waitForEditor(page);
    },
    async trigger(page) {
      await page.keyboard.press("Escape");
    },
  },
  {
    // A different file in the same open frame: the document changes, the frame
    // does not. The overlay must not re-run its entrance (no opacity
    // transition) and must not leave the screen for the list behind it.
    id: "viewer/switch-file",
    group: "viewer",
    covers: [],
    scenario: TEXT_URL,
    ready: '[data-slot="file-viewer-overlay"]',
    ms: 1200,
    async setup(page) {
      await wide(page);
      await waitForEditor(page);
    },
    async trigger(page) {
      // Watch from before the switch: the layer must not start an opacity
      // transition at any point in the change, not only at the 500ms check.
      await page.evaluate(() => {
        window.__layerReanimated = 0;
        window.__layerListener = (event) => {
          if (
            event.propertyName === "opacity"
            && event.target?.getAttribute?.("data-slot") === "file-viewer-overlay"
          ) {
            window.__layerReanimated += 1;
          }
        };
        document.addEventListener("transitionrun", window.__layerListener, true);
        const url = new URL(window.location.href);
        url.searchParams.set("file", "readme.md");
        window.history.pushState({}, "", url);
        window.dispatchEvent(new PopStateEvent("popstate", { state: {} }));
      });
      await page.waitForTimeout(500);
      const reanimated = await page.evaluate(() => {
        document.removeEventListener("transitionrun", window.__layerListener, true);
        return window.__layerReanimated;
      });
      if (reanimated > 0) throw new Error("the fullscreen layer re-ran its entrance on a file switch");
      await page.waitForSelector('[data-slot$="-editor-surface"]', { timeout: 20_000 });
    },
  },
];
