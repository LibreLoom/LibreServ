import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { markdown } from "@codemirror/lang-markdown";
import { GFM } from "@lezer/markdown";
import { fireEvent, within } from "@testing-library/react";
import { markdownLivePreview } from "./markdownLivePreview.js";

// CodeMirror measures on animation frames, and a loaded machine can miss
// vi.waitFor's 1s default. waitFor returns the moment the condition holds, so
// the longer limit only bounds a real failure.
const waitFor = (fn) => vi.waitFor(fn, { timeout: 8000, interval: 10 });

const TABLE_DOC = "intro\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |\n\nafter";

/** Every view a test mounted, so a failed assertion cannot leak its DOM. */
const mounted = [];

/** The menu element the last openMenu returned; choose() acts inside it. */
let currentMenu = null;

function mount(doc) {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      extensions: [markdown({ extensions: [GFM] }), markdownLivePreview()],
    }),
  });
  mounted.push(view);
  return view;
}

// Testing Library only cleans up containers it created itself; these views
// belong to the test. Without this, a test that fails before its own
// view.destroy() leaves its table — and any menu it left open — in the
// document, where the next test's role queries find it too.
afterEach(() => {
  for (const view of mounted.splice(0)) {
    if (view.dom.isConnected) view.destroy();
  }
  currentMenu = null;
});

async function settled(view) {
  await waitFor(() => {
    view.requestMeasure();
    if (!view.dom.querySelector(".md-table-grid")) {
      throw new Error("table not rendered yet");
    }
  });
}

/** Open a menu by its trigger label and return the option labels. */
async function openMenu(view, label) {
  // The table widget re-renders as CodeMirror measures; wait for the trigger
  // instead of reading a frame that caught the gap between two widgets.
  const trigger = await waitFor(() => within(view.dom).getByRole("button", { name: label }));
  fireEvent.click(trigger);
  // Take the newest menu: a menu that is already on its way out must never
  // be mistaken for the one this click just opened.
  currentMenu = await waitFor(() => {
    const menus = document.querySelectorAll("[data-slot='dropdown-menu']");
    const el = menus[menus.length - 1];
    if (!(el instanceof HTMLElement)) throw new Error("menu not open");
    return el;
  });
  return within(currentMenu)
    .getAllByRole("option")
    .map((o) => o.textContent);
}

async function choose(label) {
  if (!currentMenu) throw new Error("choose() needs an open menu");
  const menu = currentMenu;
  fireEvent.click(within(menu).getByRole("option", { name: label }));
  // The dropdown plays a short close animation before unmounting.
  await waitFor(() => {
    if (menu.isConnected) throw new Error("menu still open");
  });
  currentMenu = null;
}

function table(view) {
  const doc = view.state.doc.toString();
  return doc.slice(doc.indexOf("|"), doc.lastIndexOf("|") + 1);
}

describe("column menu (header cells)", () => {
  it("offers Nextcloud's column actions", async () => {
    const view = mount(TABLE_DOC);
    await settled(view);
    expect(await openMenu(view, "Column 1 options")).toEqual([
      "Align left",
      "Align center",
      "Align right",
      "Sort A to Z",
      "Sort Z to A",
      "Add column left",
      "Add column right",
      "Delete this column",
    ]);
    await choose("Align center");
    expect(table(view)).toBe("| A | B |\n| :---: | --- |\n| 1 | 2 |\n| 3 | 4 |");
    view.destroy();
  });

  it("sorts body rows by the column, header fixed", async () => {
    const view = mount(TABLE_DOC);
    await settled(view);
    await openMenu(view, "Column 2 options");
    await choose("Sort Z to A");
    expect(table(view)).toBe("| A | B |\n| --- | --- |\n| 3 | 4 |\n| 1 | 2 |");
    view.destroy();
  });

  it("adds a column left or right and opens its heading cell", async () => {
    const view = mount(TABLE_DOC);
    await settled(view);
    await openMenu(view, "Column 1 options");
    await choose("Add column right");
    expect(table(view)).toBe(
      "| A |  | B |\n| --- | --- | --- |\n| 1 |  | 2 |\n| 3 |  | 4 |",
    );
    await waitFor(() => {
      expect(document.activeElement?.closest("[data-cell]")?.getAttribute("data-cell")).toBe("0,1");
    });
    await openMenu(view, "Column 1 options");
    await choose("Add column left");
    expect(table(view).split("\n")[0]).toBe("|  | A |  | B |");
    view.destroy();
  });

  it("deletes a column, and never offers to delete the only one", async () => {
    const view = mount(TABLE_DOC);
    await settled(view);
    await openMenu(view, "Column 1 options");
    await choose("Delete this column");
    expect(table(view)).toBe("| B |\n| --- |\n| 2 |\n| 4 |");
    expect(await openMenu(view, "Column 1 options")).not.toContain("Delete this column");
    view.destroy();
  });
});

describe("row menu (body rows)", () => {
  it("adds rows above and below, and deletes a row", async () => {
    const view = mount(TABLE_DOC);
    await settled(view);
    expect(await openMenu(view, "Row 1 options")).toEqual([
      "Add row above",
      "Add row below",
      "Delete this row",
    ]);
    await choose("Add row below");
    expect(table(view)).toBe("| A | B |\n| --- | --- |\n| 1 | 2 |\n|  |  |\n| 3 | 4 |");
    await openMenu(view, "Row 1 options");
    await choose("Add row above");
    expect(table(view)).toBe(
      "| A | B |\n| --- | --- |\n|  |  |\n| 1 | 2 |\n|  |  |\n| 3 | 4 |",
    );
    await openMenu(view, "Row 4 options");
    await choose("Delete this row");
    expect(table(view)).toBe("| A | B |\n| --- | --- |\n|  |  |\n| 1 | 2 |\n|  |  |");
    view.destroy();
  });

  it("the header row has the table menu instead of a row menu", async () => {
    const view = mount(TABLE_DOC);
    await settled(view);
    expect(within(view.dom).queryByRole("button", { name: "Row 0 options" })).toBeNull();
    expect(await openMenu(view, "Table options")).toEqual(["Delete this table"]);
    await choose("Delete this table");
    expect(view.state.doc.toString()).toBe("intro\n\nafter");
    view.destroy();
  });
});

describe("add strips", () => {
  it("Add column appends a column; Add row appends a row", async () => {
    const view = mount(TABLE_DOC);
    await settled(view);
    fireEvent.click(within(view.dom).getByRole("button", { name: "Add column" }));
    expect(table(view)).toBe(
      "| A | B |  |\n| --- | --- | --- |\n| 1 | 2 |  |\n| 3 | 4 |  |",
    );
    fireEvent.click(within(view.dom).getByRole("button", { name: "Add row" }));
    expect(table(view).split("\n").at(-1)).toBe("|  |  |  |");
    await waitFor(() => {
      expect(document.activeElement?.closest("[data-cell]")?.getAttribute("data-cell")).toBe("3,0");
    });
    view.destroy();
  });
});
