// Group 22: SQLite and data views. The schema sidebar's toggle, the SQL pane's
// measured height (m-resize-y) with a 60-row table underneath, and the
// Table <-> Result hand-off (m-handoff) after a real query.
//
// The sidebar's width glide (m-resize-x) was measured and removed: it relaid
// the 60-row data table out on every frame of its 250ms (95-127ms of layout in
// the harness). Its contents still fade (m-fade), which is the recipe the two
// toggle cases prove; m-resize-x itself is proven on the lightbox by group 17.
//
// The fake lunad has no database file (the demo tree is a family drive), so the
// case seeds one: a real SQLite file built here with sql.js, put in the fake
// world's Viewers folder, and served by a fetch wrapper for that one path. The
// editor is the real one, its worker is the real worker, and the animations are
// the real recipes; only the bytes come from the case. The route is opened with
// pushState + popstate so no document reload throws the seeded world away.
//
// Mounting the editor (sql.js wasm + the CodeMirror lazy import) is a separate
// case with no recipe claim: it is the baseline the animations play on top of,
// not an animation of its own.

import initSqlJs from "sql.js";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/** 60 people, built by sql.js so it is a real SQLite file, not filler bytes. */
async function buildDatabase() {
  const wasm = require.resolve("sql.js/dist/sql-wasm.wasm");
  const SQL = await initSqlJs({ locateFile: () => wasm });
  const db = new SQL.Database();
  db.run(
    "CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT, city TEXT, joined TEXT);",
  );
  db.run("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);");
  db.run("INSERT INTO notes (body) VALUES ('Kettle is on'), ('Bins on Tuesday');");
  const cities = [
    "Bristol", "Leeds", "Glasgow", "Cardiff", "York", "Bath", "Derby", "Hull",
  ];
  const insert = db.prepare(
    "INSERT INTO people (name, email, city, joined) VALUES (?, ?, ?, ?)",
  );
  for (let i = 1; i <= 60; i += 1) {
    insert.run([
      `Person ${i}`,
      `person${i}@example.com`,
      cities[i % cities.length],
      `2025-${String((i % 12) + 1).padStart(2, "0")}-${String((i % 28) + 1).padStart(2, "0")}`,
    ]);
  }
  insert.free();
  const bytes = db.export();
  db.close();
  return Buffer.from(bytes).toString("base64");
}

const DATABASE = await buildDatabase();
const FILE_URL = "/files/d1?path=Viewers&file=roster.sqlite";
const TABLE_ROWS = '[data-slot="sqlite-table-view"] tbody tr';
const RESULT_ROWS = '[data-slot="sqlite-result-view"] tbody tr';

/** Put the database in the fake world and serve its bytes for one path. */
async function seedDatabase(page) {
  await page.evaluate((base64) => {
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    const fs = /** @type {any} */ (window).__lunaFake.world.fs.d1;
    fs.nodes["Viewers/roster.sqlite"] = {
      kind: "file",
      size: bytes.length,
      modified: Math.floor(Date.now() / 1000) - 90,
    };
    const realFetch = window.fetch;
    window.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (
        url.includes("/files/content") &&
        decodeURIComponent(url).includes("roster.sqlite")
      ) {
        return new Response(bytes, {
          status: 200,
          headers: { "Content-Type": "application/vnd.sqlite3" },
        });
      }
      return realFetch(input, init);
    };
  }, DATABASE);
}

/** Open the viewer on the seeded file without a document reload. */
async function openViewer(page) {
  await page.evaluate((url) => {
    window.history.pushState({}, "", url);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, FILE_URL);
  await page.waitForSelector('[data-slot="sqlite-table-view"]', { timeout: 30_000 });
  const people = page.locator('nav[aria-label="Tables"] button[aria-label^="people,"]');
  await people.first().waitFor({ timeout: 30_000 });
  // Pick the 60-row table; the editor opens on `notes` (alphabetical).
  // dispatchEvent, so no hover sits on the row when the sampling starts.
  await people.first().dispatchEvent("click");
  await page.waitForFunction(
    (selector) => document.querySelectorAll(selector).length > 30,
    TABLE_ROWS,
    { timeout: 30_000 },
  );
}

/** Mount the editor (setup cost, never measured inside an animation). */
async function openEditor(page) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await seedDatabase(page);
      await openViewer(page);
      return;
    } catch (error) {
      // The dev server full-reloads every client when a module that cannot hot
      // swap changes. Another worker's save can therefore tear the page down
      // mid-setup; the route is opened directly, so re-seeding and re-opening
      // on the reloaded page is enough.
      const navigated = /Execution context was destroyed|navigat|Timeout \d+ms exceeded/i.test(
        String(error),
      );
      if (attempt === 2 || !navigated) throw error;
      await page.waitForSelector('[data-slot="file-browser"]', {
        timeout: 30_000,
      });
      await page.waitForTimeout(300);
    }
  }
}

/** Open the SQL pane once so CodeMirror is mounted, then close it. */
async function warmSqlPane(page) {
  await page.locator('button[aria-label="Show SQL editor"]').dispatchEvent("click");
  await page.waitForSelector('[data-slot="sql-editor"] .cm-content', {
    timeout: 30_000,
  });
  await page.locator('button[aria-label="Hide SQL editor"]').dispatchEvent("click");
  await page.waitForTimeout(400);
}

/** Run a real 60-row query, then sit on the Table side with the result kept. */
async function prepareResult(page) {
  await page.locator('button[aria-label="Show SQL editor"]').dispatchEvent("click");
  await page.waitForSelector('[data-slot="sql-editor"] .cm-content', {
    timeout: 30_000,
  });
  await page.locator('[data-slot="sql-editor"] .cm-content').click();
  await page.keyboard.type("SELECT * FROM people;");
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await page.waitForFunction(
    (selector) => document.querySelectorAll(selector).length > 30,
    RESULT_ROWS,
    { timeout: 30_000 },
  );
}

const scenario = { id: "files/view-text", url: "/files/d1?path=Viewers" };
const ready = '[data-slot="file-browser"]';

/** The Run button, captured while setting up so the measured click is a plain
 *  element dispatch instead of an accessible-name query. */
let runButton = null;

/** @type {import("../measure.js").MotionCase[]} */
export default [
  {
    id: "sqlite/editor-mount",
    group: "sqlite",
    covers: [],
    scenario,
    ready,
    // Baseline, not an animation: the viewer's lazy route, sql.js wasm, and
    // the editor's first table load. It is expected to exceed the long-task
    // budget; the report separates it from every recipe below.
    ms: 1500,
    async setup(page) {
      await seedDatabase(page);
    },
    async trigger(page) {
      await page.evaluate((url) => {
        window.history.pushState({}, "", url);
        window.dispatchEvent(new PopStateEvent("popstate"));
      }, FILE_URL);
    },
  },
  {
    id: "sqlite/tables-collapse",
    group: "sqlite",
    covers: ["m-fade"],
    scenario,
    ready,
    ms: 600,
    async setup(page) {
      await openEditor(page);
    },
    async trigger(page) {
      // A CSS selector, not getByRole: resolving an accessible name walks the
      // whole editor DOM and its cost lands inside the measured window.
      await page.locator('button[aria-label="Hide tables"]').dispatchEvent("click");
    },
  },
  {
    id: "sqlite/tables-expand",
    group: "sqlite",
    covers: ["m-fade"],
    scenario,
    ready,
    ms: 600,
    async setup(page) {
      await openEditor(page);
      await page.locator('button[aria-label="Hide tables"]').dispatchEvent("click");
      await page.waitForTimeout(400);
    },
    async trigger(page) {
      await page.locator('button[aria-label="Show tables"]').dispatchEvent("click");
    },
  },
  {
    id: "sqlite/sql-pane-open",
    group: "sqlite",
    covers: ["m-resize-y"],
    scenario,
    ready,
    ms: 700,
    async setup(page) {
      await openEditor(page);
      await warmSqlPane(page);
    },
    async trigger(page) {
      // CodeMirror is already mounted, so the window holds only the height
      // glide and the 60-row table reflowing beneath it.
      await page.locator('button[aria-label="Show SQL editor"]').dispatchEvent("click");
    },
  },
  {
    id: "sqlite/sql-pane-close",
    group: "sqlite",
    covers: ["m-resize-y"],
    scenario,
    ready,
    ms: 700,
    async setup(page) {
      await openEditor(page);
      await page.locator('button[aria-label="Show SQL editor"]').dispatchEvent("click");
      await page.waitForSelector('[data-slot="sql-editor"] .cm-content', {
        timeout: 30_000,
      });
      await page.waitForTimeout(400);
    },
    async trigger(page) {
      await page.locator('button[aria-label="Hide SQL editor"]').dispatchEvent("click");
    },
  },
  {
    id: "sqlite/handoff-to-result",
    group: "sqlite",
    covers: ["m-handoff"],
    scenario,
    ready,
    ms: 600,
    async setup(page) {
      await openEditor(page);
      await prepareResult(page);
      await page
        .locator('[aria-label="Data view"] [role="radio"][aria-label="Table"]')
        .dispatchEvent("click");
      await page.waitForTimeout(500);
    },
    async trigger(page) {
      await page
        .locator('[aria-label="Data view"] [role="radio"][aria-label="Result"]')
        .dispatchEvent("click");
    },
  },
  {
    id: "sqlite/handoff-to-table",
    group: "sqlite",
    covers: ["m-handoff"],
    scenario,
    ready,
    ms: 600,
    async setup(page) {
      await openEditor(page);
      await prepareResult(page);
      // prepareResult leaves the Result side showing; let its arrival settle.
      await page.waitForTimeout(500);
    },
    async trigger(page) {
      await page
        .locator('[aria-label="Data view"] [role="radio"][aria-label="Table"]')
        .dispatchEvent("click");
    },
  },
  {
    id: "sqlite/run-query",
    group: "sqlite",
    covers: ["m-handoff"],
    scenario,
    ready,
    ms: 900,
    async setup(page) {
      await openEditor(page);
      await page.locator('button[aria-label="Show SQL editor"]').dispatchEvent("click");
      await page.waitForSelector('[data-slot="sql-editor"] .cm-content', {
        timeout: 30_000,
      });
      await page.locator('[data-slot="sql-editor"] .cm-content').click();
      await page.keyboard.type("SELECT * FROM people;");
      await page.waitForTimeout(400);
      runButton = await page
        .getByRole("button", { name: "Run", exact: true })
        .elementHandle();
    },
    async trigger(_page) {
      // The worker runs the query; the measured window is the main thread
      // committing 60 rows and handing the table off to the result.
      await runButton.dispatchEvent("click");
    },
  },
];
