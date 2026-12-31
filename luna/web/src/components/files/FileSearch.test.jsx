import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { AuthProvider } from "../../context/AuthContext";
import { FileOpsProvider } from "../../context/FileOpsContext.jsx";
import FileSearch from "./FileSearch";
import FileSearchButton from "./FileSearchButton.jsx";
import { openFileSearch } from "../../lib/fileSearch.js";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import { ShortcutsProvider, useShortcut } from "@libreloom/ui/context/ShortcutsContext.jsx";

const IDLE_SCAN = { scanning: false, drives_total: 1, drives_done: 1, dirs_indexed: 0 };

/**
 * @param {unknown[]} hits
 * @param {{
 *   searchHold?: Promise<void>,
 *   extra?: import("react").ReactNode,
 *   before?: import("react").ReactNode,
 *   scan?: Record<string, unknown> | (() => Record<string, unknown>),
 *   closeOnly?: boolean,
 *   truncated?: boolean,
 *   incomplete?: boolean,
 *   searchError?: boolean,
 *   holdSecond?: Promise<void>,
 *   fileOpsStore?: any,
 * }} [options]
 */
function renderSearch(hits, { searchHold, extra = null, before = null, scan = IDLE_SCAN, closeOnly = false, truncated = false, incomplete = false, searchError = false, holdSecond, fileOpsStore } = {}) {
  let searchCount = 0;
  const fetchMock = vi.fn(async (url) => {
    const u = String(url);
    if (u.includes("/auth/me") || u.endsWith("/api/v1/auth/me")) {
      return new Response(JSON.stringify({ id: "1", role: "admin", username: "admin" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (u.includes("/setup")) {
      return new Response(JSON.stringify({ setup_completed: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (u.endsWith("/drives")) {
      return new Response(JSON.stringify([{ id: "d1", label: "Photos Drive", state: "as_is" }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (u.includes("/search")) {
      if (searchHold) await searchHold;
      if (holdSecond && searchCount++ >= 1) await holdSecond;
      if (searchError) {
        return new Response(JSON.stringify({ error: "Luna's index is busy. Try again." }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          hits,
          close_only: closeOnly,
          truncated,
          incomplete,
          scan: typeof scan === "function" ? scan() : scan,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (u.endsWith("/shares") || u.endsWith("/grants") || u.endsWith("/users") || u.endsWith("/protections")) {
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <ToastProvider>
    <ShortcutsProvider>
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <AuthProvider>
          <FileOpsProvider store={fileOpsStore}>
          {before}
          <FileSearchButton />
          <FileSearch />
          {extra}
          </FileOpsProvider>
        </AuthProvider>
      </MemoryRouter>
    </QueryClientProvider>
    </ShortcutsProvider>
    </ToastProvider>
  );
  return { ...view, fetchMock };
}

/** @param {import("vitest").Mock} fetchMock */
function searchCalls(fetchMock) {
  return fetchMock.mock.calls.map(([url]) => String(url)).filter((u) => u.includes("/api/v1/search"));
}

async function openSearchOverlay() {
  const trigger = await screen.findByRole("button", { name: "Search" });
  fireEvent.click(trigger);
  return screen.findByRole("dialog", { name: "Search for a file" });
}

describe("FileSearch", () => {
  it("opens the overlay from the header search button", async () => {
    renderSearch([]);
    expect(screen.queryByRole("dialog", { name: "Search for a file" })).not.toBeInTheDocument();
    const dialog = await openSearchOverlay();
    expect(dialog).toBeInTheDocument();
    const box = screen.getByRole("textbox", { name: "Search for a file" });
    expect(box).toHaveAttribute("placeholder", "Search your files");
    // No cycling example text on top of it.
    expect(document.querySelector("[data-slot=file-search-example]")).toBeNull();
    expect(screen.getByRole("button", { name: "Close search" })).toBeInTheDocument();
  });

  it("opens prefilled with a query and selects it", async () => {
    renderSearch([]);
    act(() => {
      openFileSearch({ initialQuery: "Tax 2024" });
    });
    expect(await screen.findByRole("dialog", { name: "Search for a file" })).toBeInTheDocument();
    const input = /** @type {HTMLInputElement} */ (screen.getByRole("textbox", { name: "Search for a file" }));
    expect(input).toHaveValue("Tax 2024");
    expect(input).toHaveFocus();
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe("Tax 2024".length);
  });

  it("applies a new query when the overlay is already open", async () => {
    renderSearch([]);
    await openSearchOverlay();
    const input = screen.getByRole("textbox", { name: "Search for a file" });
    expect(input).toHaveValue("");
    act(() => {
      openFileSearch({ initialQuery: "summer trip" });
    });
    expect(input).toHaveValue("summer trip");
    expect(input).toHaveFocus();
  });

  it("pins the best match and groups the rest by how names matched", async () => {
    /** @param {string} name @param {string} kind */
    const hit = (name, kind) => ({ drive_id: "d1", path: name, parent: "", name, kind, size: 0, modified: 0, match: "name" });
    renderSearch([hit("budget.jpg", "file"), hit("budget.txt", "file"), hit("budget", "dir")]);
    await openSearchOverlay();
    fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), { target: { value: "budget" } });
    await screen.findByRole("link", { name: "Open budget.txt" });
    const list = /** @type {HTMLElement} */ (document.querySelector('[data-slot="file-search-list"]'));
    const labels = Array.from(list.children).map((child) => child.getAttribute("role") === "presentation" ? child.textContent : child.querySelector('[data-slot="file-search-link"]')?.getAttribute("aria-label"));
    expect(labels).toEqual(["Best match", "Open budget.jpg", "Names", "Open budget.txt", "Open budget"]);
  });

  it("keeps email apart from files, under its own heading at the bottom", async () => {
    /** @param {string} name */
    const file = (name) => ({ drive_id: "d1", path: name, parent: "", name, kind: "file", size: 0, modified: 0, match: "name" });
    const mail = {
      drive_id: "d1",
      path: "backups/Fastmail.lunamailbak/Inbox/981",
      parent: "backups/Fastmail.lunamailbak/Inbox",
      name: "981",
      kind: "message",
      size: 2048,
      modified: 0,
      match: "name",
      container: "backups/Fastmail.lunamailbak",
      message_id: 981,
      subject: "Your order",
      match_detail: "subject",
    };
    renderSearch([file("shopping list.txt"), mail]);
    await openSearchOverlay();
    fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), { target: { value: "shopping" } });
    await screen.findByRole("link", { name: /^Open shopping list.txt$/i });
    const list = /** @type {HTMLElement} */ (document.querySelector('[data-slot="file-search-list"]'));
    const labels = Array.from(list.children).map((child) => child.getAttribute("role") === "presentation" ? child.textContent : child.querySelector('[data-slot="file-search-link"]')?.getAttribute("aria-label"));
    expect(labels).toEqual(["Best match", "Open shopping list.txt", "Emails", "Open this message"]);
    // Mail reads as mail: its subject, not the numeric virtual file name.
    expect(screen.getByText("Your order")).toBeInTheDocument();
    expect(screen.getByText("Matched subject")).toBeInTheDocument();
  });

  it("orders sections from names to emails and says how each email matched", async () => {
    /** @param {string} name @param {string} match @param {Record<string, unknown>} [extra] */
    const fileHit = (name, match, extra = {}) => ({
      drive_id: "d1", path: name, parent: "", name, kind: "file", size: 0, modified: 0, match, ...extra,
    });
    /** @param {number} id @param {string} subject @param {string} match @param {string} [detail] @param {Record<string, unknown>} [extra] */
    const mailHit = (id, subject, match, detail, extra = {}) => ({
      drive_id: "d1",
      path: `backups/Fastmail.lunamailbak/Inbox/${id}`,
      parent: "backups/Fastmail.lunamailbak/Inbox",
      name: String(id),
      kind: "message",
      size: 2048,
      modified: 0,
      match,
      ...(detail ? { match_detail: detail } : {}),
      container: "backups/Fastmail.lunamailbak",
      message_id: id,
      subject,
      ...extra,
    });
    renderSearch([
      fileHit("exact.txt", "name"),
      mailHit(1, "Your invoice", "name", "subject"),
      fileHit("exactly.txt", "name"),
      fileHit("exakt.txt", "close"),
      fileHit("letter.docx", "content", { snippet: [{ text: "the ", hit: false }, { text: "exact", hit: true }] }),
      fileHit("lease.pdf", "meaning", { snippet: [{ text: "a passage about the same thing", hit: false }] }),
      fileHit("IMG_9.jpg", "photo"),
      mailHit(2, "From Maria", "name", "person"),
      mailHit(3, "Long thread", "content", undefined, { snippet: [{ text: "inside the message", hit: false }] }),
      mailHit(4, "Another thread", "meaning", undefined, { snippet: [{ text: "about the same thing", hit: false }] }),
      mailHit(5, "Closish", "close"),
    ]);
    await openSearchOverlay();
    fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), { target: { value: "exact" } });
    await screen.findByRole("link", { name: /^Open exact\.txt$/i });
    const list = /** @type {HTMLElement} */ (document.querySelector('[data-slot="file-search-list"]'));
    const headings = Array.from(list.children)
      .filter((child) => child.getAttribute("role") === "presentation" && !child.hasAttribute("data-slot"))
      .map((child) => child.textContent);
    expect(headings).toEqual([
      "Best match",
      "Names",
      "Similar names",
      "Found in the text",
      "Close in meaning",
      "Seen in photos",
      "Emails",
    ]);
    /** @param {string} subject */
    const emailRow = (subject) => /** @type {HTMLElement} */ (screen.getByText(subject).closest("[data-slot=file-search-item]"));
    expect(within(emailRow("Your invoice")).getByText("Matched subject")).toBeInTheDocument();
    expect(within(emailRow("From Maria")).getByText("Matched sender or recipient")).toBeInTheDocument();
    expect(within(emailRow("Long thread")).getByText("Found in the text")).toBeInTheDocument();
    expect(within(emailRow("Another thread")).getByText("Close in meaning")).toBeInTheDocument();
    expect(within(emailRow("Closish")).getByText("Similar name")).toBeInTheDocument();
  });

  it("keeps the highest-ranked file as the default before a weaker folder", async () => {
    renderSearch([
      { drive_id: "d1", path: "report.txt", parent: "", name: "report.txt", kind: "file", size: 0, modified: 0, match: "name" },
      { drive_id: "d1", path: "reports", parent: "", name: "reports", kind: "dir", size: 0, modified: 0, match: "close" },
    ]);
    await openSearchOverlay();
    const input = screen.getByRole("textbox", { name: "Search for a file" });
    fireEvent.change(input, { target: { value: "report" } });
    const best = await screen.findByRole("link", { name: "Open report.txt" });
    const list = /** @type {HTMLElement} */ (document.querySelector('[data-slot="file-search-list"]'));
    expect(list.querySelector('[data-slot="file-search-link"]')).toBe(best);
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Search for a file" })).not.toBeInTheDocument());
  });

  it("closes on Escape and restores focus to the header button", async () => {
    renderSearch([]);
    const trigger = await screen.findByRole("button", { name: "Search" });
    fireEvent.click(trigger);
    expect(await screen.findByRole("dialog", { name: "Search for a file" })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Search for a file" })).not.toBeInTheDocument(),
    );
    expect(trigger).toHaveFocus();
  });

  it("shows placeholder rows while the first results load", async () => {
    /** @type {((value?: unknown) => void) | undefined} */
    let releaseSearch;
    const searchHold = new Promise((resolve) => {
      releaseSearch = resolve;
    });
    renderSearch([], { searchHold });
    await openSearchOverlay();
    fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), {
      target: { value: "zz" },
    });
    expect(await screen.findByRole("status", { name: /Searching/i })).toBeInTheDocument();
    releaseSearch?.();
    expect(await screen.findByText(/Nothing matched/i)).toBeInTheDocument();
    expect(screen.queryByText(/Searching/i)).not.toBeInTheDocument();
  });

  it("does not claim there are no matches when the search budget was exhausted", async () => {
    renderSearch([], { incomplete: true });
    await openSearchOverlay();
    fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), { target: { value: "budget" } });
    expect(await screen.findByText(/could not check every match/i)).toBeInTheDocument();
    expect(screen.queryByText("Nothing matched")).not.toBeInTheDocument();
  });

  it("keeps the previous answer's highlight until the next answer arrives", async () => {
    let releaseSecond = () => {};
    const holdSecond = new Promise((resolve) => { releaseSecond = () => resolve(undefined); });
    renderSearch([
      { drive_id: "d1", path: "budget.txt", parent: "", name: "budget.txt", kind: "file", size: 1, modified: 0, match: "name" },
    ], { holdSecond });
    await openSearchOverlay();
    const input = screen.getByRole("textbox", { name: "Search for a file" });
    fireEvent.change(input, { target: { value: "budget" } });
    const highlight = await screen.findByText("budget", { exact: true });
    fireEvent.change(input, { target: { value: "bud" } });
    expect(screen.getByText("budget", { exact: true })).toBe(highlight);
    await act(async () => { releaseSecond(); });
    expect(await screen.findByText("bud", { exact: true })).toBeInTheDocument();
  });

  it("hides stale incomplete and duplicate truncated notices while a new search loads", async () => {
    /** @type {() => void} */
    let releaseSecond = () => {};
    const holdSecond = new Promise((resolve) => { releaseSecond = () => resolve(undefined); });
    renderSearch([{ drive_id: "d1", path: "budget.txt", parent: "", name: "budget.txt", kind: "file", size: 1, modified: 1 }], { incomplete: true, truncated: true, holdSecond });
    await openSearchOverlay();
    const input = screen.getByRole("textbox", { name: "Search for a file" });
    fireEvent.change(input, { target: { value: "budget" } });
    expect(await screen.findByText(/could not check every match/i)).toBeInTheDocument();
    expect(document.querySelector("[data-slot=file-search-truncated]")).toBeNull();
    fireEvent.change(input, { target: { value: "budgets" } });
    expect(screen.queryByText(/could not check every match/i)).not.toBeInTheDocument();
    await act(async () => { releaseSecond(); });
    expect(await screen.findByText(/could not check every match/i)).toBeInTheDocument();
  });

  it("explains an empty search in plain language", async () => {
    renderSearch([]);
    await openSearchOverlay();
    fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), {
      target: { value: "zz" },
    });
    expect(await screen.findByText(/Nothing matched/i)).toBeInTheDocument();
    expect(screen.getByText(/shows only the files and emails you can open/i)).toBeInTheDocument();
  });

  it("offers open and download actions on a file hit", async () => {
    renderSearch([
      {
        drive_id: "d1",
        path: "album/beach.jpg",
        parent: "album",
        name: "beach.jpg",
        kind: "file",
        size: 2048,
        modified: 1,
      },
    ]);
    await openSearchOverlay();
    fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), {
      target: { value: "beach" },
    });
    expect(await screen.findByRole("link", { name: /^Open beach.jpg$/i })).toBeInTheDocument();
    expect(screen.getByText(/Photos Drive \/ album/i)).toBeInTheDocument();

    const row = await screen.findByRole("link", { name: /^Open beach.jpg$/i });
    expect(row).toHaveAttribute("href", "/files/d1?path=album&file=beach.jpg");

    const open = screen.getByRole("link", { name: /Go to folder for beach.jpg/i });
    expect(open).toHaveAttribute("href", "/files/d1?path=album&select=album%2Fbeach.jpg");

    const download = screen.getByRole("link", { name: /Download beach.jpg/i });
    expect(download).toHaveAttribute(
      "href",
      "/api/v1/drives/d1/files/content?path=album%2Fbeach.jpg&download=1"
    );

    expect(screen.getByRole("button", { name: /Sharing for beach.jpg/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Copy beach.jpg/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Move beach.jpg$/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Move beach.jpg to trash/i })).toBeInTheDocument();
  });

  it("shows one three-dot button on phones that opens the actions", async () => {
    const original = window.matchMedia;
    window.matchMedia = (query) => /** @type {any} */ ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    try {
      renderSearch([
        {
          drive_id: "d1",
          path: "album/beach.jpg",
          parent: "album",
          name: "beach.jpg",
          kind: "file",
          size: 2048,
          modified: 1,
        },
      ]);
      await openSearchOverlay();
      fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), {
        target: { value: "beach" },
      });
      const bolt = await screen.findByRole("button", { name: "Actions for beach.jpg" });
      expect(screen.queryByRole("button", { name: /Copy beach.jpg/i })).not.toBeInTheDocument();
      expect(screen.queryByRole("link", { name: /Download beach.jpg/i })).not.toBeInTheDocument();
      fireEvent.click(bolt);
      expect(await screen.findByRole("button", { name: "Copy" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Download" })).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Go to folder" })).toBeInTheDocument();
    } finally {
      window.matchMedia = original;
    }
  });

  it("keeps select= for a file the viewer can't open", async () => {
    renderSearch([
      {
        drive_id: "d1",
        path: "album/data.bin",
        parent: "album",
        name: "data.bin",
        kind: "file",
        size: 10,
        modified: 1,
      },
    ]);
    await openSearchOverlay();
    fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), {
      target: { value: "data" },
    });
    const row = await screen.findByRole("link", { name: /Show data.bin in its folder/i });
    expect(row).toHaveAttribute("href", "/files/d1?path=album&select=album%2Fdata.bin");
  });

  it("opens a folder hit into that folder", async () => {
    renderSearch([
      {
        drive_id: "d1",
        path: "album",
        parent: "",
        name: "album",
        kind: "dir",
        size: 0,
        modified: 1,
      },
    ]);
    await openSearchOverlay();
    fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), {
      target: { value: "alb" },
    });
    const opens = await screen.findAllByRole("link", { name: /^Open album$/i });
    expect(opens.length).toBeGreaterThanOrEqual(1);
    for (const open of opens) {
      expect(open).toHaveAttribute("href", "/files/d1?path=album");
    }
    const download = screen.getByRole("link", { name: /Download album/i });
    expect(download).toHaveAttribute(
      "href",
      "/api/v1/drives/d1/files/content?path=album&download=1",
    );
  });

  it("closes the overlay when a result row is activated", async () => {
    renderSearch([
      {
        drive_id: "d1",
        path: "album/beach.jpg",
        parent: "album",
        name: "beach.jpg",
        kind: "file",
        size: 2048,
        modified: 1,
      },
    ]);
    await openSearchOverlay();
    fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), {
      target: { value: "beach" },
    });
    const row = await screen.findByRole("link", { name: /^Open beach.jpg$/i });
    fireEvent.click(row);
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Search for a file" })).not.toBeInTheDocument(),
    );
  });

  it("keeps action buttons from also triggering row navigation", async () => {
    renderSearch([
      {
        drive_id: "d1",
        path: "notes.txt",
        parent: "",
        name: "notes.txt",
        kind: "file",
        size: 10,
        modified: 1,
      },
    ]);
    await openSearchOverlay();
    fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), {
      target: { value: "notes" },
    });
    fireEvent.click(await screen.findByRole("button", { name: /Copy notes.txt/i }));
    expect(await screen.findByRole("dialog", { name: /Copy notes.txt/i })).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Search for a file" })).toBeInTheDocument();
  });
  it("shows tooltips on search result action buttons", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    renderSearch([
      {
        drive_id: "d1",
        path: "notes.txt",
        parent: "",
        name: "notes.txt",
        kind: "file",
        size: 10,
        modified: 1,
      },
    ]);
    fireEvent.click(await screen.findByRole("button", { name: "Search" }));
    expect(await screen.findByRole("dialog", { name: "Search for a file" })).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), {
      target: { value: "notes" },
    });
    expect(await screen.findByRole("button", { name: /Copy notes.txt/i })).toBeInTheDocument();

    await user.hover(screen.getByRole("button", { name: /Copy notes.txt/i }));
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Copy");

    await user.hover(screen.getByRole("button", { name: /Move notes.txt to trash/i }));
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Move to trash");

    vi.useRealTimers();
  });

  it("confirms trash from a search hit", async () => {
    renderSearch([
      {
        drive_id: "d1",
        path: "notes.txt",
        parent: "",
        name: "notes.txt",
        kind: "file",
        size: 10,
        modified: 1,
      },
    ]);
    await openSearchOverlay();
    fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), {
      target: { value: "notes" },
    });
    fireEvent.click(await screen.findByRole("button", { name: /Move notes.txt to trash/i }));
    const dialog = await screen.findByRole("dialog", { name: /Move to trash/i });
    expect(within(dialog).getByText(/Move to trash\?/i)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: /Move to trash/i })).toBeInTheDocument();
  });

  it("hands a copy from a search hit to the file operation card", async () => {
    const startJobs = vi.fn();
    renderSearch(
      [{ drive_id: "d1", path: "docs/notes.txt", parent: "docs", name: "notes.txt", kind: "file", size: 10, modified: 1 }],
      { fileOpsStore: { startJobs, subscribe: () => () => {}, getState: () => ({}) } },
    );
    await openSearchOverlay();
    fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), {
      target: { value: "notes" },
    });
    fireEvent.click(await screen.findByRole("button", { name: /Copy notes.txt/i }));
    fireEvent.click(await screen.findByRole("button", { name: /Start copying/i }));
    await waitFor(() => expect(startJobs).toHaveBeenCalledTimes(1));
    expect(startJobs).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "copy",
        fromDrive: "d1",
        items: [{ path: "docs/notes.txt", name: "notes.txt" }],
      }),
    );
  });

  it("opens from / and Alt+/ anywhere", async () => {
    renderSearch([]);
    fireEvent.keyDown(document.body, { key: "/" });
    expect(await screen.findByRole("dialog", { name: "Search for a file" })).toBeInTheDocument();
  });

  it("opens from Alt+/ while typing in another field", async () => {
    renderSearch([], { extra: <input aria-label="Some field" /> });
    fireEvent.keyDown(screen.getByLabelText("Some field"), { key: "/", code: "Slash", altKey: true });
    expect(await screen.findByRole("dialog", { name: "Search for a file" })).toBeInTheDocument();
  });

  it("leaves / to a page's own search but keeps Alt+/", async () => {
    const own = vi.fn();
    function PageSearch() {
      useShortcut("/", own, { label: "Search here", priority: 1 });
      return null;
    }
    renderSearch([], { extra: <PageSearch /> });
    fireEvent.keyDown(document.body, { key: "/" });
    expect(own).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog", { name: "Search for a file" })).not.toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: "/", code: "Slash", altKey: true });
    expect(await screen.findByRole("dialog", { name: "Search for a file" })).toBeInTheDocument();
  });

  it("uses the visible header button, not HeaderCard's hidden copy that comes first", async () => {
    renderSearch([], { before: <div aria-hidden="true"><FileSearchButton /></div> });
    const [hidden, real] = screen.getAllByRole("button", { name: "Search", hidden: true });
    fireEvent.keyDown(document.body, { key: "/" });
    await screen.findByRole("dialog", { name: "Search for a file" });
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Search for a file" })).not.toBeInTheDocument());
    expect(real).toHaveFocus();
    expect(hidden).not.toHaveFocus();
  });

  it("navigates down from the searchbar to results and back up with arrow keys", async () => {
    renderSearch([
      {
        drive_id: "d1",
        path: "album/beach.jpg",
        parent: "album",
        name: "beach.jpg",
        kind: "file",
        size: 2048,
        modified: 1,
      },
      {
        drive_id: "d1",
        path: "album/sunset.jpg",
        parent: "album",
        name: "sunset.jpg",
        kind: "file",
        size: 4096,
        modified: 2,
      },
    ]);
    await openSearchOverlay();
    const input = screen.getByRole("textbox", { name: "Search for a file" });
    fireEvent.change(input, { target: { value: "jpg" } });

    const firstRow = await screen.findByRole("link", { name: /^Open beach.jpg$/i });
    const secondRow = await screen.findByRole("link", { name: /^Open sunset.jpg$/i });

    // Focus starts in the searchbar
    input.focus();
    expect(input).toHaveFocus();

    // Down arrow from the searchbar moves focus to the first result
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(firstRow).toHaveFocus();

    // Down arrow from the first result moves to the second result
    fireEvent.keyDown(firstRow, { key: "ArrowDown" });
    expect(secondRow).toHaveFocus();

    // Up arrow from the second result moves back to the first result
    fireEvent.keyDown(secondRow, { key: "ArrowUp" });
    expect(firstRow).toHaveFocus();

    // Up arrow from the first result moves back up to the searchbar
    fireEvent.keyDown(firstRow, { key: "ArrowUp" });
    expect(input).toHaveFocus();
  });

  it("navigates up to the searchbar from an action button on the first result", async () => {
    renderSearch([
      {
        drive_id: "d1",
        path: "album/beach.jpg",
        parent: "album",
        name: "beach.jpg",
        kind: "file",
        size: 2048,
        modified: 1,
      },
    ]);
    await openSearchOverlay();
    const input = screen.getByRole("textbox", { name: "Search for a file" });
    fireEvent.change(input, { target: { value: "beach" } });

    const copyBtn = await screen.findByRole("button", { name: /Copy beach.jpg/i });
    act(() => {
      copyBtn.focus();
    });
    expect(copyBtn).toHaveFocus();

    // Up arrow from an action button on the first row goes up to the searchbar
    act(() => {
      fireEvent.keyDown(copyBtn, { key: "ArrowUp" });
    });
    expect(input).toHaveFocus();
  });

  it("does not error when pressing ArrowDown with no results", async () => {
    renderSearch([]);
    await openSearchOverlay();
    const input = screen.getByRole("textbox", { name: "Search for a file" });
    input.focus();
    expect(input).toHaveFocus();

    // Down arrow when empty does not crash and leaves focus on input
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input).toHaveFocus();
  });
  it("underlines the part of a name that matches", async () => {
    renderSearch([
      { drive_id: "d1", path: "beach day.jpg", parent: "", name: "beach day.jpg", kind: "file", size: 1, modified: 1, match: "name" },
    ]);
    await openSearchOverlay();
    fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), { target: { value: "beach" } });
    const link = await screen.findByRole("link", { name: /^Open beach day.jpg$/i });
    const underlined = link.closest("[data-slot=file-search-item]")?.querySelector(".underline");
    expect(underlined).toHaveTextContent("beach");
  });

  it("shows why a file matched on its words, under its own heading", async () => {
    renderSearch([
      { drive_id: "d1", path: "boiler.txt", parent: "", name: "boiler.txt", kind: "file", size: 1, modified: 1, match: "name" },
      {
        drive_id: "d1", path: "letters/landlord.docx", parent: "letters", name: "landlord.docx", kind: "file", size: 1, modified: 1,
        match: "content",
        snippet: [{ text: "…the ", hit: false }, { text: "boiler", hit: true }, { text: " is broken again…", hit: false }],
      },
    ]);
    await openSearchOverlay();
    fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), { target: { value: "boiler" } });
    const link = await screen.findByRole("link", { name: "Open landlord.docx" });
    const row = /** @type {HTMLElement} */ (link.closest("[data-slot=file-search-item]"));
    const snippet = /** @type {HTMLElement} */ (row.querySelector("[data-slot=file-search-snippet]"));
    expect(snippet).toHaveTextContent("…the boiler is broken again…");
    expect(snippet).toHaveClass("surface-secondary");
    expect(within(snippet).getByText("boiler")).toHaveClass("underline");
    // The name didn't match, so nothing in it is underlined.
    expect(row.querySelector("p .font-mono .underline")).toBeNull();
    expect(screen.getByText("Found in the text")).toBeInTheDocument();
  });

  it("labels close-in-meaning and photo matches", async () => {
    renderSearch([
      { drive_id: "d1", path: "a.txt", parent: "", name: "a.txt", kind: "file", size: 1, modified: 1, match: "name" },
      { drive_id: "d1", path: "tenancy.pdf", parent: "", name: "tenancy.pdf", kind: "file", size: 1, modified: 1, match: "meaning", snippet: [{ text: "rent is due monthly", hit: false }] },
      { drive_id: "d1", path: "IMG_1.jpg", parent: "", name: "IMG_1.jpg", kind: "file", size: 1, modified: 1, match: "photo" },
    ]);
    await openSearchOverlay();
    fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), { target: { value: "lease" } });
    expect(await screen.findByText("Close in meaning")).toBeInTheDocument();
    expect(screen.getByText("Seen in photos")).toBeInTheDocument();
    const meaningRow = screen.getByRole("link", { name: "Open tenancy.pdf" }).closest("[data-slot=file-search-item]");
    expect(meaningRow.querySelector(".underline")).toBeNull();
    const photoRow = screen.getByRole("link", { name: "Open IMG_1.jpg" }).closest("[data-slot=file-search-item]");
    const thumb = photoRow.querySelector("[data-slot=file-search-photo-thumb]");
    expect(thumb).toHaveAttribute("src", "/api/v1/photos/thumb?drive_id=d1&path=IMG_1.jpg");
    expect(thumb).toHaveAttribute("alt", "");
    expect(thumb).toHaveAttribute("loading", "lazy");
    expect(thumb).toHaveClass("h-10", "w-10");
  });

  it("asks for only folders or only files when you pick one", async () => {
    const { fetchMock } = renderSearch([]);
    await openSearchOverlay();
    fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), { target: { value: "photos" } });
    await waitFor(() => expect(searchCalls(fetchMock)).toContain("/api/v1/search?q=photos"));
    fireEvent.click(screen.getByRole("radio", { name: "Folders" }));
    await waitFor(() => expect(searchCalls(fetchMock)).toContain("/api/v1/search?q=photos&kind=dir"));
    fireEvent.click(screen.getByRole("radio", { name: "Files" }));
    await waitFor(() => expect(searchCalls(fetchMock)).toContain("/api/v1/search?q=photos&kind=file"));
  });

  it("says when every result is only a close match", async () => {
    renderSearch(
      [{ drive_id: "d1", path: "passport.pdf", parent: "", name: "passport.pdf", kind: "file", size: 1, modified: 1, match: "close" }],
      { closeOnly: true },
    );
    await openSearchOverlay();
    fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), { target: { value: "pasport" } });
    expect(await screen.findByText(/Nothing matched exactly\. These names are close\./)).toBeInTheDocument();
    expect(screen.queryByText("Similar names")).not.toBeInTheDocument();
  });

  it("explains close matches under Similar names when more follow the best match", async () => {
    renderSearch(
      [
        { drive_id: "d1", path: "passport.pdf", parent: "", name: "passport.pdf", kind: "file", size: 1, modified: 1, match: "close" },
        { drive_id: "d1", path: "passports/old.pdf", parent: "passports", name: "old.pdf", kind: "file", size: 1, modified: 1, match: "close" },
      ],
      { closeOnly: true },
    );
    await openSearchOverlay();
    fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), { target: { value: "pasport" } });
    const note = await screen.findByText(/Nothing matched exactly\. These names are close\./);
    const list = /** @type {HTMLElement} */ (document.querySelector('[data-slot="file-search-list"]'));
    const headings = Array.from(list.children)
      .filter((child) => child.getAttribute("role") === "presentation" && !child.hasAttribute("data-slot"))
      .map((child) => child.textContent);
    expect(headings).toEqual(["Best match", "Similar names"]);
    expect(note.previousElementSibling).toHaveTextContent("Similar names");
    expect(screen.getByRole("link", { name: /^Open old\.pdf$/i })).toBeInTheDocument();
  });

  it("separates near misses from real matches in a mixed list", async () => {
    renderSearch([
      { drive_id: "d1", path: "my pasport.pdf", parent: "", name: "my pasport.pdf", kind: "file", size: 1, modified: 1, match: "name" },
      { drive_id: "d1", path: "passport.pdf", parent: "", name: "passport.pdf", kind: "file", size: 1, modified: 1, match: "close" },
    ]);
    await openSearchOverlay();
    fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), { target: { value: "pasport" } });
    expect(await screen.findByText("Similar names")).toBeInTheDocument();
    const items = screen.getAllByRole("link", { name: /^Open / });
    expect(items.map((el) => el.getAttribute("aria-label"))).toEqual([
      "Open my pasport.pdf",
      "Open passport.pdf",
    ]);
    const closeRow = items[1].closest("[data-slot=file-search-item]");
    expect(closeRow.querySelector(".underline")).toBeNull();
  });

  it("keeps searching while Luna is still indexing drives, and says so", async () => {
    let calls = 0;
    const { fetchMock } = renderSearch(
      [{ drive_id: "d1", path: "a/found.txt", parent: "a", name: "found.txt", kind: "file", size: 1, modified: 1, match: "name" }],
      {
        scan: () => {
          calls += 1;
          return calls < 3
            ? { scanning: true, drives_total: 2, drives_done: 1, dirs_indexed: 1200 }
            : IDLE_SCAN;
        },
      },
    );
    await openSearchOverlay();
    fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), { target: { value: "found" } });
    expect(await screen.findByRole("link", { name: /^Open found.txt$/i })).toBeInTheDocument();
    // Results are already on screen; the page asks again on its own.
    await waitFor(() => expect(searchCalls(fetchMock).length).toBeGreaterThanOrEqual(3), { timeout: 5000 });
    // The notice waits a moment so quick scans stay silent, then appears.
    await waitFor(
      () => expect(document.querySelector("[data-slot=file-search-status]")).toHaveTextContent(/indexing your drives/i),
      { timeout: 5000 },
    );
    // Once the scan is over it stops asking.
    const settled = searchCalls(fetchMock).length;
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearInterval", "clearTimeout"] });
    try {
      // Well past a couple of 1.2s polls.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
    } finally {
      vi.useRealTimers();
    }
    expect(searchCalls(fetchMock).length).toBe(settled);
  }, 15000);

  it("puts file indexing progress in the status chip", async () => {
    renderSearch([], {
      scan: {
        scanning: false,
        drives_total: 1,
        drives_done: 1,
        dirs_indexed: 10,
        contents_reading: true,
        contents_left: 36,
      },
    });
    await openSearchOverlay();
    fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), { target: { value: "zz" } });
    const chip = await screen.findByRole("status", { name: /Indexing your files/i });
    expect(chip).toHaveTextContent("36 left");
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("explains an empty search while drives are still being indexed", async () => {
    renderSearch([], { scan: { scanning: true, drives_total: 1, drives_done: 0, dirs_indexed: 5 } });
    await openSearchOverlay();
    fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), { target: { value: "zz" } });
    const empty = await screen.findByText("Nothing yet");
    expect(empty).toBeInTheDocument();
    // Scope to the empty state: the status pill carries similar words.
    expect(empty.closest('[data-slot="empty-state"]')).toHaveTextContent(
      /still indexing your drives/i,
    );
  });

  it("opens the best match when Enter is pressed in the search box", async () => {
    renderSearch([
      { drive_id: "d1", path: "a/beach.jpg", parent: "a", name: "beach.jpg", kind: "file", size: 1, modified: 1 },
    ]);
    await openSearchOverlay();
    const input = screen.getByRole("textbox", { name: "Search for a file" });
    fireEvent.change(input, { target: { value: "beach" } });
    await screen.findByRole("link", { name: /^Open beach.jpg$/i });
    fireEvent.keyDown(input, { key: "Enter" });
    // Following the link closes the overlay.
    await waitFor(
      () => expect(screen.queryByRole("dialog", { name: "Search for a file" })).not.toBeInTheDocument(),
      { timeout: 2000 },
    );
  });

  it("keeps a row to one Tab stop and reaches its actions with the arrow keys", async () => {
    renderSearch([
      { drive_id: "d1", path: "a/beach.jpg", parent: "a", name: "beach.jpg", kind: "file", size: 1, modified: 1 },
    ]);
    await openSearchOverlay();
    fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), { target: { value: "beach" } });
    const row = await screen.findByRole("link", { name: /^Open beach.jpg$/i });
    const actions = document.querySelector("[data-slot=file-search-actions]");
    for (const el of actions.querySelectorAll("a, button")) {
      expect(el).toHaveAttribute("tabindex", "-1");
    }
    row.focus();
    fireEvent.keyDown(row, { key: "ArrowRight" });
    expect(screen.getByRole("link", { name: /Go to folder for beach.jpg/i })).toHaveFocus();
    fireEvent.keyDown(document.activeElement, { key: "ArrowLeft" });
    expect(row).toHaveFocus();
  });

  it("jumps to the first and last result with Home and End", async () => {
    renderSearch([
      { drive_id: "d1", path: "one.txt", parent: "", name: "one.txt", kind: "file", size: 1, modified: 1 },
      { drive_id: "d1", path: "two.txt", parent: "", name: "two.txt", kind: "file", size: 1, modified: 1 },
    ]);
    await openSearchOverlay();
    fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), { target: { value: "txt" } });
    const first = await screen.findByRole("link", { name: /^Open one.txt$/i });
    const last = screen.getByRole("link", { name: /^Open two.txt$/i });
    first.focus();
    fireEvent.keyDown(first, { key: "End" });
    expect(last).toHaveFocus();
    fireEvent.keyDown(last, { key: "Home" });
    expect(first).toHaveFocus();
  });

  it("offers no second 'open' button on a folder, and shows where and when", async () => {
    renderSearch([
      { drive_id: "d1", path: "a/b/c/Spain", parent: "a/b/c", name: "Spain", kind: "dir", size: 0, modified: 1 },
    ]);
    await openSearchOverlay();
    fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), { target: { value: "spain" } });
    await screen.findByRole("link", { name: /^Open Spain$/i });
    expect(screen.queryByRole("link", { name: /Go to folder for Spain/i })).not.toBeInTheDocument();
    // The middle of a long path collapses so the last folders stay visible.
    expect(screen.getByText("Photos Drive / … / b / c")).toBeInTheDocument();
    expect(screen.getAllByText(/^· /).length).toBeGreaterThan(0);
  });

  it("says when more matches exist than fit", async () => {
    renderSearch(
      [{ drive_id: "d1", path: "one.txt", parent: "", name: "one.txt", kind: "file", size: 1, modified: 1 }],
      { truncated: true },
    );
    await openSearchOverlay();
    fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), { target: { value: "one" } });
    await screen.findByRole("link", { name: /^Open one.txt$/i });
    expect(document.querySelector("[data-slot=file-search-truncated]")).toHaveTextContent(/more matches/i);
  });

  it("paints the first rows of a long answer, then the rest", async () => {
    const hits = Array.from({ length: 30 }, (_, i) => ({
      drive_id: "d1", path: `report-${i}.txt`, parent: "", name: `report-${i}.txt`, kind: "file", size: 1, modified: 1,
    }));
    renderSearch(hits, { truncated: true });
    await openSearchOverlay();
    fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), { target: { value: "report" } });
    await screen.findByRole("link", { name: /^Open report-0.txt$/i });
    await waitFor(() => expect(document.querySelectorAll("[data-slot=file-search-item]")).toHaveLength(30));
    expect(document.querySelector("[data-slot=file-search-truncated]")).toHaveTextContent(/more matches/i);
  });

  it("mounts every row's action buttons once a long answer has painted", async () => {
    // A theme color lets the first rows draw their icons as a picture.
    document.documentElement.style.setProperty("--secondary", "#123456"); // color-scan: ignore-line test theme value
    try {
      const hits = Array.from({ length: 30 }, (_, i) => ({
        drive_id: "d1", path: `report-${i}.txt`, parent: "", name: `report-${i}.txt`, kind: "file", size: 1, modified: 1,
      }));
      renderSearch(hits);
      await openSearchOverlay();
      fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), { target: { value: "report" } });
      await screen.findByRole("link", { name: /^Open report-0.txt$/i });
      await waitFor(() => expect(document.querySelectorAll("[data-slot=file-search-actions]")).toHaveLength(30));
      expect(document.querySelector("[data-slot=file-search-actions-picture]")).toBeNull();
      expect(screen.getByRole("button", { name: "Sharing for report-0.txt" })).toBeInTheDocument();
    } finally {
      document.documentElement.style.removeProperty("--secondary");
    }
  });

  it("offers Rescan in the status chip when a drive could not be read", async () => {
    const { fetchMock } = renderSearch([], {
      scan: {
        scanning: false,
        drives_total: 2,
        drives_done: 1,
        drives_failed: 1,
        failed_drives: [{ drive_id: "d1", drive_label: "Photos Drive" }],
        dirs_indexed: 0,
      },
    });
    await openSearchOverlay();
    fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), { target: { value: "zz" } });
    const chip = await screen.findByRole("status", { name: /couldn't finish reading Photos Drive/i });
    expect(chip).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Rescan Photos Drive" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/v1/drives/d1/rescan",
        expect.objectContaining({ method: "POST" }),
      ),
    );
  });

  it("offers a retry when searching fails", async () => {
    const { fetchMock } = renderSearch([], { searchError: true });
    await openSearchOverlay();
    fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), { target: { value: "zz" } });
    const retry = await screen.findByRole("button", { name: "Try again" });
    const before = searchCalls(fetchMock).length;
    fireEvent.click(retry);
    await waitFor(() => expect(searchCalls(fetchMock).length).toBeGreaterThan(before));
  });

  it("remembers the Files / Folders choice", async () => {
    window.localStorage.removeItem("luna.fileSearch.kind");
    renderSearch([]);
    await openSearchOverlay();
    // The choice is there before anything is typed, so nothing shifts later.
    fireEvent.click(screen.getByRole("radio", { name: "Folders" }));
    expect(window.localStorage.getItem("luna.fileSearch.kind")).toBe("dir");
    window.localStorage.removeItem("luna.fileSearch.kind");
  });

  it("shows the loading bar when a newer answer is slow, and eases it out after", async () => {
    /** @type {(() => void) | undefined} */
    let release;
    const holdSecond = new Promise((resolve) => {
      release = () => resolve(undefined);
    });
    renderSearch(
      [{ drive_id: "d1", path: "one.txt", parent: "", name: "one.txt", kind: "file", size: 1, modified: 1 }],
      { holdSecond },
    );
    await openSearchOverlay();
    fireEvent.change(screen.getByRole("textbox", { name: "Search for a file" }), { target: { value: "one" } });
    await screen.findByRole("link", { name: /^Open one.txt$/i });
    expect(screen.queryByRole("progressbar", { name: "Updating results" })).not.toBeInTheDocument();

    // A new search while the old list stays up: the bar waits out its delay.
    fireEvent.click(screen.getByRole("radio", { name: "Files" }));
    expect(screen.queryByRole("progressbar", { name: "Updating results" })).not.toBeInTheDocument();
    const bar = await screen.findByRole("progressbar", { name: "Updating results" }, { timeout: 2000 });
    expect(bar).toHaveAttribute("data-phase", "in");

    release?.();
    await waitFor(() => expect(bar).toHaveAttribute("data-phase", "out"), { timeout: 2000 });
    await waitFor(
      () => expect(screen.queryByRole("progressbar", { name: "Updating results", hidden: true })).not.toBeInTheDocument(),
      { timeout: 2000 },
    );
  });

  it("shows a lock on a private hit", async () => {
    renderSearch([
      { drive_id: "d1", path: "Taxes", parent: "", name: "Taxes", kind: "dir", size: 0, modified: 1, private: true },
      { drive_id: "d1", path: "Tax notes.txt", parent: "", name: "Tax notes.txt", kind: "file", size: 10, modified: 1, private: false },
    ]);
    await openSearchOverlay();
    fireEvent.change(screen.getByPlaceholderText("Search your files"), { target: { value: "tax" } });
    expect(await screen.findByLabelText("Open Tax notes.txt")).toBeInTheDocument();
    expect(screen.getAllByLabelText("Private")).toHaveLength(1);
  });
});

