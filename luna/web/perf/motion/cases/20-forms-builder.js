// Group 20 — forms builder and responses.
//
// The `.lunaform` editor (`components/files/forms/FormBuilder.jsx`, with
// `FormResponses.jsx`, `ResponseSummaries.jsx`, `ResponsesToolbar.jsx` and
// `FormResponseBadge.jsx`) is one of the three places the Motion library is
// still used, so most of its motion is a JS animation:
//
//   js:form-reorder    Motion's Reorder list: the dragged card, the layout
//                      projection that moves every other card, the exit of a
//                      removed card, and the drag controls on the grip.
//   js:form-responses  the Responses tab: the page arriving after its fetch and
//                      the summary bars growing from zero.
//   m-indicator        the Questions/Responses tab pill sliding (and the plus in
//                      "Add a question" turning while its menu is open).
//   m-late             the filter row arriving, and the response badge in a
//                      file listing.
//   m-late-down        the selection bar arriving under the toolbar.
//   m-press            button presses in these surfaces come from shared/ui.
//
// `m-fade` is in this group's recipe list but no file here uses it (the
// toolbar's clear button and the badge wear `m-late`); the report says so
// rather than claiming a recipe that never runs.
//
// The fake's own scenario form has two questions and no answers, which proves
// nothing about a real form. Every case seeds the world through
// `window.__lunaFake` (the same control group 04 uses for latency) with a
// 14-question, 60-answer form and reloads, so the builder holds the long list
// the animation pass is meant to stress. Two cards are sections; the second is
// where the "drag a question out of its group" case works.
//
// Case ids use the `forms-builder/` prefix, not `forms/`: group 21 owns the
// responder and its ids already start with `forms/`, so this file can be run on
// its own with `LUNA_MOTION_CASES=forms-builder/`.

const VIEWERS = { id: "files/edit-form", url: "/files/d1?path=Viewers" };
const OVERVIEW = { id: "files/overview", url: "/files/d1" };

const VIEWERS_ROW = 'li[data-file-path="Viewers/rsvp.lunaform"]';
const HANDLE = 'button[aria-label^="Drag to reorder question"]';
const CARD = ".rounded-large-element.surface-secondary";

/** The seeded form: two pages, twelve answers, one question nobody answered. */
const QUESTIONS = [
  ["q_intro", "short_text", "Your name", {}],
  ["s_one", "section", "About you", {}],
  ["q_email", "email", "Email address", {}],
  ["q_guests", "number", "How many people are coming", { min: 1, max: 20 }],
  ["q_meal", "choice", "Which meal do you want", { options: ["Roast", "Fish", "Vegetarian"] }],
  ["q_bonus", "short_text", "A question nobody has answered", {}],
  ["s_two", "section", "The weekend", {}],
  ["q_arrive", "date", "Which day do you arrive", {}],
  ["q_help", "yes_no", "Can you help set up", {}],
  ["q_notes", "long_text", "Anything else we should know", {}],
  ["q_song", "short_text", "A song for the playlist", {}],
  ["q_diet", "multi_choice", "Any dietary needs", { options: ["None", "Vegetarian", "Gluten free"] }],
  ["q_phone", "phone", "Phone number", {}],
  ["q_url", "url", "A photo album link", {}],
];

/** One of sixty plausible answers; `q_bonus` is deliberately absent. */
function answersFor(i) {
  return {
    q_intro: `Guest ${i}`,
    q_email: `guest${i}@example.com`,
    q_guests: 1 + (i % 6),
    q_meal: ["Roast", "Fish", "Vegetarian"][i % 3],
    q_arrive: `2026-07-${String(1 + (i % 28)).padStart(2, "0")}`,
    q_help: i % 2 === 0 ? "Yes" : "No",
    q_notes: `Bringing a salad and a folding chair for row ${i}.`,
    q_song: ["Dancing Queen", "Yesterday", "Hallelujah"][i % 3],
    q_diet: [["None"], ["Vegetarian"], ["Gluten free"], ["Vegetarian", "Gluten free"]][i % 4],
    q_phone: `07700 900${String(100 + i).slice(-3)}`,
    q_url: `https://photos.example.com/album/${i}`,
  };
}

const FORM_TEXT = JSON.stringify({
  version: 1,
  title: "Family reunion RSVP",
  settings: { collecting: true },
  questions: QUESTIONS.map(([id, type, label, config]) => ({
    v: 1,
    id,
    type,
    label,
    required: false,
    config,
  })),
});

/**
 * Put the long form (and its answers) into the world, then reload so every
 * query and the builder read it. The form path's folders are created too, so a
 * case can seed a folder listing (`Viewers/`) the scenario does not have.
 *
 * @param {import("@playwright/test").Page} page
 * @param {{ path: string, answers?: number }} options
 */
async function seed(page, { path, answers = 60 }) {
  await page.evaluate(
    ({ text, formPath, list }) => {
      const fake = /** @type {any} */ (window).__lunaFake;
      const nodes = fake.world.fs.d1.nodes;
      const parts = formPath.split("/");
      for (let i = 1; i < parts.length; i += 1) {
        const dir = parts.slice(0, i).join("/");
        nodes[dir] ??= { kind: "dir", modified: 1_760_000_000 };
      }
      nodes[formPath] = { kind: "file", size: text.length, modified: 1_760_000_000, text };
      fake.world.forms = { ...(fake.world.forms || {}), [`d1\0${formPath}`]: list };
      fake.saveNow();
    },
    {
      text: FORM_TEXT,
      formPath: path,
      list: answers > 0
        ? Array.from({ length: answers }, (_, i) => ({
            id: `r${i + 1}`,
            at: 1_760_000_000 + i * 3600,
            answers: answersFor(i + 1),
          }))
        : [],
    },
  );
  await page.reload({ waitUntil: "domcontentloaded" });
}

/** Open the seeded `.lunaform` and let the fourteen cards settle. */
async function openForm(page, row = VIEWERS_ROW) {
  await page.locator(row).first().dispatchEvent("click");
  await page.waitForSelector(HANDLE, { timeout: 20_000 });
  // The content commit for fourteen cards is heavy in the dev build; leave it
  // fully painted before the measured interaction.
  await page.waitForTimeout(1_200);
}

/** Switch the builder to its Responses tab and wait for the table. */
async function openResponses(page) {
  await page.getByRole("radio", { name: /^Responses/ }).dispatchEvent("click");
  await page.getByLabel("Select all answers on this page").waitFor({ timeout: 20_000 });
  await page.waitForTimeout(900);
}

/**
 * The card order as the builder shows it: a question's label, or a section's
 * page number, in DOM order.
 */
async function order(page) {
  return page.evaluate((cardSelector) => {
    return Array.from(document.querySelectorAll('button[aria-label^="Drag to reorder question"]')).map((handle) => {
      const card = handle.closest(cardSelector);
      const label = card?.querySelector('input[aria-label^="Question "]');
      if (label) return label.value;
      const section = card?.querySelector('section[aria-label^="Page "]');
      return section ? section.getAttribute("aria-label") : "?";
    });
  }, CARD);
}

/**
 * Scroll a card's grip into view. `block: "start"` leaves room to drag down;
 * "center" is for a drag up, which must not leave the viewport.
 *
 * @param {import("@playwright/test").Page} page
 * @param {number} index handle index in document order
 * @param {"start" | "center"} block
 */
async function bringIntoView(page, index, block) {
  await page.evaluate(
    ({ selector, i, at }) => {
      const handle = document.querySelectorAll(selector)[i];
      if (!handle) throw new Error(`no drag handle ${i}`);
      handle.scrollIntoView({ block: at });
    },
    { selector: HANDLE, i: index, at: block },
  );
  await page.waitForTimeout(350);
}

/**
 * One drag gesture from a handle, spread over many frames so the sampler sees
 * the moving part, not just the release.
 *
 * @param {import("@playwright/test").Page} page
 * @param {number} index handle index in document order
 * @param {number} dy total vertical travel
 */
async function dragBy(page, index, dy) {
  const handle = page.locator(HANDLE).nth(index);
  const box = await handle.boundingBox();
  if (!box) throw new Error(`drag handle ${index} is not on screen`);
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  // Sixteen frames of travel with four pointer moves each: a hand-held drag.
  const frames = 16;
  for (let step = 1; step <= frames; step += 1) {
    await page.mouse.move(x, y + (dy * step) / frames, { steps: 4 });
    await page.waitForTimeout(40);
  }
  await page.mouse.up();
}

/** The index of a card button (by aria-label) on the card with `label`. */
async function cardButtonIndex(page, label, aria) {
  return page.evaluate(({ text, cardSelector, ariaLabel }) => {
    const cards = Array.from(document.querySelectorAll(cardSelector));
    const card = cards.find((el) => el.querySelector(`input[aria-label^="Question "]`)?.value === text);
    if (!card) throw new Error(`no card labelled ${text}`);
    const buttons = Array.from(document.querySelectorAll(`button[aria-label="${ariaLabel}"]`));
    return buttons.indexOf(card.querySelector(`button[aria-label="${ariaLabel}"]`));
  }, { text: label, cardSelector: CARD, ariaLabel: aria });
}

/** @type {import("../measure.js").MotionCase[]} */
export default [
  {
    // Opening a `.form` file from the files browser (the normal-drive listing,
    // the same start as `files/overview`): the viewer frame, the builder's
    // loading screen, then fourteen cards mounting at once. This is a cost
    // case, not a recipe case: the cards' arrival is Motion (and
    // `AnimatePresence initial={false}` keeps the first paint still), so it
    // claims no CSS recipe. What it reports is the content commit that starts
    // the editor.
    id: "forms-builder/open-builder",
    group: "forms",
    // This file seeds a form through the fake and reloads; the world must
    // survive the reload, so every case here opts into the fake's persistence.
    persist: true,
    covers: [],
    scenario: OVERVIEW,
    ready: "li[data-file-path]",
    settle: 700,
    ms: 1_400,
    async setup(page) {
      await seed(page, { path: "Family RSVP.lunaform" });
      await page.locator('li[data-file-path="Family RSVP.lunaform"]').first().waitFor({ timeout: 20_000 });
      await page.waitForTimeout(400);
    },
    async trigger(page) {
      await page.locator('li[data-file-path="Family RSVP.lunaform"]').first().dispatchEvent("click");
    },
  },
  {
    // Reordering inside a page: the card under the finger, the layout
    // projection on the thirteen cards around it, and the state commits each
    // swap causes. Motion drives the drag transform and the projection from JS,
    // so document.getAnimations() is empty for the whole gesture: the case is
    // declared allowNoAnimation and the runner records it as js_driven while
    // still enforcing frame pacing and long tasks.
    id: "forms-builder/question-drag",
    group: "forms",
    // This file seeds a form through the fake and reloads; the world must
    // survive the reload, so every case here opts into the fake's persistence.
    persist: true,
    covers: ["js:form-reorder"],
    allowNoAnimation: true,
    scenario: VIEWERS,
    ready: VIEWERS_ROW,
    settle: 700,
    ms: 1_100,
    async setup(page) {
      await seed(page, { path: "Viewers/rsvp.lunaform" });
      await page.waitForSelector(VIEWERS_ROW, { timeout: 20_000 });
      await page.waitForTimeout(400);
      await openForm(page);
      // "Which day do you arrive" is the eighth card; drag it down past "Can
      // you help set up".
      await bringIntoView(page, 7, "start");
    },
    async trigger(page) {
      const before = await order(page);
      await dragBy(page, 7, 380);
      await page.waitForTimeout(120);
      const after = await order(page);
      if (before.join("|") === after.join("|")) {
        throw new Error("the drag did not move the question");
      }
    },
  },
  {
    // Dragging a question out of its section: the same Reorder list, but the
    // card crosses its page boundary, so the page a question belongs to and the
    // numbering below it are re-derived on every swap. Declared js_driven for
    // the same reason as `forms-builder/question-drag`.
    id: "forms-builder/question-drag-out",
    group: "forms",
    // This file seeds a form through the fake and reloads; the world must
    // survive the reload, so every case here opts into the fake's persistence.
    persist: true,
    covers: ["js:form-reorder"],
    allowNoAnimation: true,
    scenario: VIEWERS,
    ready: VIEWERS_ROW,
    settle: 700,
    ms: 1_100,
    async setup(page) {
      await seed(page, { path: "Viewers/rsvp.lunaform" });
      await page.waitForSelector(VIEWERS_ROW, { timeout: 20_000 });
      await page.waitForTimeout(400);
      await openForm(page);
      // Lift "Which day do you arrive" (eighth card) up above "The weekend"
      // page card (seventh) it sits under. Centred, so the drag stays on screen.
      await bringIntoView(page, 7, "center");
    },
    async trigger(page) {
      const before = await order(page);
      await dragBy(page, 7, -360);
      await page.waitForTimeout(120);
      const after = await order(page);
      if (before.join("|") === after.join("|")) {
        throw new Error("the drag did not move the question out of its section");
      }
    },
  },
  {
    // The same reorder without a drag: the arrow button under the card moves it
    // one place. This one the sampler can see (the button's m-press scale), and
    // it proves the layout projection and the document commit that a drop runs.
    id: "forms-builder/move-question",
    group: "forms",
    // This file seeds a form through the fake and reloads; the world must
    // survive the reload, so every case here opts into the fake's persistence.
    persist: true,
    covers: ["m-press", "js:form-reorder"],
    scenario: VIEWERS,
    ready: VIEWERS_ROW,
    settle: 700,
    ms: 800,
    async setup(page) {
      await seed(page, { path: "Viewers/rsvp.lunaform" });
      await page.waitForSelector(VIEWERS_ROW, { timeout: 20_000 });
      await page.waitForTimeout(400);
      await openForm(page);
      // "Which day do you arrive": move it down past "Can you help set up".
      await bringIntoView(page, 7, "start");
    },
    async trigger(page) {
      const before = await order(page);
      const index = await cardButtonIndex(page, "Which day do you arrive", "Move this question down");
      const button = page.locator('button[aria-label="Move this question down"]').nth(index);
      const box = await button.boundingBox();
      if (!box) throw new Error("the move-down button is not on screen");
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.waitForTimeout(120);
      await page.mouse.up();
      await page.waitForTimeout(250);
      const after = await order(page);
      if (before.join("|") === after.join("|")) {
        throw new Error("the arrow button did not move the question");
      }
    },
  },
  {
    // Adding a question: the type menu leaves, the new card springs in at the
    // end of the list and its panels ride with it (CARD_ENTER, then the list's
    // layout projection moves the button below). All Motion, from this file.
    id: "forms-builder/add-question",
    group: "forms",
    // This file seeds a form through the fake and reloads; the world must
    // survive the reload, so every case here opts into the fake's persistence.
    persist: true,
    covers: ["js:form-reorder"],
    scenario: VIEWERS,
    ready: VIEWERS_ROW,
    settle: 700,
    ms: 900,
    async setup(page) {
      await seed(page, { path: "Viewers/rsvp.lunaform" });
      await page.waitForSelector(VIEWERS_ROW, { timeout: 20_000 });
      await page.waitForTimeout(400);
      await openForm(page);
      // The button sits at the end of the list; stay where the new card lands
      // so no long smooth scroll is measured.
      await page.evaluate(() => {
        const scroll = document.querySelector(".overflow-y-auto");
        scroll.scrollTop = scroll.scrollHeight;
      });
      await page.waitForTimeout(350);
      await page.getByRole("button", { name: "Add a question" }).dispatchEvent("click");
      await option(page, "Short answer").waitFor({ timeout: 10_000 });
      await page.waitForTimeout(350);
    },
    async trigger(page) {
      await option(page, "Short answer").dispatchEvent("click");
    },
  },
  {
    // Removing a question: the card's own exit (opacity + scale) and the list
    // closing the gap (layout projection). The seeded form keeps one question
    // with no answers, so the remove is immediate instead of a confirm dialog.
    id: "forms-builder/remove-question",
    group: "forms",
    // This file seeds a form through the fake and reloads; the world must
    // survive the reload, so every case here opts into the fake's persistence.
    persist: true,
    covers: ["js:form-reorder"],
    scenario: VIEWERS,
    ready: VIEWERS_ROW,
    settle: 700,
    ms: 800,
    async setup(page) {
      await seed(page, { path: "Viewers/rsvp.lunaform" });
      await page.waitForSelector(VIEWERS_ROW, { timeout: 20_000 });
      await page.waitForTimeout(400);
      await openForm(page);
      await page.evaluate((cardSelector) => {
        const cards = Array.from(document.querySelectorAll(cardSelector));
        const card = cards.find((el) => el.querySelector('input[aria-label^="Question "]')?.value === "A question nobody has answered");
        card?.scrollIntoView({ block: "center" });
      }, CARD);
      await page.waitForTimeout(350);
    },
    async trigger(page) {
      const index = await cardButtonIndex(page, "A question nobody has answered", "Remove this question");
      await page.locator('button[aria-label="Remove this question"]').nth(index).dispatchEvent("click");
    },
  },
  {
    // The Questions/Responses tab pill sliding one slot. The switch is the
    // second visit, so the responses query is warm and the tab motion is what
    // fills the window.
    id: "forms-builder/tab-indicator",
    group: "forms",
    // This file seeds a form through the fake and reloads; the world must
    // survive the reload, so every case here opts into the fake's persistence.
    persist: true,
    covers: ["m-indicator"],
    scenario: VIEWERS,
    ready: VIEWERS_ROW,
    settle: 700,
    ms: 600,
    async setup(page) {
      await seed(page, { path: "Viewers/rsvp.lunaform" });
      await page.waitForSelector(VIEWERS_ROW, { timeout: 20_000 });
      await page.waitForTimeout(400);
      await openForm(page);
      await openResponses(page);
      await page.getByRole("radio", { name: "Questions" }).dispatchEvent("click");
      await page.waitForTimeout(600);
    },
    async trigger(page) {
      // Text locator: getByRole's accessibility walk is ~40ms inside the window.
      await page.locator('[role="radio"]', { hasText: /^Responses/ }).first().dispatchEvent("click");
    },
  },
  {
    // The response summaries arriving: the first visit to Responses fetches one
    // page, and the fake is told to answer slowly so the tab shows its spinner
    // while the summary cards (and their bars, from zero) come in afterwards.
    // It claims no m-late: on this cold path the page replaces the spinner with
    // its content already at opacity 1 and no transition runs (the report has
    // the probe; the warm switch in `tab-indicator` does animate it).
    id: "forms-builder/response-summaries",
    group: "forms",
    // This file seeds a form through the fake and reloads; the world must
    // survive the reload, so every case here opts into the fake's persistence.
    persist: true,
    covers: ["js:form-responses"],
    scenario: VIEWERS,
    ready: VIEWERS_ROW,
    settle: 700,
    ms: 2_000,
    async setup(page) {
      await seed(page, { path: "Viewers/rsvp.lunaform" });
      await page.waitForSelector(VIEWERS_ROW, { timeout: 20_000 });
      await page.waitForTimeout(400);
      await openForm(page);
      await page.evaluate(() => /** @type {any} */ (window).__lunaFake.setLatency(600));
    },
    async trigger(page) {
      await page.locator('[role="radio"]', { hasText: /^Responses/ }).first().dispatchEvent("click");
    },
  },
  {
    // Selecting every row on the page: sixty checkbox ticks in one commit and
    // the selection bar arriving under the toolbar with m-late-down.
    id: "forms-builder/select-responses",
    group: "forms",
    // This file seeds a form through the fake and reloads; the world must
    // survive the reload, so every case here opts into the fake's persistence.
    persist: true,
    covers: ["m-late-down"],
    scenario: VIEWERS,
    ready: VIEWERS_ROW,
    settle: 700,
    ms: 900,
    async setup(page) {
      await seed(page, { path: "Viewers/rsvp.lunaform" });
      await page.waitForSelector(VIEWERS_ROW, { timeout: 20_000 });
      await page.waitForTimeout(400);
      await openForm(page);
      await openResponses(page);
    },
    async trigger(page) {
      await page.locator('input[aria-label="Select all answers on this page"]').dispatchEvent("click");
    },
  },
  {
    // Filtering: the filter row arrives with m-late, then the 300ms typing pause
    // sends the search and the table re-renders with the matches. The window
    // covers the row arriving and the filtered commit after it.
    id: "forms-builder/filter-responses",
    group: "forms",
    // This file seeds a form through the fake and reloads; the world must
    // survive the reload, so every case here opts into the fake's persistence.
    persist: true,
    covers: ["m-late"],
    scenario: VIEWERS,
    ready: VIEWERS_ROW,
    settle: 700,
    ms: 1_900,
    async setup(page) {
      await seed(page, { path: "Viewers/rsvp.lunaform" });
      await page.waitForSelector(VIEWERS_ROW, { timeout: 20_000 });
      await page.waitForTimeout(400);
      await openForm(page);
      await openResponses(page);
    },
    async trigger(page) {
      await page.locator("button", { hasText: "Add filter" }).first().dispatchEvent("click");
      await page.locator('select[aria-label="Question to filter"]').selectOption("q_meal");
      await page.locator('input[aria-label="Answer to match"]').fill("Roast");
      // Let the debounce, the fetch and the filtered table commit land inside
      // the measured window.
      await page.waitForTimeout(1_000);
    },
  },
  {
    // The response badge in a file listing: the count answers after the rows
    // paint, so the pill mounts late and fades in with m-late.
    id: "forms-builder/response-badge",
    group: "forms",
    // This file seeds a form through the fake and reloads; the world must
    // survive the reload, so every case here opts into the fake's persistence.
    persist: true,
    covers: ["m-late"],
    scenario: OVERVIEW,
    ready: "li[data-file-path]",
    settle: 700,
    ms: 1_200,
    async setup(page) {
      await seed(page, { path: "Viewers/rsvp.lunaform", answers: 40 });
      await page.locator('li[data-file-path="Viewers"]').first().waitFor({ timeout: 20_000 });
      await page.waitForTimeout(400);
    },
    async trigger(page) {
      await page.locator('li[data-file-path="Viewers"]').first().dispatchEvent("click");
    },
  },
];

/** One menu option by its label, in the portalled dropdown. */
function option(page, label) {
  return page.locator('[data-slot="dropdown-option"] button').filter({ hasText: label }).first();
}
