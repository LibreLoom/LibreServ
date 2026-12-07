// Group 31: whiteboard and canvases.
//
// Surfaces:
//   - the Excalidraw whiteboard (`WhiteboardEditor.jsx`, kind `whiteboard` for
//     `.excalidraw` files): its lazy chunk, the shared-doc hydration, the
//     scene restore into the canvas, and the drawing/panning gestures that
//     redraw the canvas from a rAF loop;
//   - the diagrams.net editor (`diagram/*`), a same-origin iframe whose canvas
//     is third-party code;
//   - Mermaid diagrams inside rendered Markdown (`MermaidDiagram.jsx`), a
//     one-shot SVG build, not an animation;
//   - the EuroOffice editor canvas (`office/*`), a DocsAPI iframe.
//
// The fake cannot run the office editor ("The fake Luna can't run the document
// editor"), so the office canvas is unreachable and is left to group 30's
// `viewers/office-open` skip. The whiteboard and draw.io packs ARE installed on
// this machine (the draw.io `pack.json` answers from lunad), so both editors
// mount. Their drawing, panning and zooming redraw a canvas from JavaScript
// with no Web Animation to observe, so those cases declare
// `allowNoAnimation: true`: the row records `js_driven` and still enforces
// frame pacing and the long-task budget (the same escape hatch a Leaflet pan
// needs).

const VIEWERS_MARKDOWN = {
  id: "files/view-markdown",
  url: "/files/d1?path=Viewers&file=readme.md",
};
const BOARD = "board.excalidraw";

/** 160 rectangles: a board that is not empty, so a redraw has real work. */
function boardScene() {
  return {
    type: "excalidraw",
    version: 2,
    source: "https://gt.plainskill.net/LibreLoom/LibreServ",
    elements: Array.from({ length: 160 }, (_, i) => ({
      id: `rect-${i}`,
      type: i % 4 === 0 ? "ellipse" : "rectangle",
      x: (i % 20) * 100 - 900,
      y: Math.floor(i / 20) * 90 - 320,
      width: 80,
      height: 60,
      angle: 0,
      strokeColor: "#1b1b1b",
      backgroundColor: "transparent",
      fillStyle: "hachure",
      strokeWidth: 1,
      strokeStyle: "solid",
      roughness: 1,
      opacity: 100,
      groupIds: [],
      frameId: null,
      roundness: null,
      seed: i + 1,
      version: 1,
      versionNonce: i,
      isDeleted: false,
      boundElements: [],
      updated: 1_700_000_000_000,
      link: null,
      locked: false,
    })),
    appState: {},
    files: {},
  };
}

/** A Markdown file with one large Mermaid flowchart (40 nodes, 40 edges). */
function mermaidMarkdown() {
  const edges = Array.from(
    { length: 40 },
    (_, i) => `  N${i}[Step ${i}] --> N${(i + 1) % 40}[Step ${(i + 1) % 40}]`,
  ).join("\n");
  return `# Plans\n\nSome text before the diagram.\n\n\`\`\`mermaid\nflowchart TD\n${edges}\n\`\`\`\n\nDone.\n`;
}

/**
 * Put a text file in the fake drive, so the viewer can open it by URL. The
 * folder listing was fetched before this runs; the case opens the file with
 * the same `?file=` change a link or the list makes.
 * @param {import("@playwright/test").Page} page
 * @param {string} path file path below the drive root
 * @param {string} text
 */
async function seedText(page, path, text) {
  await page.evaluate(
    ({ path, text }) => {
      const fs = /** @type {any} */ (window).__lunaFake.world.fs.d1;
      fs.nodes[path] = {
        kind: "file",
        size: text.length,
        modified: Math.floor(Date.now() / 1000) - 120,
        text,
      };
    },
    { path, text },
  );
}

/** Change the open document the way a link or the list does: URL + popstate. */
async function openFile(page, file) {
  await page.evaluate((file) => {
    const url = new URL(window.location.href);
    url.searchParams.set("file", file);
    window.history.pushState({}, "", url);
    window.dispatchEvent(new PopStateEvent("popstate", { state: {} }));
  }, file);
}

/** Close the Markdown editor the scenario opened, so the folder is showing. */
async function closeToFolder(page) {
  await page.keyboard.press("Escape");
  await page.waitForSelector('[data-slot="file-viewer-overlay"]', {
    state: "detached",
    timeout: 10_000,
  });
  await page.waitForTimeout(400);
}

/** @type {import("../measure.js").MotionCase[]} */
export default [
  {
    // The whiteboard surface from nothing: the fullscreen frame's entrance,
    // the loading screen, the ~1 MB Excalidraw chunk, the shared-doc
    // hydration, `restore` of the scene and the canvas mount. The loader is
    // the animation that runs while all of it happens.
    id: "canvas/whiteboard-open",
    group: "canvas",
    covers: ["js:whiteboard", "js:excalidraw"],
    scenario: VIEWERS_MARKDOWN,
    ready: '[data-slot="file-viewer-overlay"]',
    settle: 1200,
    ms: 5000,
    async setup(page) {
      await closeToFolder(page);
      await seedText(page, `Viewers/${BOARD}`, JSON.stringify(boardScene()));
    },
    async trigger(page) {
      await openFile(page, BOARD);
      await page.waitForSelector(".excalidraw__canvas", { timeout: 20_000 });
    },
  },
  {
    // Drawing: pointer down, 60 pointer moves (one per frame, the way a hand
    // moves) and up. Excalidraw's canvas is redrawn from its own rAF loop
    // (`EXCALIDRAW_THROTTLE_RENDER`); no CSS or WAAPI animation runs during the
    // gesture, so the case is marked `allowNoAnimation`. `js:whiteboard` is the
    // WhiteboardEditor surface: every move also runs its `onChange` handler.
    id: "canvas/whiteboard-draw",
    group: "canvas",
    allowNoAnimation: true,
    covers: ["js:whiteboard"],
    scenario: VIEWERS_MARKDOWN,
    ready: '[data-slot="file-viewer-overlay"]',
    settle: 1200,
    // 60 moves at one per frame (CDP round-trips add their own time), then
    // the pointer-up commit and a settling tail.
    ms: 4500,
    async setup(page) {
      await closeToFolder(page);
      await seedText(page, `Viewers/${BOARD}`, JSON.stringify(boardScene()));
      await openFile(page, BOARD);
      await page.waitForSelector(".excalidraw__canvas", { timeout: 20_000 });
      // Let the canvas' first paint and the theme/UI settle, then pick the
      // rectangle tool the way the toolbar does.
      await page.waitForTimeout(1400);
      await page
        .locator('.excalidraw [data-testid="toolbar-rectangle"]')
        .first()
        .dispatchEvent("click");
      await page.waitForTimeout(300);
      await page.mouse.move(300, 300);
    },
    async trigger(page) {
      await page.mouse.down();
      for (let i = 1; i <= 60; i += 1) {
        // One pointer move per 16ms frame: 60 frames of a drawn stroke.
        await page.mouse.move(300 + i * 8, 300 + Math.sin(i / 5) * 120, { steps: 1 });
        await page.waitForTimeout(16);
      }
      await page.mouse.up();
      // The stroke must be a real scene change: the frame's Save button turns
      // on when the whiteboard reports unsaved work.
      await page.waitForFunction(
        () => [...document.querySelectorAll('button[aria-label="Save"]')].some((b) => !b.disabled),
        null,
        { timeout: 5_000 },
      );
    },
  },
  {
    // Panning and wheel zooming the canvas: wheel scroll pans, ctrl+wheel
    // zooms, space+drag pans. The same JS-only canvas redraw, no animation
    // object to sample.
    id: "canvas/whiteboard-pan-zoom",
    group: "canvas",
    allowNoAnimation: true,
    covers: ["js:whiteboard"],
    scenario: VIEWERS_MARKDOWN,
    ready: '[data-slot="file-viewer-overlay"]',
    settle: 1200,
    ms: 4500,
    async setup(page) {
      await closeToFolder(page);
      await seedText(page, `Viewers/${BOARD}`, JSON.stringify(boardScene()));
      await openFile(page, BOARD);
      await page.waitForSelector(".excalidraw__canvas", { timeout: 20_000 });
      await page.waitForTimeout(1400);
      await page.mouse.move(640, 420);
    },
    async trigger(page) {
      for (let i = 0; i < 8; i += 1) {
        await page.mouse.wheel(0, -120);
        await page.waitForTimeout(40);
      }
      await page.keyboard.down("Control");
      for (let i = 0; i < 6; i += 1) {
        await page.mouse.wheel(0, -120);
        await page.waitForTimeout(40);
      }
      await page.keyboard.up("Control");
      await page.keyboard.down("Space");
      await page.mouse.move(500, 400);
      await page.mouse.down();
      for (let i = 1; i <= 40; i += 1) {
        await page.mouse.move(500 + i * 6, 400 + i * 2, { steps: 1 });
        await page.waitForTimeout(16);
      }
      await page.mouse.up();
      await page.keyboard.up("Space");
    },
  },
  {
    // The remote-cursor / remote-scene push loop (`scheduleRemotePush`): it
    // runs only when a peer writes to the shared doc. The fake's WebSocket
    // closes 200ms after the upgrade, so a whiteboard always falls back to a
    // solo document and no peer update ever arrives. Static audit in the
    // report, with the measured cost of its `readScene` step.
    id: "canvas/whiteboard-remote-cursor",
    group: "canvas",
    covers: ["js:whiteboard"],
    skip:
      "needs a second participant: the fake's WebSocket closes on upgrade, so the whiteboard is solo and `scheduleRemotePush` never runs (its per-frame `readScene` costs 1.1-19.5ms across 120-4000 elements, measured in the report)",
    scenario: VIEWERS_MARKDOWN,
    ms: 1600,
  },
  {
    // Opening a .drawio file from the list: the fullscreen frame, the pack
    // probe, the file fetch and the diagrams.net iframe booting its own app.
    id: "canvas/diagram-open",
    group: "canvas",
    covers: [],
    scenario: VIEWERS_MARKDOWN,
    ready: '[data-slot="file-viewer-overlay"]',
    settle: 1200,
    ms: 11000,
    async setup(page) {
      await closeToFolder(page);
    },
    async trigger(page) {
      await page
        .locator('li[data-file-path="Viewers/sketch.drawio"]')
        .first()
        .dispatchEvent("click");
      await page.waitForSelector('iframe[title^="Diagram editor"]', { timeout: 30_000 });
      // The iframe's own app finishing its first paint (its toolbar is in the
      // iframe document, same origin).
      const frame = page.frameLocator('iframe[title^="Diagram editor"]');
      await frame.locator(".geToolbarContainer, .geSidebarContainer").first().waitFor({ timeout: 30_000 });
    },
  },
  {
    // Mermaid inside rendered Markdown: the spinner while the engine loads,
    // then one synchronous SVG build. This is a one-shot render, not an
    // animation; the window measures its main-thread cost.
    id: "canvas/mermaid-render",
    group: "canvas",
    covers: [],
    scenario: VIEWERS_MARKDOWN,
    ready: '[data-slot="file-viewer-overlay"]',
    settle: 1200,
    ms: 7000,
    async setup(page) {
      await closeToFolder(page);
      await seedText(page, "Viewers/plan.md", mermaidMarkdown());
    },
    async trigger(page) {
      await openFile(page, "plan.md");
      await page.waitForSelector('[data-slot="mermaid-diagram"]', { timeout: 20_000 });
      await page.waitForSelector('[data-slot="mermaid-diagram"] svg', { timeout: 30_000 });
    },
  },
  {
    // The office canvas lives inside EuroOffice's DocsAPI iframe, which the
    // fake refuses outright ("The fake Luna can't run the document editor"),
    // so neither the host nor its canvas mounts on this tier.
    id: "canvas/office-canvas",
    group: "canvas",
    covers: [],
    skip:
      "the fake answers \"The fake Luna can't run the document editor\", so EuroOfficeHost never mounts and the DocsAPI iframe canvas does not exist; needs a real lunad with the EuroOffice pack",
    scenario: { id: "files/view-markdown", url: "/files/d1?path=Viewers&file=report.docx" },
    ms: 1600,
  },
];
