// Group 19: maps.
//
// Leaflet does almost all of its motion in JavaScript: a zoom is a CSS
// `transform` transition on the tile container and the marker pane
// (`leaflet-zoom-anim`), a pan is a direct `transform` write on the map pane per
// pointer move, a cluster expansion is `map.setView(..., {animate: true})`, and
// a drawn area is a React state update that rewrites an SVG rect every frame.
// The Places tab's clustering runs on `moveend`/`zoomend`.
//
// The tile layer is real OpenStreetMap raster over the network, so these cases
// carry real tile decode/paint, unlike most of the pass. `js:places-map` is the
// Places tab map (PlacesMap.jsx + PhotoInfoPanel's mini map, which shares the
// Leaflet surface); `js:map-area-draw` is MapAreaDraw's pointer-drag rectangle.

const MAP = ".leaflet-container";
const ZOOM_IN = ".leaflet-control-zoom-in";
const ZOOM_OUT = ".leaflet-control-zoom-out";
const PLACES_TAB = '[role="radio"][aria-label="Places"]';
const DRAW_PENCIL = '[aria-label="Draw a custom area"]';

/**
 * Wait for the first tiles to have decoded, so a case never measures the lazy
 * chunk request or an empty tile pane. Setup only.
 * @param {import("@playwright/test").Page} page
 * @param {number} min
 */
async function settleTiles(page, min = 6) {
  await page.waitForSelector(`${MAP} img.leaflet-tile`, { timeout: 15_000 });
  await page
    .waitForFunction(
      (n) => {
        const tiles = [...document.querySelectorAll(".leaflet-container img.leaflet-tile")];
        return tiles.filter((img) => img.complete && img.naturalWidth > 0).length >= n;
      },
      min,
      { timeout: 15_000 },
    )
    .catch(() => {});
  // Leaflet's zoom/fade classes settle within 250ms of the last setView.
  await page.waitForTimeout(400);
}

/** @param {import("@playwright/test").Page} page */
async function mapBox(page) {
  const box = await page.locator(MAP).first().boundingBox();
  if (!box) throw new Error("no map on the page");
  return box;
}

/** @param {import("@playwright/test").Page} page */
async function wheel(page, deltaY) {
  const box = await mapBox(page);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, deltaY);
}

/** @param {import("@playwright/test").Page} page */
async function dragAcrossMap(page, from = [0.3, 0.35], to = [0.7, 0.72], steps = 24) {
  const box = await mapBox(page);
  const x1 = box.x + box.width * from[0];
  const y1 = box.y + box.height * from[1];
  const x2 = box.x + box.width * to[0];
  const y2 = box.y + box.height * to[1];
  await page.mouse.move(x1, y1);
  await page.mouse.down();
  await page.mouse.move(x2, y2, { steps });
  await page.mouse.up();
}

/** @type {import("../measure.js").MotionCase[]} */
export default [
  {
    id: "maps/places-open",
    group: "maps",
    // The lazy Places chunk, Leaflet's own init (panes, layers, tile requests),
    // the fitBounds zoom transition and the first cluster render.
    covers: ["js:places-map"],
    scenario: { id: "gallery/places-many", url: "/photos" },
    ready: '[data-slot="photos-toolbar"]',
    settle: 900,
    // Chunk fetch, Leaflet init, one animated fitBounds, then tile decode.
    ms: 1800,
    async trigger(page) {
      await page.locator(PLACES_TAB).dispatchEvent("click");
    },
  },
  {
    id: "maps/places-zoom-wheel",
    group: "maps",
    // Two wheel zoom steps in a row: each is Leaflet's 250ms tile-container
    // scale, and each pulls a new level of raster tiles.
    covers: ["js:places-map"],
    scenario: { id: "gallery/places-many", url: "/photos#places" },
    ready: MAP,
    settle: 1200,
    ms: 1400,
    async setup(page) {
      await settleTiles(page);
    },
    async trigger(page) {
      await wheel(page, -240);
      await page.waitForTimeout(320);
      await wheel(page, -240);
    },
  },
  {
    id: "maps/places-zoom-buttons",
    group: "maps",
    // The +/- control path (same zoom animation, but a click, and the control
    // is a link so the browser also paints the pressed state).
    covers: ["js:places-map"],
    scenario: { id: "gallery/places-many", url: "/photos#places" },
    ready: MAP,
    settle: 1200,
    ms: 1400,
    async setup(page) {
      await settleTiles(page);
    },
    async trigger(page) {
      await page.locator(ZOOM_IN).dispatchEvent("click");
      await page.waitForTimeout(360);
      await page.locator(ZOOM_OUT).dispatchEvent("click");
    },
  },
  {
    id: "maps/places-pan-drag",
    group: "maps",
    // A pan is direct manipulation, not an animation object: Leaflet's
    // Draggable writes a translate on the map pane per pointer move, and even
    // the release inertia is a PosAnimation rAF loop that `getAnimations()`
    // cannot see. `allowNoAnimation` says so to the runner; frame pacing,
    // long tasks and page errors are still enforced.
    covers: ["js:places-map"],
    allowNoAnimation: true,
    scenario: { id: "gallery/places-many", url: "/photos#places" },
    ready: MAP,
    settle: 1200,
    ms: 1400,
    async setup(page) {
      await settleTiles(page);
    },
    async trigger(page) {
      await dragAcrossMap(page);
    },
  },
  {
    id: "maps/cluster-expand",
    group: "maps",
    // Double-click a numbered cluster: expansionZoom + setView({animate:true}),
    // i.e. the fly-to a map area performs. The zoom animation scales the tile
    // container while the cluster list is rebuilt at the new zoom.
    covers: ["js:places-map"],
    scenario: { id: "gallery/places-many", url: "/photos#places" },
    ready: MAP,
    settle: 1200,
    ms: 1600,
    async setup(page) {
      await settleTiles(page);
    },
    async trigger(page) {
      const target = await page.evaluate(() => {
        const paths = [...document.querySelectorAll(".leaflet-overlay-pane path.leaflet-interactive")];
        // A cluster is drawn wider than a single place (clusterRadius grows with
        // the number of photos), so the widest path is a numbered cluster.
        const boxes = paths.map((p) => ({ p, r: p.getBoundingClientRect() }));
        boxes.sort((a, b) => b.r.width - a.r.width);
        const widest = boxes[0];
        if (!widest || widest.r.width < 26) return null;
        return { x: widest.r.x + widest.r.width / 2, y: widest.r.y + widest.r.height / 2 };
      });
      if (!target) throw new Error("no cluster marker to expand");
      await page.mouse.dblclick(target.x, target.y);
    },
  },
  {
    id: "maps/draw-area",
    group: "maps",
    // Enter draw mode (the pill content swaps in on the M3 Expressive
    // spatial and effects springs) and drag a box: every pointer frame
    // rewrites the Rectangle's SVG path.
    covers: ["js:map-area-draw"],
    scenario: { id: "gallery/places-many", url: "/photos#places" },
    ready: MAP,
    settle: 1200,
    ms: 2200,
    async setup(page) {
      await settleTiles(page);
    },
    async trigger(page) {
      await page.locator(DRAW_PENCIL).dispatchEvent("click");
      // The draw control's own swap-in is 150ms; the listeners are bound in an
      // effect on the same commit, so start the drag a frame later.
      await page.waitForTimeout(80);
      await dragAcrossMap(page, [0.28, 0.3], [0.66, 0.66], 18);
    },
  },
  {
    id: "maps/geozone-draw",
    group: "maps",
    // The same draw gesture inside the filter sheet's GeozoneMap: a Leaflet map
    // in a taller dialog, then fitBounds on the new box.
    covers: ["js:map-area-draw"],
    scenario: { id: "gallery/normal", url: "/photos" },
    ready: '[data-slot="photos-toolbar"]',
    settle: 900,
    ms: 2400,
    async setup(page) {
      await page.locator('[aria-label="Filters"]').first().dispatchEvent("click");
      await page.waitForSelector("#filter-where", { timeout: 10_000 });
      await page.locator("#filter-where").scrollIntoViewIfNeeded();
      // The sheet mounts the map 250ms after "Where" comes near (its own
      // deliberate delay), then Leaflet builds and tiles arrive.
      await page.waitForSelector(`${MAP}`, { timeout: 10_000 });
      await settleTiles(page);
    },
    async trigger(page) {
      // GeozoneMap starts in draw mode when it has no area yet.
      await dragAcrossMap(page, [0.3, 0.3], [0.72, 0.72], 18);
    },
  },
  {
    id: "maps/info-map-zoom",
    group: "maps",
    // The photo info panel's mini map (PhotoLocationMap): wheel zoom over a
    // small, canvas-backed map inside the open details panel.
    covers: ["js:places-map"],
    scenario: { id: "gallery/normal", url: "/photos" },
    ready: 'button[aria-label^="IMG_0001.jpg"]',
    settle: 700,
    ms: 1400,
    async setup(page) {
      await page.locator('button[aria-label^="IMG_0001.jpg"]').first().scrollIntoViewIfNeeded();
      await page.locator('button[aria-label^="IMG_0001.jpg"]').first().dispatchEvent("click");
      await page.waitForSelector('[data-slot="photo-lightbox"]', { timeout: 10_000 });
      await page.waitForTimeout(500);
      await page.locator('[aria-label="Photo details"]').first().dispatchEvent("click");
      await page.waitForTimeout(900);
      await settleTiles(page, 4);
    },
    async trigger(page) {
      await wheel(page, -240);
      await page.waitForTimeout(320);
      await wheel(page, -240);
    },
  },
];
