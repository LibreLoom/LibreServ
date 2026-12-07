// Group 17: the photo lightbox. The full-screen layer's entrance and exit
// (`m-layer`), the media grow from the grid thumbnail to the fitted photo
// (`js:lightbox-media-grow`), the side panel sliding in and out
// (`m-resize-x` + `m-panel-in`), the carousel pan (an imperative transform
// written straight to the track, no CSS recipe), and the two media states the
// viewer can land in: a video the browser cannot decode, and an image whose
// bytes are gone.
//
// NOT covered, because the code does not contain it: there is no pinch, wheel
// or double-click zoom in PhotoLightbox (no wheel/dblclick/pointer handler on
// the stage; `js:lightbox-zoom` in coverage.json names nothing). See
// reports/17-lightbox.md.
//
// The fake gallery's photos are tiny inline SVG data URLs, so a case here
// measures the lightbox's own work (layer, panel, media elements, commit) and
// never a multi-megapixel decode. The video has no real file in the fake, so
// the video case measures the failure path, which is what a viewer sees there.

/** The layer is the one element that owns the full-viewport fade. */
const LAYER = '[data-slot="photo-lightbox"]';
const STAGE = '[data-slot="photo-lightbox-stage"]';

/**
 * Scroll a grid photo into view and let its gated thumbnail paint. Setup only:
 * neither the scroll nor the wait may sit inside the measured window.
 * @param {import("@playwright/test").Page} page
 * @param {string} namePrefix
 */
async function revealPhoto(page, namePrefix) {
  const cell = page.locator(`button[aria-label^="${namePrefix}"]`).first();
  await cell.scrollIntoViewIfNeeded();
  await page.waitForTimeout(200);
}

/**
 * Open a grid photo. `dispatchEvent` keeps Playwright's actionability wait out
 * of the measured window.
 * @param {import("@playwright/test").Page} page
 * @param {string} namePrefix
 */
async function openPhoto(page, namePrefix) {
  await page.locator(`button[aria-label^="${namePrefix}"]`).first().dispatchEvent("click");
}

/** Wait for the layer to finish fading in and the media to settle. */
async function settleLightbox(page) {
  await page.waitForSelector(LAYER, { timeout: 10_000 });
  await page.waitForTimeout(600);
}

// The touch-drag case needs a CDP touchscreen and shares it between setup and
// trigger; the runner is serial (one worker, one page), so module scope is safe.
/** @type {import("@playwright/test").CDPSession | null} */
let touchSession = null;

/** @type {import("../measure.js").MotionCase[]} */
export default [
  {
    id: "lightbox/open-first",
    group: "lightbox",
    // m-layer is the viewport-sized fade; js:lightbox-media-grow is the scale
    // from the thumbnail's footprint to the fitted photo on the media element.
    covers: ["m-layer", "js:lightbox-media-grow"],
    scenario: { id: "gallery/normal", url: "/photos" },
    ready: 'button[aria-label^="IMG_0001.jpg"]',
    settle: 700,
    // Entrance 200ms, then the grow's 450ms transform once the media is decoded.
    ms: 1000,
    async setup(page) {
      await revealPhoto(page, "IMG_0001.jpg");
    },
    async trigger(page) {
      await openPhoto(page, "IMG_0001.jpg");
    },
  },
  {
    id: "lightbox/close-escape",
    group: "lightbox",
    covers: ["m-layer"],
    scenario: { id: "gallery/normal", url: "/photos" },
    ready: 'button[aria-label^="IMG_0001.jpg"]',
    settle: 700,
    ms: 500,
    async setup(page) {
      await revealPhoto(page, "IMG_0001.jpg");
      await openPhoto(page, "IMG_0001.jpg");
      await settleLightbox(page);
    },
    async trigger(page) {
      // Escape is the lightbox's own window handler: no hit-test.
      await page.keyboard.press("Escape");
    },
  },
  {
    id: "lightbox/next-arrow",
    group: "lightbox",
    covers: ["js:lightbox-media-grow"],
    scenario: { id: "gallery/normal", url: "/photos" },
    ready: 'button[aria-label^="IMG_0001.jpg"]',
    settle: 700,
    // The next photo's full-res pane mounts after the 320ms prime delay, then
    // grows for 450ms; the track spring runs before that.
    ms: 1300,
    async setup(page) {
      await revealPhoto(page, "IMG_0001.jpg");
      await openPhoto(page, "IMG_0001.jpg");
      await settleLightbox(page);
      // Record any opacity/transform transition that hits the layer itself. A
      // next/prev that remounts the layer or flips its data-state would run
      // the full-screen entrance again; it must not.
      await page.evaluate((layerSelector) => {
        const layer = document.querySelector(layerSelector);
        /** @type {any} */ (window).__layerNode = layer;
        /** @type {any} */ (window).__layerToken = `${Date.now()}:${Math.random()}`;
        /** @type {any} */ (window).__layerFx = [];
        document.addEventListener(
          "transitionrun",
          (event) => {
            /** @type {any} */ (window).__layerFx.push(
              `${event.target === layer ? "layer" : "other"}:${event.propertyName}`,
            );
          },
          true,
        );
      }, LAYER);
    },
    async trigger(page) {
      await page.keyboard.press("ArrowRight");
      await page.waitForTimeout(1100);
      const result = await page.evaluate((layerSelector) => {
        const w = /** @type {any} */ (window);
        return {
          token: w.__layerToken,
          sameLayer: w.__layerNode === document.querySelector(layerSelector),
          layerFx: w.__layerFx.filter((/** @type {string} */ fx) => fx.startsWith("layer:")),
          state: document.querySelector(layerSelector)?.getAttribute("data-state"),
          photo: document
            .querySelector('[data-current-photo] img[alt]:not([alt=""])')
            ?.getAttribute("alt"),
        };
      }, LAYER);
      // A dev-server reload (another file saved) wipes the probe; that is the
      // environment, not the lightbox.
      if (result.token === undefined) {
        throw new Error("the page reloaded (dev-server HMR) inside the measured window");
      }
      if (!result.sameLayer) throw new Error("the lightbox layer remounted on next-photo");
      if (result.layerFx.length > 0) {
        throw new Error(`the layer re-animated on next-photo: ${result.layerFx.join(", ")}`);
      }
      if (result.state !== "open") throw new Error("the layer left its open state on next-photo");
      if (!result.photo) throw new Error("next-photo did not land on a current photo");
    },
  },
  {
    id: "lightbox/swipe-pan",
    group: "lightbox",
    // The pan itself is a rAF-free direct write of `transform` on the track
    // (no Animation object to sample); the next photo's grow is the animation
    // the sampler can see.
    covers: ["js:lightbox-media-grow"],
    scenario: { id: "gallery/normal", url: "/photos" },
    ready: 'button[aria-label^="IMG_0001.jpg"]',
    settle: 700,
    ms: 1300,
    async setup(page) {
      await revealPhoto(page, "IMG_0001.jpg");
      await openPhoto(page, "IMG_0001.jpg");
      await settleLightbox(page);
      touchSession = await page.context().newCDPSession(page);
      await touchSession.send("Emulation.setTouchEmulationEnabled", {
        enabled: true,
        maxTouchPoints: 5,
      });
    },
    async trigger(page) {
      const box = await page.locator(STAGE).boundingBox();
      if (!box || !touchSession) throw new Error("no stage to drag");
      const y = box.y + box.height / 2;
      const from = box.x + box.width * 0.72;
      const to = box.x + box.width * 0.28;
      const steps = 12;
      await touchSession.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x: from, y }],
      });
      for (let step = 1; step <= steps; step += 1) {
        const x = from + ((to - from) * step) / steps;
        await touchSession.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [{ x, y }],
        });
      }
      // The release point must be in `touchPoints` for Chrome to put it in
      // `changedTouches`, which the lightbox reads to compute the fling.
      await touchSession.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        touchPoints: [],
      });
      await page.waitForTimeout(1000);
      const track = await page.evaluate(
        (stageSelector) => {
          const stage = document.querySelector(stageSelector);
          const el = stage?.querySelector('[data-slot="photo-lightbox-track"]');
          return {
            transform: el ? getComputedStyle(el).transform : null,
            current: document
              .querySelector('[data-current-photo] img[alt]:not([alt=""])')
              ?.getAttribute("alt"),
          };
        },
        STAGE,
      );
      if (!track.current) throw new Error("the swipe did not land on a photo");
    },
  },
  {
    id: "lightbox/info-open",
    group: "lightbox",
    covers: ["m-resize-x", "m-panel-in"],
    scenario: { id: "gallery/normal", url: "/photos" },
    ready: 'button[aria-label^="IMG_0001.jpg"]',
    settle: 700,
    ms: 700,
    async setup(page) {
      await revealPhoto(page, "IMG_0001.jpg");
      await openPhoto(page, "IMG_0001.jpg");
      await settleLightbox(page);
    },
    async trigger(page) {
      // Attribute selector, not getByRole: role-name resolution walks the whole
      // photo grid and lands inside the measured window.
      await page.locator('[aria-label="Photo details"]').first().dispatchEvent("click");
    },
  },
  {
    id: "lightbox/info-close",
    group: "lightbox",
    covers: ["m-resize-x", "m-panel-in"],
    scenario: { id: "gallery/normal", url: "/photos" },
    ready: 'button[aria-label^="IMG_0001.jpg"]',
    settle: 700,
    ms: 600,
    async setup(page) {
      await revealPhoto(page, "IMG_0001.jpg");
      await openPhoto(page, "IMG_0001.jpg");
      await settleLightbox(page);
      await page.locator('[aria-label="Photo details"]').first().dispatchEvent("click");
      // The width glide is 300ms; leave the panel and its map still.
      await page.waitForTimeout(700);
    },
    async trigger(page) {
      await page.locator('[aria-label="Close details"]').first().dispatchEvent("click");
    },
  },
  {
    id: "lightbox/next-arrow-details",
    group: "lightbox",
    covers: ["js:lightbox-media-grow"],
    scenario: { id: "gallery/normal", url: "/photos" },
    ready: 'button[aria-label^="IMG_0001.jpg"]',
    settle: 700,
    ms: 1300,
    async setup(page) {
      await revealPhoto(page, "IMG_0001.jpg");
      await openPhoto(page, "IMG_0001.jpg");
      await settleLightbox(page);
      await page.locator('[aria-label="Photo details"]').first().dispatchEvent("click");
      await page.waitForTimeout(700);
    },
    async trigger(page) {
      // With the panel (and its Leaflet map) open, a next-photo re-renders the
      // whole lightbox. This is the per-file cost of browsing with details up.
      await page.keyboard.press("ArrowRight");
    },
  },
  {
    id: "lightbox/video",
    group: "lightbox",
    // The fake has no video file, so the player's failure notice (m-late) is
    // what this case really shows; the layer fade is the same as any open.
    covers: ["m-layer", "m-late"],
    scenario: { id: "gallery/videos", url: "/photos" },
    ready: 'button[aria-label^="IMG_0002.mp4"]',
    settle: 700,
    ms: 1000,
    async setup(page) {
      await revealPhoto(page, "IMG_0002.mp4");
    },
    async trigger(page) {
      await openPhoto(page, "IMG_0002.mp4");
    },
  },
  {
    id: "lightbox/broken-image",
    group: "lightbox",
    covers: ["m-layer", "m-late"],
    scenario: { id: "gallery/broken-thumbs", url: "/photos" },
    ready: 'button[aria-label^="IMG_0001.jpg"]',
    settle: 700,
    // The failed bytes answer mid-entrance; the notice is the m-late fade.
    ms: 1000,
    async setup(page) {
      await revealPhoto(page, "IMG_0001.jpg");
    },
    async trigger(page) {
      await openPhoto(page, "IMG_0001.jpg");
    },
  },
];
