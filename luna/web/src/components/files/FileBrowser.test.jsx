import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation, useSearchParams } from "react-router-dom";
import { ShortcutsProvider } from "@libreloom/ui/context/ShortcutsContext.jsx";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import Toaster from "@libreloom/ui/components/common/Toaster.jsx";
import FileBrowser from "./FileBrowser.jsx";
import { driveSource, fileListPreviewKey } from "../../lib/fileSource.jsx";

function stubListing(byPath, search = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url) => {
      const u = String(url);
      try {
        const parsed = new URL(u, "http://luna.test");
        if (parsed.pathname === "/api/v1/search/folder") {
          const result = typeof search === "function" ? search(parsed) : search;
          return new Response(JSON.stringify({
            hits: result?.hits || [],
            close_only: Boolean(result?.close_only),
            truncated: Boolean(result?.truncated),
            incomplete: Boolean(result?.incomplete),
            scan: result?.scan || { scanning: false, drives_total: 1, drives_done: 1, dirs_indexed: 0 },
          }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (parsed.pathname.includes("/files")) {
          const path = parsed.searchParams.get("path") || "";
          return new Response(JSON.stringify(byPath[path] || []), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
      } catch {
        // fall through
      }
      return new Response("{}", { status: 500 });
    }),
  );
}

function renderBrowser(props = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <ToastProvider>
      <ShortcutsProvider>
        <QueryClientProvider client={client}>
          <MemoryRouter>
            <FileBrowser driveId="d1" driveLabel="Photos" {...props} />
          </MemoryRouter>
        </QueryClientProvider>
      </ShortcutsProvider>
    </ToastProvider>,
  );
}

describe("FileBrowser", () => {
  it("offers Try again and Universal Search when the folder is not found", async () => {
    const seen = vi.fn();
    window.addEventListener("luna:open-file-search", seen);
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ error: "Gone.", code: "not_found" }),
      { status: 404, headers: { "Content-Type": "application/json" } },
    ));
    vi.stubGlobal("fetch", fetchMock);
    renderBrowser();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Luna can't find this folder.");
    expect(alert).not.toHaveTextContent("deleted");
    await userEvent.click(within(alert).getByRole("button", { name: "Universal Search" }));
    expect(seen).toHaveBeenCalled();
    // A folder that is really there can answer 404 once (a stale listing or a
    // delete racing the read); never leave the person without a way to re-check.
    const before = fetchMock.mock.calls.length;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(before));
    window.removeEventListener("luna:open-file-search", seen);
  });

  it("shows a Try again button when the listing fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(
        JSON.stringify({ error: "Something broke inside Luna." }),
        { status: 500, headers: { "Content-Type": "application/json" } },
      )),
    );
    renderBrowser();
    expect(await screen.findByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("says it is still working when the listing is slow", async () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    renderBrowser();
    expect(screen.queryByText("Still working…")).not.toBeInTheDocument();
    expect(await screen.findByText("Still working…", {}, { timeout: 3000 })).toBeInTheDocument();
  });

  it("does not carry another drive's rows into a pending drive switch", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url, options) => {
      if (String(url).includes("/drives/d2/")) {
        return new Promise((_resolve, reject) => {
          options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
        });
      }
      return new Response(JSON.stringify([{ name: "previous-drive.txt", kind: "file" }]), {
        headers: { "Content-Type": "application/json" },
      });
    }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = (driveId) => (
      <ShortcutsProvider>
        <QueryClientProvider client={client}>
          <MemoryRouter>
            <FileBrowser driveId={driveId} driveLabel="Drive" />
          </MemoryRouter>
        </QueryClientProvider>
      </ShortcutsProvider>
    );
    const { rerender } = render(view("d1"));
    expect(await screen.findByText("previous-drive.txt")).toBeInTheDocument();
    rerender(view("d2"));
    expect(screen.queryByText("previous-drive.txt")).not.toBeInTheDocument();
    expect(document.querySelector("[aria-busy=true]")).toBeInTheDocument();
  });

  it("says the drive database is missing instead of asking to unplug", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(
        JSON.stringify({
          error: "Luna can't write its database to this drive, but your files are still on it. Free up space or check the drive's write-lock switch, then try again.",
          code: "missing_drive_db",
        }),
        { status: 500, headers: { "Content-Type": "application/json" } },
      )),
    );
    renderBrowser();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "your files are still on it.",
    );
    expect(alert).not.toHaveTextContent("No data on the drive will be lost");
    expect(alert).not.toHaveTextContent(/unplugg/i);
  });

  it("treats a busy drive's catch-all error as temporary instead of asking to unplug", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(
        JSON.stringify({
          error: "Luna couldn't use this drive. Make sure it is plugged in, or unplug it and plug it in again.",
        }),
        { status: 500, headers: { "Content-Type": "application/json" } },
      )),
    );
    renderBrowser();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Luna is busy with this drive right now. Wait a moment, then try again.",
    );
  });

  it("still asks to replug when the drive itself is missing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(
        JSON.stringify({
          error: "Luna doesn't know this drive.",
        }),
        { status: 404, headers: { "Content-Type": "application/json" } },
      )),
    );
    renderBrowser();
    expect(await screen.findByRole("alert")).toHaveTextContent(/unplug it/i);
  });

  it("lists folders and files with a current-path label", async () => {
    stubListing({
      "": [
        { name: "album", kind: "dir", size: 0, hidden: false },
        { name: "readme.txt", kind: "file", size: 1200, hidden: false },
        { name: ".secret", kind: "file", size: 1, hidden: true },
      ],
    });
    renderBrowser({ multiSelect: false, enableDownload: true });
    expect(await screen.findByText("album")).toBeInTheDocument();
    expect(screen.getByText("readme.txt")).toBeInTheDocument();
    expect(screen.queryByText(".secret")).not.toBeInTheDocument();
    expect(screen.getByText("Current folder")).toBeInTheDocument();
    expect(screen.getAllByText("Photos").length).toBeGreaterThan(0);
    expect(screen.getByRole("link", { name: /Download readme.txt/i })).toHaveAttribute(
      "href",
      expect.stringContaining("readme.txt"),
    );
    expect(screen.getByRole("link", { name: /Download album/i })).toHaveAttribute(
      "href",
      "/api/v1/drives/d1/files/content?path=album&download=1",
    );
  });

  it("shows a save that never reached the drive", async () => {
    stubListing({
      "": [{ name: "notes.txt", kind: "file", size: 0, hidden: false, save_failed: true }],
    });
    renderBrowser({ multiSelect: false });
    expect(await screen.findByText("notes.txt")).toBeInTheDocument();
    expect(screen.getByText("Didn't save")).toBeInTheDocument();
    expect(screen.queryByText("Saving…")).not.toBeInTheDocument();
  });

  it("rounds the last file row so the accent inset hugs the card edge", async () => {
    stubListing({
      "": [
        { name: "Personal", kind: "dir", size: 0, hidden: false },
        { name: "Work", kind: "dir", size: 0, hidden: false },
      ],
    });
    renderBrowser({ multiSelect: true });
    expect(await screen.findByText("Work")).toBeInTheDocument();
    const lastRow = document.querySelector('[data-file-path="Work"]');
    expect(lastRow?.className).toMatch(/last:rounded-b-large-element/);
    // The stripe reaches the card's rounded edge because the last row rounds
    // itself over a transparent 1px border, with no overhang.
    expect(lastRow?.className).toMatch(/rounded-b-large-element/);
    expect(lastRow?.className).toMatch(/border-transparent/);
    expect(lastRow?.className).not.toMatch(/-mb-px/);
    const firstRow = document.querySelector('[data-file-path="Personal"]');
    expect(firstRow?.className).toMatch(/last:rounded-b-large-element/);
    expect(firstRow?.className).toMatch(/bg-clip-padding/);
    expect(firstRow?.className).not.toMatch(/-mb-px/);
  });

  it("navigates into a folder and back up", async () => {
    stubListing({
      "": [{ name: "album", kind: "dir", size: 0, hidden: false }],
      album: [{ name: "beach.jpg", kind: "file", size: 2000, hidden: false }],
    });
    renderBrowser({ multiSelect: false });
    fireEvent.click(await screen.findByRole("button", { name: "album" }));
    expect(await screen.findByText("beach.jpg")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Photos" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "album" }).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: /Up one folder/i }));
    expect(await screen.findByText("album")).toBeInTheDocument();
  });

  it("cancels an in-flight listing when leaving its folder", async () => {
    const cancelled = vi.fn();
    const listingStarted = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async (url, options) => {
      const path = new URL(String(url), "http://luna.test").searchParams.get("path");
      if (path === "album") {
        listingStarted();
        return new Promise((_resolve, reject) => {
          options.signal.addEventListener("abort", () => {
            cancelled();
            reject(new DOMException("Aborted", "AbortError"));
          }, { once: true });
        });
      }
      return Response.json([{ name: "album", kind: "dir", hidden: false }]);
    }));
    renderBrowser({ multiSelect: false });
    fireEvent.click(await screen.findByRole("button", { name: "album" }));
    await waitFor(() => expect(listingStarted).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: /Up one folder/i }));
    await waitFor(() => expect(cancelled).toHaveBeenCalledOnce());
  });

  it("uses router links when linkNavigation is on", async () => {
    stubListing({
      "": [
        { name: "album", kind: "dir", size: 0, hidden: false },
        { name: "report.pdf", kind: "file", size: 100, hidden: false },
      ],
    });
    renderBrowser({ linkNavigation: true, multiSelect: false });
    expect(await screen.findByRole("link", { name: "album" })).toHaveAttribute(
      "href",
      "/files/d1?path=album",
    );
    expect(screen.getByRole("link", { name: "report.pdf" })).toHaveAttribute(
      "href",
      "/files/d1?file=report.pdf",
    );
    expect(screen.getByRole("link", { name: "Photos" })).toHaveAttribute("href", "/files/d1");
  });

  it("supports folder picker mode", async () => {
    const onSelect = vi.fn();
    stubListing({
      "": [
        { name: "album", kind: "dir", size: 0, hidden: false },
        { name: "note.txt", kind: "file", size: 10, hidden: false },
      ],
    });
    renderBrowser({
      pickerMode: "folder",
      selectedPath: null,
      onSelect,
      multiSelect: false,
    });
    expect(await screen.findByRole("button", { name: /Select album/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Select note.txt/i })).not.toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Pick current folder" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Select album/i }));
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        fullPath: "album",
        entry: expect.objectContaining({ name: "album", kind: "dir" }),
      }),
    );
  });

  it("never offers trash paths as picker destinations", async () => {
    const onSelect = vi.fn();
    stubListing({
      ".luna-trash": [
        { name: "1-docs", kind: "dir", size: 0, hidden: false },
      ],
      ".luna-trash/1-docs": [],
    });
    renderBrowser({
      pickerMode: "folder",
      selectedPath: null,
      onSelect,
      multiSelect: false,
      path: ".luna-trash",
    });
    // The trash folder itself can't be a destination — nothing writes into it.
    expect(await screen.findByText("1-docs")).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: "Pick current folder" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Select/i })).not.toBeInTheDocument();
  });

  it("flips its cards to the primary surface inside a modal", async () => {
    stubListing({ "": [{ name: "album", kind: "dir", size: 0, hidden: false }] });
    const { container } = renderBrowser({
      pickerMode: "folder",
      selectedPath: null,
      onSelect: vi.fn(),
      multiSelect: false,
      surface: "primary",
    });
    expect(await screen.findByText("album")).toBeInTheDocument();
    const cards = container.querySelectorAll('[data-surface="primary"]');
    expect(cards.length).toBeGreaterThanOrEqual(2);
    // Toolbar ghost buttons sit on the inverted well and legitimately stamp
    // secondary — the flip check is about cards and rows.
    const stale = [...container.querySelectorAll('[data-surface="secondary"]')].filter(
      (el) => el.getAttribute("data-slot") !== "button",
    );
    expect(stale).toHaveLength(0);
  });

  it("multi-selects rows and fires bulk copy", async () => {
    const onCopy = vi.fn();
    stubListing({
      "": [
        { name: "a.txt", kind: "file", size: 10, hidden: false },
        { name: "b.txt", kind: "file", size: 10, hidden: false },
      ],
    });
    renderBrowser({ onCopy, multiSelect: true, enableDownload: false });
    expect(await screen.findByLabelText("Select a.txt")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Select a.txt"));
    fireEvent.click(screen.getByLabelText("Select b.txt"));
    fireEvent.click(screen.getByRole("button", { name: /^Copy$/i }));
    expect(onCopy).toHaveBeenCalledWith(["a.txt", "b.txt"]);
  });

  it("filters by name without changing the sorted order", async () => {
    stubListing({
      "": [
        { name: "b-notes.txt", kind: "file", size: 10, hidden: false },
        { name: "zeta", kind: "dir", size: 0, hidden: false },
        { name: "a-notes.txt", kind: "file", size: 10, hidden: false },
        { name: "photo.jpg", kind: "file", size: 10, hidden: false },
      ],
    });
    renderBrowser({ multiSelect: true });
    expect(await screen.findByLabelText("Select a-notes.txt")).toBeInTheDocument();
    // The header's select-all checkbox matches the same regex — keep only rows.
    const order = () => screen.getAllByLabelText(/^Select /)
      .map((el) => el.getAttribute("aria-label"))
      .filter((label) => label !== "Select all in this folder");
    const all = order();
    expect(all[0]).toBe("Select zeta");
    fireEvent.change(screen.getByLabelText("Find in this folder"), { target: { value: "NOTES" } });
    await waitFor(() => expect(screen.queryByLabelText("Select photo.jpg")).not.toBeInTheDocument());
    expect(order()).toEqual(all.filter((l) => l.includes("notes")));
  });

  it("selects every row and clears the selection with Escape", async () => {
    stubListing({
      "": [
        { name: "a.txt", kind: "file", size: 10, hidden: false },
        { name: "b.txt", kind: "file", size: 10, hidden: false },
      ],
    });
    renderBrowser({ multiSelect: true });
    fireEvent.click(await screen.findByLabelText("Select a.txt"));
    fireEvent.click(screen.getByLabelText("Select b.txt"));
    expect(screen.getByLabelText("Select a.txt")).toBeChecked();
    expect(screen.getByLabelText("Select b.txt")).toBeChecked();
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(screen.getByLabelText("Select a.txt")).not.toBeChecked());
  });

  it("calls parent action callbacks for a single row", async () => {
    const onCopy = vi.fn();
    stubListing({
      "": [{ name: "note.txt", kind: "file", size: 10, hidden: false }],
    });
    renderBrowser({ onCopy, multiSelect: false });
    fireEvent.click(await screen.findByRole("button", { name: /Copy note.txt/i }));
    expect(onCopy).toHaveBeenCalledWith(["note.txt"]);
  });

  it("exposes plain-language tooltips for row action icons", async () => {
    const user = userEvent.setup();
    stubListing({
      "": [{ name: "note.txt", kind: "file", size: 10, hidden: false }],
    });
    renderBrowser({
      onCopy: vi.fn(),
      onMove: vi.fn(),
      onRename: vi.fn(),
      onDelete: vi.fn(),
      multiSelect: false,
      enableDownload: false,
    });
    const copyBtn = await screen.findByRole("button", { name: "Copy note.txt" });
    // Focus opens immediately (keyboard path); hover uses the group delay.
    // A keypress first: focus with no keyboard input is not a keyboard path.
    await user.keyboard("{Shift}");
    copyBtn.focus();
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Copy");
    await user.hover(screen.getByRole("button", { name: "Move note.txt" }));
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Move");
  });

  it("opens openable files via onOpenFile", async () => {
    const onOpenFile = vi.fn();
    stubListing({
      "": [{ name: "note.txt", kind: "file", size: 10, hidden: false }],
    });
    renderBrowser({ onOpenFile, multiSelect: false, enableDownload: false });
    fireEvent.click(await screen.findByRole("button", { name: "note.txt" }));
    expect(onOpenFile).toHaveBeenCalledWith(
      expect.objectContaining({ fullPath: "note.txt" }),
    );
  });

  it("shows a spinner beside the current folder while listing loads", async () => {
    /** @type {(value?: any) => void} */
    let resolveListing = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise((resolve) => {
            resolveListing = resolve;
          }),
      ),
    );
    renderBrowser({ multiSelect: false });
    expect(await screen.findByRole("status", { name: /Loading folder/i })).toBeInTheDocument();
    resolveListing(
      new Response(JSON.stringify([]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    expect(await screen.findByText(/There's nothing here/i)).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: /Loading folder/i })).not.toBeInTheDocument();
  });

  it("shows an empty state when the folder has nothing", async () => {
    stubListing({ "": [] });
    renderBrowser({ multiSelect: false });
    expect(await screen.findByText(/There's nothing here/i)).toBeInTheDocument();
  });

  it("shows trash as a folder row at drive root when trashHref is set", async () => {
    stubListing({
      "": [{ name: "photo.jpg", kind: "file", size: 10, hidden: false }],
    });
    renderBrowser({
      multiSelect: false,
      linkNavigation: true,
      trashHref: "/files/d1?view=trash",
    });
    expect(await screen.findByRole("link", { name: "Trash" })).toHaveAttribute(
      "href",
      "/files/d1?view=trash",
    );
    expect(screen.queryByRole("link", { name: /Open trash/i })).not.toBeInTheDocument();
  });

  it("shows backups as a folder row at drive root when backupsHref is set", async () => {
    stubListing({
      "": [{ name: "photo.jpg", kind: "file", size: 10, hidden: false }],
    });
    renderBrowser({
      multiSelect: false,
      linkNavigation: true,
      backupsHref: "/files/d1?backups=1",
    });
    expect(await screen.findByRole("link", { name: "Backups" })).toHaveAttribute(
      "href",
      "/files/d1?backups=1",
    );
  });

  it("stripes the Trash and Backups rows in step with the file rows", async () => {
    stubListing({
      "": [
        { name: "alpha.txt", kind: "file", size: 10, hidden: false },
        { name: "beta.txt", kind: "file", size: 20, hidden: false },
      ],
    });
    renderBrowser({
      multiSelect: false,
      linkNavigation: true,
      trashHref: "/files/d1?view=trash",
      backupsHref: "/files/d1?backups=1",
    });
    const STRIPE = "bg-[color-mix(in_oklab,var(--secondary)_92%,var(--primary))]";
    const trashRow = (await screen.findByRole("link", { name: "Trash" })).closest("li");
    const backupsRow = screen.getByRole("link", { name: "Backups" }).closest("li");
    // Rows in order: Trash, Backups, alpha.txt, beta.txt — every odd row is
    // striped, so the alternation runs unbroken from Trash into the files.
    expect(trashRow).not.toHaveClass(STRIPE);
    expect(backupsRow).toHaveClass(STRIPE);
    expect((await screen.findByText("alpha.txt")).closest("li")).not.toHaveClass(STRIPE);
    expect(screen.getByText("beta.txt").closest("li")).toHaveClass(STRIPE);
  });

  it("selects and scrolls to a deep-linked selectPath", async () => {
    const onSelectPathApplied = vi.fn();
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    stubListing({
      album: [
        { name: "a.txt", kind: "file", size: 1, hidden: false },
        { name: "beach.jpg", kind: "file", size: 2000, hidden: false },
        { name: "z.txt", kind: "file", size: 1, hidden: false },
      ],
    });
    renderBrowser({
      path: "album",
      multiSelect: true,
      selectPath: "album/beach.jpg",
      onSelectPathApplied,
    });
    expect(await screen.findByText("beach.jpg")).toBeInTheDocument();
    const row = document.querySelector('[data-file-path="album/beach.jpg"]');
    expect(row).toBeTruthy();
    expect(row).toHaveAttribute("data-selected", "true");
    expect(screen.getByLabelText("Select beach.jpg")).toBeChecked();
    expect(onSelectPathApplied).toHaveBeenCalled();
    await waitFor(() => {
      expect(scrollIntoView).toHaveBeenCalled();
    });
  });

  it("clears selection when the path changes without a select deep-link", async () => {
    stubListing({
      "": [{ name: "album", kind: "dir", size: 0, hidden: false }],
      album: [{ name: "beach.jpg", kind: "file", size: 10, hidden: false }],
    });
    function Harness() {
      const [path, setPath] = useState("");
      return (
        <>
          <button type="button" onClick={() => setPath("album")}>
            Go album
          </button>
          <FileBrowser driveId="d1" driveLabel="Photos" path={path} multiSelect />
        </>
      );
    }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <Harness />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByLabelText("Select album"));
    expect(screen.getByLabelText("Select album")).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Go album" }));
    expect(await screen.findByText("beach.jpg")).toBeInTheDocument();
    expect(screen.queryByText("1 selected")).not.toBeInTheDocument();
  });

  it("hides trash folder row in subfolders", async () => {
    stubListing({
      album: [{ name: "beach.jpg", kind: "file", size: 10, hidden: false }],
    });
    renderBrowser({
      path: "album",
      multiSelect: false,
      linkNavigation: true,
      trashHref: "/files/d1?view=trash",
    });
    expect(await screen.findByText("beach.jpg")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Trash" })).not.toBeInTheDocument();
  });

  it("renders folderActions next to Upload", async () => {
    stubListing({
      "": [{ name: "photo.jpg", kind: "file", size: 10, hidden: false }],
    });
    renderBrowser({
      multiSelect: false,
      enableUploadDrop: true,
      onUploadFiles: vi.fn(),
      folderActions: <button type="button">New folder</button>,
    });
    expect(await screen.findByRole("button", { name: "New folder" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Upload/i })).toBeInTheDocument();
  });

  describe("uploading", () => {
    /** @param {boolean} supported */
    function folderSupport(supported) {
      Object.defineProperty(HTMLInputElement.prototype, "webkitdirectory", {
        configurable: true,
        writable: true,
        value: supported ? false : undefined,
      });
      if (!supported) delete (/** @type {any} */ (HTMLInputElement.prototype)).webkitdirectory;
    }

    afterEach(() => {
      delete (/** @type {any} */ (HTMLInputElement.prototype)).webkitdirectory;
    });

    it("offers Upload files and Upload a folder in a menu", async () => {
      folderSupport(true);
      stubListing({ "": [] });
      renderBrowser({ multiSelect: false, enableUploadDrop: true, onUploadFiles: vi.fn() });
      fireEvent.click(await screen.findByRole("button", { name: "Upload" }));
      const menu = await screen.findByRole("menu", { name: "Upload" });
      expect(within(menu).getByRole("menuitem", { name: "Upload files" })).toBeInTheDocument();
      expect(within(menu).getByRole("menuitem", { name: "Upload a folder" })).toBeInTheDocument();
    });

    it("hands a picked folder to onUploadFiles with its relative paths", async () => {
      folderSupport(true);
      stubListing({ "": [] });
      const onUploadFiles = vi.fn();
      renderBrowser({ multiSelect: false, enableUploadDrop: true, onUploadFiles });
      const input = await screen.findByLabelText("Add a folder");
      expect(input).toHaveAttribute("webkitdirectory");
      const f = new File(["x"], "a.txt");
      Object.defineProperty(f, "webkitRelativePath", { value: "Trip/a.txt" });
      fireEvent.change(input, { target: { files: [f] } });
      expect(onUploadFiles).toHaveBeenCalledWith({ files: [f] }, "");
    });

    it("clears the folder picker so picking the same folder twice fires again", async () => {
      folderSupport(true);
      stubListing({ "": [] });
      const onUploadFiles = vi.fn();
      renderBrowser({ multiSelect: false, enableUploadDrop: true, onUploadFiles });
      const input = /** @type {HTMLInputElement} */ (await screen.findByLabelText("Add a folder"));
      const f = new File(["x"], "a.txt");
      Object.defineProperty(f, "webkitRelativePath", { value: "Trip/a.txt" });
      fireEvent.change(input, { target: { files: [f] } });
      expect(input.value).toBe("");
      fireEvent.change(input, { target: { files: [f] } });
      expect(onUploadFiles).toHaveBeenCalledTimes(2);
    });

    it("says a picked folder held no files instead of doing nothing", async () => {
      folderSupport(true);
      stubListing({ "": [] });
      const onUploadFiles = vi.fn();
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <ToastProvider>
          <ShortcutsProvider>
            <QueryClientProvider client={client}>
              <MemoryRouter>
                <FileBrowser driveId="d1" driveLabel="Photos" multiSelect={false} enableUploadDrop onUploadFiles={onUploadFiles} />
              </MemoryRouter>
            </QueryClientProvider>
          </ShortcutsProvider>
          <Toaster />
        </ToastProvider>,
      );
      const input = await screen.findByLabelText("Add a folder");
      // An empty folder — or one holding only empty folders — arrives as an
      // empty list: the browser never sends a folder with no files in it.
      fireEvent.change(input, { target: { files: [] } });
      expect(onUploadFiles).not.toHaveBeenCalled();
      expect(await screen.findByText("That folder has no files in it.")).toBeInTheDocument();
    });

    it("does not mention empty folders in the upload menu", async () => {
      folderSupport(true);
      stubListing({ "": [] });
      renderBrowser({ multiSelect: false, enableUploadDrop: true, onUploadFiles: vi.fn() });
      fireEvent.click(await screen.findByRole("button", { name: "Upload" }));
      const menu = await screen.findByRole("menu", { name: "Upload" });
      expect(within(menu).queryByText(/empty folders/i)).toBeNull();
    });

    it("keeps a plain Upload button when the browser cannot pick folders", async () => {
      folderSupport(false);
      stubListing({ "": [] });
      const onUploadFiles = vi.fn();
      renderBrowser({ multiSelect: false, enableUploadDrop: true, onUploadFiles });
      expect(await screen.findByRole("button", { name: "Upload" })).not.toHaveAttribute("aria-haspopup");
      expect(screen.queryByLabelText("Add a folder")).not.toBeInTheDocument();
      const f = new File(["x"], "a.txt");
      fireEvent.change(screen.getByLabelText("Add files"), { target: { files: [f] } });
      expect(onUploadFiles).toHaveBeenCalledWith({ files: [f] }, "");
    });

    it("takes a drop right away and passes the dropped entries on", async () => {
      folderSupport(true);
      stubListing({ "": [{ name: "Docs", kind: "dir", size: 0, hidden: false }] });
      const onUploadFiles = vi.fn();
      renderBrowser({ multiSelect: false, enableUploadDrop: true, onUploadFiles });
      const row = (await screen.findByText("Docs")).closest("li");
      const entry = { isFile: false, isDirectory: true, name: "Trip" };
      fireEvent.drop(row, {
        dataTransfer: {
          types: ["Files"],
          files: [],
          items: [{ kind: "file", webkitGetAsEntry: () => entry, getAsFile: () => null }],
          getData: () => "",
        },
      });
      // No awaiting between the drop and the call: entries only work during the event.
      expect(onUploadFiles).toHaveBeenCalledTimes(1);
      expect(onUploadFiles.mock.calls[0][0].dropped.entries).toEqual([entry]);
      expect(onUploadFiles.mock.calls[0][1]).toBe("Docs");
    });

    it("opens the folder picker with Shift+U", async () => {
      folderSupport(true);
      stubListing({ "": [] });
      render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <MemoryRouter>
            <ShortcutsProvider>
              <FileBrowser driveId="d1" driveLabel="Photos" multiSelect={false} enableUploadDrop onUploadFiles={vi.fn()} />
            </ShortcutsProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
      const input = await screen.findByLabelText("Add a folder");
      const click = vi.spyOn(/** @type {HTMLInputElement} */ (input), "click");
      fireEvent.keyDown(document.body, { key: "U", code: "KeyU", shiftKey: true });
      await waitFor(() => expect(click).toHaveBeenCalled());
    });
  });

  it("shows folderActions in picker mode without Upload", async () => {
    stubListing({ "": [] });
    renderBrowser({
      pickerMode: "folder",
      multiSelect: false,
      enableUploadDrop: false,
      folderActions: <button type="button">New folder</button>,
    });
    expect(await screen.findByRole("button", { name: "New folder" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Upload/i })).not.toBeInTheDocument();
  });

  it("makes file rows draggable and sets application/x-luna-paths and application/x-luna-drive on drag start", async () => {
    stubListing({
      "": [
        { name: "file1.txt", kind: "file", size: 10, hidden: false },
      ],
    });
    const onInternalMove = vi.fn();
    renderBrowser({ onInternalMove, multiSelect: true });
    expect(await screen.findByText("file1.txt")).toBeInTheDocument();
    const row = document.querySelector('[data-file-path="file1.txt"]');
    expect(row).toBeTruthy();
    expect(row?.getAttribute("draggable")).toBe("true");
    expect(row?.className).toMatch(/cursor-grab/);

    const setData = vi.fn();
    const dataTransfer = {
      setData,
      effectAllowed: "",
      types: [],
    };
    fireEvent.dragStart(row, { dataTransfer });
    expect(dataTransfer.effectAllowed).toBe("move");
    expect(setData).toHaveBeenCalledWith("application/x-luna-paths", JSON.stringify(["file1.txt"]));
    expect(setData).toHaveBeenCalledWith("application/x-luna-drive", "d1");
    expect(setData).toHaveBeenCalledWith("text/plain", "file1.txt");
    expect(setData).not.toHaveBeenCalledWith("text/uri-list", expect.anything());
  });

  it("sets a navigable Luna URL on drag start when linkNavigation is on", async () => {
    stubListing({
      "sub": [
        { name: "docs", kind: "dir", size: 0, hidden: false },
        { name: "notes.txt", kind: "file", size: 10, hidden: false },
        { name: "mystery.bin", kind: "file", size: 10, hidden: false },
      ],
    });
    renderBrowser({ path: "sub", onInternalMove: vi.fn(), multiSelect: true, linkNavigation: true });
    expect(await screen.findByText("notes.txt")).toBeInTheDocument();

    const startDrag = (filePath) => {
      const row = document.querySelector(`[data-file-path="${filePath}"]`);
      expect(row).toBeTruthy();
      const setData = vi.fn();
      const dataTransfer = { setData, effectAllowed: "", types: [] };
      fireEvent.dragStart(row, { dataTransfer });
      return { setData, dataTransfer };
    };

    const origin = window.location.origin;

    const dirDrag = startDrag("sub/docs");
    expect(dirDrag.dataTransfer.effectAllowed).toBe("all");
    expect(dirDrag.setData).toHaveBeenCalledWith("application/x-luna-paths", JSON.stringify(["sub/docs"]));
    expect(dirDrag.setData).toHaveBeenCalledWith("application/x-luna-drive", "d1");
    expect(dirDrag.setData).toHaveBeenCalledWith("text/uri-list", `${origin}/files/d1?path=sub%2Fdocs`);
    expect(dirDrag.setData).toHaveBeenCalledWith("text/plain", `${origin}/files/d1?path=sub%2Fdocs`);

    const fileDrag = startDrag("sub/notes.txt");
    expect(fileDrag.setData).toHaveBeenCalledWith("application/x-luna-paths", JSON.stringify(["sub/notes.txt"]));
    expect(fileDrag.setData).toHaveBeenCalledWith("text/uri-list", `${origin}/files/d1?path=sub&file=notes.txt`);
    expect(fileDrag.setData).toHaveBeenCalledWith("text/plain", `${origin}/files/d1?path=sub&file=notes.txt`);

    // Files Luna can't preview fall back to the folder containing them.
    const binDrag = startDrag("sub/mystery.bin");
    expect(binDrag.setData).toHaveBeenCalledWith("application/x-luna-paths", JSON.stringify(["sub/mystery.bin"]));
    expect(binDrag.setData).toHaveBeenCalledWith("text/uri-list", `${origin}/files/d1?path=sub`);
    expect(binDrag.setData).toHaveBeenCalledWith("text/plain", `${origin}/files/d1?path=sub`);
  });

  it("keeps all selected paths in x-luna-paths while pointing the drag URL at the grabbed row", async () => {
    stubListing({
      "": [
        { name: "a.txt", kind: "file", size: 10, hidden: false },
        { name: "b.txt", kind: "file", size: 10, hidden: false },
      ],
    });
    renderBrowser({
      onInternalMove: vi.fn(),
      multiSelect: true,
      linkNavigation: true,
      selectedPaths: ["a.txt", "b.txt"],
    });
    expect(await screen.findByText("a.txt")).toBeInTheDocument();

    const row = document.querySelector('[data-file-path="a.txt"]');
    const setData = vi.fn();
    const dataTransfer = { setData, effectAllowed: "", types: [] };
    fireEvent.dragStart(row, { dataTransfer });

    const expectedUrl = `${window.location.origin}/files/d1?file=a.txt`;
    expect(setData).toHaveBeenCalledWith("application/x-luna-paths", JSON.stringify(["a.txt", "b.txt"]));
    expect(setData).toHaveBeenCalledWith("application/x-luna-drive", "d1");
    expect(setData).toHaveBeenCalledWith("text/uri-list", expectedUrl);
    expect(setData).toHaveBeenCalledWith("text/plain", expectedUrl);
  });

  it("moves files into subfolder when dropped onto folder row", async () => {
    stubListing({
      "": [
        { name: "docs", kind: "dir", size: 0, hidden: false },
        { name: "report.pdf", kind: "file", size: 50, hidden: false },
      ],
    });
    const onInternalMove = vi.fn();
    renderBrowser({ onInternalMove, multiSelect: true });
    expect(await screen.findByText("docs")).toBeInTheDocument();
    const folderRow = document.querySelector('[data-file-path="docs"]');
    expect(folderRow).toBeTruthy();

    const dataTransfer = {
      types: ["application/x-luna-paths"],
      getData: vi.fn((type) => (type === "application/x-luna-paths" ? JSON.stringify(["report.pdf"]) : "")),
    };
    fireEvent.dragOver(folderRow, { dataTransfer });
    expect(folderRow?.className).toMatch(/ring-accent/);

    fireEvent.drop(folderRow, { dataTransfer });
    await waitFor(() => {
      expect(onInternalMove).toHaveBeenCalledWith(["report.pdf"], "docs", undefined, undefined);
    });
  });

  it("moves files to root drive when dropped onto root breadcrumb", async () => {
    stubListing({
      "sub": [
        { name: "report.pdf", kind: "file", size: 50, hidden: false },
      ],
    });
    const onInternalMove = vi.fn();
    renderBrowser({ path: "sub", onInternalMove, multiSelect: true });
    expect(await screen.findByText("report.pdf")).toBeInTheDocument();
    const rootBreadcrumb = screen.getByRole("button", { name: "Photos" });

    const dataTransfer = {
      types: ["application/x-luna-paths"],
      getData: vi.fn((type) => (type === "application/x-luna-paths" ? JSON.stringify(["sub/report.pdf"]) : "")),
    };
    fireEvent.dragOver(rootBreadcrumb, { dataTransfer });
    expect(rootBreadcrumb.className).toMatch(/ring-accent/);

    fireEvent.drop(rootBreadcrumb, { dataTransfer });
    await waitFor(() => {
      expect(onInternalMove).toHaveBeenCalledWith(["sub/report.pdf"], "", undefined, undefined);
    });
  });

  it("moves files to parent path when dropped onto 'Up one folder'", async () => {
    stubListing({
      "sub/nested": [
        { name: "report.pdf", kind: "file", size: 50, hidden: false },
      ],
    });
    const onInternalMove = vi.fn();
    renderBrowser({ path: "sub/nested", onInternalMove, multiSelect: true });
    expect(await screen.findByText("report.pdf")).toBeInTheDocument();
    const upButton = screen.getByRole("button", { name: /Up one folder/i });

    const dataTransfer = {
      types: ["application/x-luna-paths"],
      getData: vi.fn((type) => (type === "application/x-luna-paths" ? JSON.stringify(["sub/nested/report.pdf"]) : "")),
    };
    fireEvent.dragOver(upButton, { dataTransfer });
    expect(upButton.className).toMatch(/ring-accent/);

    fireEvent.drop(upButton, { dataTransfer });
    await waitFor(() => {
      expect(onInternalMove).toHaveBeenCalledWith(["sub/nested/report.pdf"], "sub", undefined, undefined);
    });
  });

  it("deletes files when dropped onto trash row at drive root", async () => {
    stubListing({
      "": [
        { name: "old.txt", kind: "file", size: 10, hidden: false },
      ],
    });
    const onDelete = vi.fn();
    renderBrowser({ trashHref: "/files/d1?view=trash", onDelete, multiSelect: true });
    expect(await screen.findByText("old.txt")).toBeInTheDocument();
    const trashLink = screen.getByRole("link", { name: "Trash" });
    const trashRow = trashLink.closest("li");
    expect(trashRow).toBeTruthy();

    const dataTransfer = {
      types: ["application/x-luna-paths"],
      getData: vi.fn((type) => (type === "application/x-luna-paths" ? JSON.stringify(["old.txt"]) : "")),
    };
    fireEvent.dragOver(trashRow, { dataTransfer });
    expect(trashRow?.className).toMatch(/ring-accent/);

    fireEvent.drop(trashRow, { dataTransfer });
    expect(onDelete).toHaveBeenCalledWith(["old.txt"]);
  });

  it("fires bulk move without a destination — the picker modal chooses it", async () => {
    stubListing({
      "": [
        { name: "photo.jpg", kind: "file", size: 10, hidden: false },
      ],
    });
    const onMove = vi.fn();
    renderBrowser({ onMove, multiSelect: true });
    expect(await screen.findByLabelText("Select photo.jpg")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Select photo.jpg"));

    fireEvent.click(screen.getByRole("button", { name: /^Move$/ }));
    expect(onMove).toHaveBeenCalledWith(["photo.jpg"]);
  });

  it("does not start a row drag from checkboxes or action buttons", async () => {
    stubListing({
      "": [{ name: "file1.txt", kind: "file", size: 10, hidden: false }],
    });
    const onInternalMove = vi.fn();
    renderBrowser({
      onInternalMove,
      onCopy: vi.fn(),
      multiSelect: true,
    });
    expect(await screen.findByText("file1.txt")).toBeInTheDocument();
    const setData = vi.fn();
    const dataTransfer = { setData, effectAllowed: "", types: [] };
    fireEvent.dragStart(screen.getByRole("button", { name: "Copy file1.txt" }), { dataTransfer });
    expect(setData).not.toHaveBeenCalled();
    fireEvent.dragStart(screen.getByLabelText("Select file1.txt"), { dataTransfer });
    expect(setData).not.toHaveBeenCalled();
  });

  it("moves files onto an ancestor breadcrumb segment", async () => {
    stubListing({
      "album/vacation": [
        { name: "beach.jpg", kind: "file", size: 50, hidden: false },
      ],
    });
    const onInternalMove = vi.fn();
    renderBrowser({ path: "album/vacation", onInternalMove, multiSelect: true });
    expect(await screen.findByText("beach.jpg")).toBeInTheDocument();
    const albumCrumb = screen.getByRole("button", { name: "album" });
    const dataTransfer = {
      types: ["application/x-luna-paths"],
      getData: vi.fn((type) => (
        type === "application/x-luna-paths" ? JSON.stringify(["album/vacation/beach.jpg"]) : ""
      )),
    };
    fireEvent.dragOver(albumCrumb, { dataTransfer });
    expect(albumCrumb.className).toMatch(/ring-accent/);
    fireEvent.drop(albumCrumb, { dataTransfer });
    await waitFor(() => {
      expect(onInternalMove).toHaveBeenCalledWith(["album/vacation/beach.jpg"], "album", undefined, undefined);
    });
  });

  it("moves files onto the current-folder breadcrumb segment, skipping items already inside", async () => {
    stubListing({
      "album": [
        { name: "a.txt", kind: "file", size: 10, hidden: false },
      ],
    });
    const onInternalMove = vi.fn();
    renderBrowser({ path: "album", onInternalMove, multiSelect: true });
    expect(await screen.findByText("a.txt")).toBeInTheDocument();
    // The last crumb is the folder being browsed — it must accept drops.
    const albumCrumb = screen.getByRole("button", { name: "album" });
    const dataTransfer = {
      types: ["application/x-luna-paths"],
      getData: vi.fn((type) => (
        type === "application/x-luna-paths"
          ? JSON.stringify(["album/a.txt", "other/b.txt"])
          : ""
      )),
    };
    fireEvent.dragOver(albumCrumb, { dataTransfer });
    expect(albumCrumb.className).toMatch(/ring-accent/);
    fireEvent.drop(albumCrumb, { dataTransfer });
    await waitFor(() => {
      // "album/a.txt" already lives in "album" — filtered as a no-op move.
      expect(onInternalMove).toHaveBeenCalledWith(["other/b.txt"], "album", undefined, undefined);
    });

    // A drop carrying only items already inside the folder calls nothing.
    const noOpTransfer = {
      types: ["application/x-luna-paths"],
      getData: vi.fn((type) => (
        type === "application/x-luna-paths" ? JSON.stringify(["album/a.txt"]) : ""
      )),
    };
    fireEvent.drop(albumCrumb, { dataTransfer: noOpTransfer });
    await act(async () => {});
    expect(onInternalMove).toHaveBeenCalledTimes(1);
  });

  it("moves files to the current path when dropped on the browser background", async () => {
    stubListing({
      "album": [
        { name: "a.txt", kind: "file", size: 10, hidden: false },
      ],
    });
    const onInternalMove = vi.fn();
    // No enableUploadDrop — internal drags must still land on the background.
    const { container } = renderBrowser({ path: "album", onInternalMove, multiSelect: true });
    expect(await screen.findByText("a.txt")).toBeInTheDocument();
    const browser = container.querySelector('[data-slot="file-browser"]');
    expect(browser).toBeTruthy();

    const dataTransfer = {
      types: ["application/x-luna-paths"],
      getData: vi.fn((type) => (
        type === "application/x-luna-paths"
          ? JSON.stringify(["album/a.txt", "other/b.txt"])
          : ""
      )),
    };
    fireEvent.dragOver(browser, { dataTransfer });
    fireEvent.drop(browser, { dataTransfer });
    await waitFor(() => {
      // "album/a.txt" already lives in "album" — filtered as a no-op move.
      expect(onInternalMove).toHaveBeenCalledWith(["other/b.txt"], "album", undefined, undefined);
    });
  });

  it("shows the 'Move into this folder' chip during drags from elsewhere and drops into the current folder", async () => {
    stubListing({
      "album": [
        { name: "a.txt", kind: "file", size: 10, hidden: false },
      ],
    });
    const onInternalMove = vi.fn();
    const { container } = renderBrowser({ path: "album", onInternalMove, multiSelect: true });
    expect(await screen.findByText("a.txt")).toBeInTheDocument();
    const browser = container.querySelector('[data-slot="file-browser"]');

    // No drag in flight — no chip.
    expect(screen.queryByRole("button", { name: /move them into this folder/i })).not.toBeInTheDocument();

    // A foreign drag (empty dragPathsRef — e.g. spring-loaded from another
    // drive) makes the chip appear on the first container dragover.
    const dataTransfer = {
      types: ["application/x-luna-paths"],
      getData: vi.fn((type) => (
        type === "application/x-luna-paths" ? JSON.stringify(["other/b.txt"]) : ""
      )),
    };
    fireEvent.dragOver(browser, { dataTransfer });
    const chip = await screen.findByRole("button", { name: /move them into this folder/i });
    fireEvent.dragOver(chip, { dataTransfer });
    fireEvent.drop(chip, { dataTransfer });
    await waitFor(() => {
      expect(onInternalMove).toHaveBeenCalledWith(["other/b.txt"], "album", undefined, undefined);
    });
  });

  it("hides the chip when the dragged items already live in this folder", async () => {
    stubListing({
      "album": [
        { name: "a.txt", kind: "file", size: 10, hidden: false },
      ],
    });
    const onInternalMove = vi.fn();
    renderBrowser({ path: "album", onInternalMove, multiSelect: true });
    const row = (await screen.findByText("a.txt")).closest("li");
    const store = {};
    const dataTransfer = {
      types: [],
      effectAllowed: "",
      setData: (type, value) => {
        store[type] = value;
        dataTransfer.types.push(type);
      },
      getData: (type) => store[type] || "",
    };
    fireEvent.dragStart(row, { dataTransfer });
    // a.txt's parent is "album" — the folder being browsed — no chip.
    expect(screen.queryByRole("button", { name: /move them into this folder/i })).not.toBeInTheDocument();
    fireEvent.dragEnd(row);
  });

  it("keeps the column header inert during drags — no highlight, no drop", async () => {
    stubListing({
      "album": [
        { name: "a.txt", kind: "file", size: 10, hidden: false },
      ],
    });
    const onInternalMove = vi.fn();
    const { container } = renderBrowser({ path: "album", onInternalMove, multiSelect: true });
    expect(await screen.findByText("a.txt")).toBeInTheDocument();
    const browser = container.querySelector('[data-slot="file-browser"]');
    const nameHeader = container.querySelector('[data-slot="file-browser-column-header"]');
    const dataTransfer = {
      types: ["application/x-luna-paths"],
      getData: vi.fn((type) => (
        type === "application/x-luna-paths" ? JSON.stringify(["other/b.txt"]) : ""
      )),
    };
    fireEvent.dragOver(browser, { dataTransfer });
    expect(container.querySelector(".ring-accent")).not.toBeInTheDocument();
    fireEvent.dragEnter(nameHeader, { dataTransfer });
    fireEvent.dragOver(nameHeader, { dataTransfer });
    expect(container.querySelector(".ring-accent")).not.toBeInTheDocument();
    fireEvent.drop(nameHeader, { dataTransfer });
    await act(async () => {});
    expect(onInternalMove).not.toHaveBeenCalled();
  });

  it("spring-loads into a folder row when a drag is held over it", async () => {
    stubListing({
      "": [
        { name: "docs", kind: "dir", size: 0, hidden: false },
        { name: "report.pdf", kind: "file", size: 50, hidden: false },
      ],
      docs: [{ name: "inner.txt", kind: "file", size: 5, hidden: false }],
    });
    const onInternalMove = vi.fn();
    renderBrowser({ onInternalMove, multiSelect: true });
    expect(await screen.findByText("docs")).toBeInTheDocument();
    const folderRow = document.querySelector('[data-file-path="docs"]');
    expect(folderRow).toBeTruthy();

    const dataTransfer = {
      types: ["application/x-luna-paths"],
      getData: vi.fn(() => ""),
    };
    fireEvent.dragOver(folderRow, { dataTransfer });
    // Hold past the ~800 ms spring-load delay — the browser navigates into
    // docs without performing a move (no drop happened). Real timers: the
    // listing fetch + react-query notify chain does not settle on a fake
    // clock.
    expect(await screen.findByText("inner.txt", {}, { timeout: 3000 })).toBeInTheDocument();
    expect(onInternalMove).not.toHaveBeenCalled();
  });

  it("does not spring-load when the drag leaves the folder before the delay", async () => {
    stubListing({
      "": [
        { name: "docs", kind: "dir", size: 0, hidden: false },
        { name: "report.pdf", kind: "file", size: 50, hidden: false },
      ],
      docs: [{ name: "inner.txt", kind: "file", size: 5, hidden: false }],
    });
    renderBrowser({ onInternalMove: vi.fn(), multiSelect: true });
    expect(await screen.findByText("docs")).toBeInTheDocument();
    const folderRow = document.querySelector('[data-file-path="docs"]');

    const dataTransfer = {
      types: ["application/x-luna-paths"],
      getData: vi.fn(() => ""),
    };
    // The spring-load timer is made by dragOver, so freeze timers first and
    // step past its delay by hand.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.dragOver(folderRow, { dataTransfer });
      fireEvent.dragLeave(folderRow, { dataTransfer, relatedTarget: document.body });
      // Past the spring-load delay — leaving first must have cancelled it.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
    } finally {
      vi.useRealTimers();
    }
    // Still at drive root — no navigation happened.
    expect(screen.getByText("docs")).toBeInTheDocument();
    expect(screen.queryByText("inner.txt")).not.toBeInTheDocument();
  });

  it("still drops into a folder on a quick drop without navigating", async () => {
    stubListing({
      "": [
        { name: "docs", kind: "dir", size: 0, hidden: false },
        { name: "report.pdf", kind: "file", size: 50, hidden: false },
      ],
      docs: [{ name: "inner.txt", kind: "file", size: 5, hidden: false }],
    });
    const onInternalMove = vi.fn();
    renderBrowser({ onInternalMove, multiSelect: true });
    expect(await screen.findByText("docs")).toBeInTheDocument();
    const folderRow = document.querySelector('[data-file-path="docs"]');

    const dataTransfer = {
      types: ["application/x-luna-paths"],
      getData: vi.fn((type) => (
        type === "application/x-luna-paths" ? JSON.stringify(["report.pdf"]) : ""
      )),
    };
    // Drag over and drop immediately — well under the spring-load delay.
    fireEvent.dragOver(folderRow, { dataTransfer });
    fireEvent.drop(folderRow, { dataTransfer });
    await waitFor(() => {
      expect(onInternalMove).toHaveBeenCalledWith(["report.pdf"], "docs", undefined, undefined);
    });
    // A quick drop moves into the folder but does not navigate into it.
    expect(screen.getByText("docs")).toBeInTheDocument();
    expect(screen.queryByText("inner.txt")).not.toBeInTheDocument();
  });

  it("spring-loads to an ancestor breadcrumb segment when a drag is held over it", async () => {
    stubListing({
      "album/vacation": [
        { name: "beach.jpg", kind: "file", size: 50, hidden: false },
      ],
      album: [{ name: "photo.jpg", kind: "file", size: 10, hidden: false }],
    });
    renderBrowser({
      initialPath: "album/vacation",
      onInternalMove: vi.fn(),
      multiSelect: true,
    });
    expect(await screen.findByText("beach.jpg")).toBeInTheDocument();
    const albumCrumb = screen.getByRole("button", { name: "album" });
    const dataTransfer = {
      types: ["application/x-luna-paths"],
      getData: vi.fn(() => ""),
    };
    fireEvent.dragOver(albumCrumb, { dataTransfer });
    expect(await screen.findByText("photo.jpg", {}, { timeout: 3000 })).toBeInTheDocument();
  });

  it("spring-loads via router navigation when linkNavigation is on", async () => {
    stubListing({
      "": [{ name: "docs", kind: "dir", size: 0, hidden: false }],
      docs: [{ name: "inner.txt", kind: "file", size: 5, hidden: false }],
    });
    const onInternalMove = vi.fn();
    function Harness() {
      const [searchParams] = useSearchParams();
      return (
        <>
          <output data-testid="path-echo">{searchParams.get("path") || "root"}</output>
          <FileBrowser
            driveId="d1"
            driveLabel="Photos"
            path={searchParams.get("path") || ""}
            linkNavigation
            multiSelect
            onInternalMove={onInternalMove}
          />
        </>
      );
    }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <Harness />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByText("docs")).toBeInTheDocument();
    const folderRow = document.querySelector('[data-file-path="docs"]');
    expect(folderRow).toBeTruthy();

    const dataTransfer = {
      types: ["application/x-luna-paths"],
      getData: vi.fn(() => ""),
    };
    fireEvent.dragOver(folderRow, { dataTransfer });
    // The router URL carries the new folder, same as a normal link click.
    await waitFor(
      () => expect(screen.getByTestId("path-echo")).toHaveTextContent("docs"),
      { timeout: 3000 },
    );
    expect(await screen.findByText("inner.txt")).toBeInTheDocument();
    expect(onInternalMove).not.toHaveBeenCalled();
  });

  it("in trash shows pre-trash names and crumb labels", async () => {
    stubListing({
      ".luna-trash": [
        {
          name: "171-photo.jpg",
          original_name: "photo.jpg",
          original_path: "photo.jpg",
          kind: "file",
          size: 12,
          modified: 0,
          hidden: false,
        },
      ],
    });
    renderBrowser({
      path: ".luna-trash",
      segmentLabel: (segment, i) => (i === 0 ? "Trash" : segment),
      multiSelect: false,
      linkNavigation: true,
    });
    expect(await screen.findByText("photo.jpg")).toBeInTheDocument();
    expect(screen.queryByText("171-photo.jpg")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Trash" })).toHaveAttribute(
      "href",
      "/files/d1?path=.luna-trash",
    );
    // Up one folder returns to the drive root.
    expect(screen.getByRole("link", { name: "Up one folder" })).toHaveAttribute(
      "href",
      "/files/d1",
    );
  });

  it("in trash keeps multi-select and renders the caller's row actions", async () => {
    const onRestore = vi.fn();
    const onPurge = vi.fn();
    stubListing({
      ".luna-trash": [
        {
          name: "171-photo.jpg",
          original_name: "photo.jpg",
          original_path: "photo.jpg",
          kind: "file",
          size: 12,
          modified: 0,
          hidden: false,
        },
      ],
    });
    renderBrowser({
      path: ".luna-trash",
      multiSelect: true,
      renderRowActions: (ctx) => (
        <>
          <button type="button" onClick={() => onRestore(ctx)}>
            {`Restore ${ctx.displayName}`}
          </button>
          <button type="button" onClick={() => onPurge(ctx)}>
            {`Delete ${ctx.displayName} permanently`}
          </button>
        </>
      ),
    });
    expect(await screen.findByText("photo.jpg")).toBeInTheDocument();
    // Trash rows select like any folder's — row and select-all checkboxes.
    fireEvent.click(screen.getByLabelText("Select photo.jpg"));
    expect(await screen.findByText("1 selected")).toBeInTheDocument();
    expect(screen.getByLabelText("Select all in this folder")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Restore photo.jpg" }));
    expect(onRestore).toHaveBeenCalledWith(
      expect.objectContaining({
        fullPath: ".luna-trash/171-photo.jpg",
        displayName: "photo.jpg",
        entry: expect.objectContaining({ name: "171-photo.jpg" }),
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Delete photo.jpg permanently" }));
    expect(onPurge).toHaveBeenCalledWith(
      expect.objectContaining({ fullPath: ".luna-trash/171-photo.jpg" }),
    );
  });

  it("hands row contexts to renderSelectionActions", async () => {
    const onAct = vi.fn();
    stubListing({
      "": [{ name: "a.txt", kind: "file", size: 1, hidden: false }],
    });
    renderBrowser({
      multiSelect: true,
      renderSelectionActions: (paths, rows) => (
        <button type="button" onClick={() => onAct(rows)}>
          Act on them
        </button>
      ),
    });
    fireEvent.click(await screen.findByLabelText("Select a.txt"));
    fireEvent.click(screen.getByRole("button", { name: "Act on them" }));
    expect(onAct).toHaveBeenCalledWith([
      expect.objectContaining({ fullPath: "a.txt", displayName: "a.txt" }),
    ]);
  });

  it("in trash drags and drops like a folder but keeps session-backed files closed", async () => {
    const onOpenFile = vi.fn();
    const onInternalMove = vi.fn();
    stubListing({
      ".luna-trash": [
        {
          name: "171-docs",
          original_name: "docs",
          original_path: "docs",
          kind: "dir",
          size: 0,
          modified: 0,
          hidden: false,
        },
        {
          name: "171-doc.docx",
          original_name: "doc.docx",
          original_path: "doc.docx",
          kind: "file",
          size: 12,
          modified: 0,
          hidden: false,
        },
        {
          name: "171-note.txt",
          original_name: "note.txt",
          original_path: "note.txt",
          kind: "file",
          size: 12,
          modified: 0,
          hidden: false,
        },
      ],
    });
    renderBrowser({
      path: ".luna-trash",
      onOpenFile,
      onInternalMove,
      multiSelect: true,
    });
    expect(await screen.findByText("doc.docx")).toBeInTheDocument();
    // Office files need an edit session trash can't provide — not openable.
    expect(screen.queryByRole("button", { name: "doc.docx" })).not.toBeInTheDocument();
    // Text files still preview read-only.
    fireEvent.click(screen.getByRole("button", { name: "note.txt" }));
    expect(onOpenFile).toHaveBeenCalledWith(
      expect.objectContaining({ fullPath: ".luna-trash/171-note.txt" }),
    );
    // Rows drag like a normal folder — the payload carries the trash paths.
    const noteRow = document.querySelector('[data-file-path=".luna-trash/171-note.txt"]');
    expect(noteRow?.getAttribute("draggable")).toBe("true");
    const setData = vi.fn();
    fireEvent.dragStart(noteRow, { dataTransfer: { setData, effectAllowed: "", types: [] } });
    expect(setData).toHaveBeenCalledWith(
      "application/x-luna-paths",
      JSON.stringify([".luna-trash/171-note.txt"]),
    );
    // Folder rows accept drops exactly like a normal folder — the jobs
    // backend decides whether the destination is allowed.
    const dirRow = document.querySelector('[data-file-path=".luna-trash/171-docs"]');
    const dataTransfer = {
      types: ["application/x-luna-paths"],
      getData: vi.fn((type) => (type === "application/x-luna-paths" ? JSON.stringify(["other/x.txt"]) : "")),
    };
    fireEvent.dragOver(dirRow, { dataTransfer });
    fireEvent.drop(dirRow, { dataTransfer });
    await act(async () => {});
    expect(onInternalMove).toHaveBeenCalledWith(
      ["other/x.txt"],
      ".luna-trash/171-docs",
      undefined,
      undefined,
    );
  });

  it("floors breadcrumbs and Up at a member grant path", async () => {
    stubListing({
      "docs/reports": [{ name: "q1.txt", kind: "file", size: 10, hidden: false }],
    });
    renderBrowser({
      path: "docs/reports",
      pathFloor: "docs",
      linkNavigation: true,
      multiSelect: false,
    });
    expect(await screen.findByText("q1.txt")).toBeInTheDocument();
    // The grant is the root crumb — no drive-root or ancestor links exist.
    expect(screen.queryByRole("link", { name: "Photos" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "docs" }))
      .toHaveAttribute("href", "/files/d1?path=docs");
    expect(screen.getByRole("link", { name: "reports" }))
      .toHaveAttribute("href", "/files/d1?path=docs%2Freports");
    expect(screen.getByRole("link", { name: /Up one folder/i }))
      .toHaveAttribute("href", "/files/d1?path=docs");
  });

  it("stops Up and ancestor drops at the grant floor", async () => {
    stubListing({
      docs: [{ name: "q1.txt", kind: "file", size: 10, hidden: false }],
    });
    const onInternalMove = vi.fn();
    renderBrowser({
      path: "docs",
      pathFloor: "docs",
      linkNavigation: true,
      onInternalMove,
      multiSelect: false,
    });
    expect(await screen.findByText("q1.txt")).toBeInTheDocument();
    // At the floor there is no Up and no crumb above the grant.
    expect(screen.queryByRole("link", { name: /Up one folder/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Photos" })).not.toBeInTheDocument();
    const floorCrumb = screen.getByRole("link", { name: "docs" });
    expect(floorCrumb).toHaveAttribute("href", "/files/d1?path=docs");
    // The floor crumb still accepts drops into itself.
    const dataTransfer = {
      types: ["application/x-luna-paths"],
      getData: vi.fn((type) => (
        type === "application/x-luna-paths" ? JSON.stringify(["other/b.txt"]) : ""
      )),
    };
    fireEvent.dragOver(floorCrumb, { dataTransfer });
    fireEvent.drop(floorCrumb, { dataTransfer });
    await waitFor(() => {
      expect(onInternalMove).toHaveBeenCalledWith(["other/b.txt"], "docs", undefined, undefined);
    });
  });

  it("maps a one-entry file listing back onto the browsed path", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const u = String(url);
      try {
        const parsed = new URL(u, "http://luna.test");
        const p = parsed.searchParams.get("path") || "";
        if (parsed.pathname.endsWith("/files/stat")) {
          return new Response(JSON.stringify(
            p === "docs/report.txt"
              ? { name: "report.txt", kind: "file", size: 10 }
              : { name: "folder", kind: "dir" },
          ), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (parsed.pathname.includes("/files")) {
          return new Response(JSON.stringify(
            p === "docs/report.txt"
              ? [{ name: "report.txt", kind: "file", size: 10, hidden: false }]
              : [],
          ), { status: 200, headers: { "Content-Type": "application/json" } });
        }
      } catch {
        // fall through
      }
      return new Response("{}", { status: 500 });
    }));
    const onOpenFile = vi.fn();
    renderBrowser({
      path: "docs/report.txt",
      pathFloor: "docs/report.txt",
      onOpenFile,
      multiSelect: false,
    });
    // The row is the browsed file itself — not a doubled joinPath.
    await waitFor(() => {
      expect(document.querySelector('[data-file-path="docs/report.txt"]')).toBeTruthy();
    });
    const row = /** @type {HTMLElement} */ (document.querySelector('[data-file-path="docs/report.txt"]'));
    fireEvent.click(within(row).getByRole("button", { name: "report.txt" }));
    expect(onOpenFile).toHaveBeenCalledWith(
      expect.objectContaining({ fullPath: "docs/report.txt", path: "docs/report.txt" }),
    );
  });

  it("shows the caller's notice instead of an error on a 403 listing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      JSON.stringify({ error: "You don't have permission to open this." }),
      { status: 403, headers: { "Content-Type": "application/json" } },
    )));
    renderBrowser({
      multiSelect: false,
      forbiddenState: <p>Shared items only</p>,
    });
    expect(await screen.findByText("Shared items only")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("does not show a permission error for a drive that is already gone", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      JSON.stringify({ error: "You don't have permission to open this." }),
      { status: 403, headers: { "Content-Type": "application/json" } },
    )));
    renderBrowser({ multiSelect: false, driveGone: true });
    expect(await screen.findByRole("alert")).toHaveTextContent(/unplug it/i);
    expect(screen.queryByText(/permission/i)).not.toBeInTheDocument();
  });

  it("keeps the plain-language error when a non-403 listing fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      JSON.stringify({ error: "Luna couldn't open this folder. Try again." }),
      { status: 500, headers: { "Content-Type": "application/json" } },
    )));
    renderBrowser({
      multiSelect: false,
      forbiddenState: <p>Shared items only</p>,
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("couldn't open this folder");
    expect(screen.queryByText("Shared items only")).not.toBeInTheDocument();
  });
});

describe("FileBrowser folder chrome auto-split", () => {
  /** @type {ResizeObserverCallback[]} */
  let observers = [];
  /** @type {{ clientWidth: number, scrollWidth: number }} */
  let defaultContainer;
  /** @type {{ clientWidth: number, scrollWidth: number }} */
  let defaultProbe;

  beforeEach(() => {
    observers = [];
    defaultContainer = { clientWidth: 900, scrollWidth: 900 };
    defaultProbe = { clientWidth: 200, scrollWidth: 200 };

    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get() {
        if (this.getAttribute?.("data-slot")?.startsWith("file-browser-folder-chrome")) {
          return defaultContainer.clientWidth;
        }
        if (this.parentElement?.getAttribute?.("aria-hidden") === "true") {
          return defaultProbe.clientWidth;
        }
        return 800;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
      configurable: true,
      get() {
        if (this.parentElement?.getAttribute?.("aria-hidden") === "true") {
          return defaultProbe.scrollWidth;
        }
        if (this.getAttribute?.("data-slot")?.startsWith("file-browser-folder-chrome")) {
          return defaultContainer.scrollWidth;
        }
        return 800;
      },
    });

    globalThis.ResizeObserver = class {
      /** @param {ResizeObserverCallback} cb */
      constructor(cb) {
        observers.push(cb);
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    // @ts-expect-error cleanup test polyfill
    delete HTMLElement.prototype.clientWidth;
    // @ts-expect-error cleanup test polyfill
    delete HTMLElement.prototype.scrollWidth;
  });

  it("keeps New/Upload in the current-folder card when they fit", async () => {
    stubListing({ "": [] });
    defaultContainer = { clientWidth: 900, scrollWidth: 900 };
    defaultProbe = { clientWidth: 200, scrollWidth: 200 };

    const { container } = renderBrowser({
      multiSelect: false,
      enableUploadDrop: true,
      onUploadFiles: vi.fn(),
      folderActions: <button type="button">New</button>,
    });

    await screen.findByRole("button", { name: "New" }, { timeout: 15_000 });

    // Let the component's own first measure (a 50ms timer) and a resize both
    // happen; the layout then settles on its own, however slow the machine is.
    await act(async () => {
      observers.forEach((cb) => cb([], /** @type {ResizeObserver} */ ({})));
    });

    await waitFor(
      () => expect(container.querySelector("[data-slot=file-browser-folder-chrome-combined]")).toBeTruthy(),
      { timeout: 15_000 },
    );
    // Give a (wrong) late split a chance to show up before declaring it absent.
    await new Promise((r) => setTimeout(r, 80));
    expect(container.querySelector("[data-slot=file-browser-folder-chrome-split]")).toBeNull();
    expect(screen.queryByRole("toolbar", { name: "Folder actions" })).not.toBeInTheDocument();
  });

  it("moves New/Upload into a toolbar below the card when they do not fit", async () => {
    stubListing({ "": [] });
    defaultContainer = { clientWidth: 280, scrollWidth: 280 };
    defaultProbe = { clientWidth: 500, scrollWidth: 500 };

    const { container } = renderBrowser({
      multiSelect: false,
      enableUploadDrop: true,
      onUploadFiles: vi.fn(),
      folderActions: <button type="button">New</button>,
    });

    await screen.findByRole("button", { name: "New" }, { timeout: 15_000 });

    // Let the component's own first measure (a 50ms timer) and a resize both
    // happen; the layout then settles on its own, however slow the machine is.
    await act(async () => {
      observers.forEach((cb) => cb([], /** @type {ResizeObserver} */ ({})));
    });

    await waitFor(
      () => expect(container.querySelector("[data-slot=file-browser-folder-chrome-split]")).toBeTruthy(),
      { timeout: 15_000 },
    );
    expect(container.querySelector("[data-slot=file-browser-folder-chrome-combined]")).toBeNull();
    const toolbar = screen.getByRole("toolbar", { name: "Folder actions" });
    expect(toolbar).toContainElement(screen.getByRole("button", { name: "New" }));
    expect(toolbar).toContainElement(screen.getByRole("button", { name: /Upload/i }));
  });

  it("clips the measure probe so it cannot widen page scroll", async () => {
    stubListing({ "": [] });
    const { container } = renderBrowser({
      multiSelect: false,
      enableUploadDrop: true,
      onUploadFiles: vi.fn(),
      folderActions: <button type="button">New</button>,
    });
    expect(await screen.findByRole("button", { name: "New" })).toBeInTheDocument();
    const probe = container.querySelector("[data-slot=file-browser-folder-chrome-probe]");
    expect(probe).toBeTruthy();
    expect(probe?.className).toMatch(/\bw-0\b/);
    expect(probe?.className).toMatch(/overflow-hidden/);
    expect(
      container.querySelector("[data-slot=file-browser-folder-chrome-combined]")?.className,
    ).not.toMatch(/overflow-x-hidden|overflow-hidden/);
  });
});

describe("FileBrowser inline states", () => {
  it("rides the shared card height glide, so the listing resizes smoothly", async () => {
    stubListing({ "": [{ name: "alpha.txt", kind: "file" }] });
    const { container } = renderBrowser({ multiSelect: false });
    expect(await screen.findByText("alpha.txt")).toBeInTheDocument();
    const header = /** @type {HTMLElement} */ (container.querySelector('[data-slot="file-browser-column-header"]'));
    // The animated Card path: a card-clip wraps the card surface so a folder
    // change springs the listing height instead of snapping.
    const clip = /** @type {HTMLElement | null} */ (header.closest('[data-slot="card-clip"]'));
    expect(clip).toBeTruthy();
    expect(clip).toHaveClass("overflow-hidden");
    expect(clip?.querySelector('[data-slot="card"]')?.contains(header)).toBe(true);
  });

  it("renders the empty state inside the list card, not a card of its own", async () => {
    stubListing({ "": [] });
    renderBrowser({ multiSelect: false });
    const title = await screen.findByText("There's nothing here.");
    const empty = /** @type {HTMLElement} */ (title.closest("[data-slot=empty-state]"));
    const card = /** @type {HTMLElement} */ (empty).closest("[data-slot=card]");
    expect(card).toBeTruthy();
    // The empty state is the list card's own body — not a sibling card.
    expect(card).not.toBe(empty);
  });

  it("renders both the trash row and the empty state inside the list card on an empty drive", async () => {
    stubListing({ "": [] });
    renderBrowser({
      multiSelect: false,
      linkNavigation: true,
      trashHref: "/files/d1?view=trash",
    });
    expect(await screen.findByRole("link", { name: "Trash" })).toBeInTheDocument();
    const title = await screen.findByText("There's nothing here.");
    const empty = /** @type {HTMLElement} */ (title.closest("[data-slot=empty-state]"));
    const card = /** @type {HTMLElement} */ (empty).closest("[data-slot=card]");
    expect(card).toBeTruthy();
    expect(card).not.toBe(empty);
  });
});

describe("FileBrowser sorting and filtering", () => {
  afterEach(() => {
    window.localStorage.removeItem("luna.files.sort");
  });

  function rowPaths() {
    return [...document.querySelectorAll("[data-file-path]")]
      .map((row) => row.getAttribute("data-file-path"));
  }

  async function pickSort(label) {
    const trigger = screen.getByRole("button", { name: "Sort files" });
    // The dropdown unmounts its menu ~160ms after close; clicking an option in
    // a still-closing menu races the unmount, so settle it fully first.
    if (trigger.getAttribute("aria-expanded") === "true") {
      fireEvent.keyDown(trigger, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("listbox")).not.toBeInTheDocument());
    }
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("option", { name: label }));
    await waitFor(() => expect(screen.queryByRole("listbox")).not.toBeInTheDocument());
  }

  it("shows view controls instead of column labels", async () => {
    stubListing({
      "": [{ name: "a.txt", kind: "file", size: 10, hidden: false }],
    });
    renderBrowser({ multiSelect: true });
    await screen.findByText("a.txt");
    expect(screen.queryByText("Size")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Find in this folder")).toBeInTheDocument();
    expect(screen.getByRole("radiogroup", { name: "Show" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sort files" })).toBeInTheDocument();
  });

  it("clips the sort menu horizontally so hover slides cannot scroll it", async () => {
    stubListing({
      "": [{ name: "a.txt", kind: "file", size: 10, hidden: false }],
    });
    renderBrowser({ multiSelect: true });
    await screen.findByText("a.txt");
    fireEvent.click(screen.getByRole("button", { name: "Sort files" }));
    const menu = await screen.findByRole("listbox");
    expect(menu.className).toMatch(/overflow-x-hidden/);
  });

  it("sorts rows by name, size, and date with folders on top", async () => {
    stubListing({
      "": [
        { name: "z.txt", kind: "file", size: 100, modified: 100, hidden: false },
        { name: "a.txt", kind: "file", size: 10, modified: 300, hidden: false },
        { name: "top", kind: "dir", size: 0, modified: 200, hidden: false },
        { name: "m.txt", kind: "file", size: 500, modified: 200, hidden: false },
      ],
    });
    renderBrowser({ multiSelect: true });
    await screen.findByText("a.txt");
    // Default: Name A–Z, folders first.
    expect(rowPaths()).toEqual(["top", "a.txt", "m.txt", "z.txt"]);

    await pickSort("Name Z–A");
    expect(rowPaths()).toEqual(["top", "z.txt", "m.txt", "a.txt"]);

    await pickSort("Largest first");
    expect(rowPaths()).toEqual(["top", "m.txt", "z.txt", "a.txt"]);

    await pickSort("Newest first");
    expect(rowPaths()).toEqual(["top", "a.txt", "m.txt", "z.txt"]);
  });

  it("sorts files by extension for the File type option", async () => {
    stubListing({
      "": [
        { name: "b.png", kind: "file", size: 1, hidden: false },
        { name: "a.jpg", kind: "file", size: 1, hidden: false },
        { name: "c.png", kind: "file", size: 1, hidden: false },
      ],
    });
    renderBrowser({ multiSelect: true });
    await screen.findByText("a.jpg");
    await pickSort("File type");
    expect(rowPaths()).toEqual(["a.jpg", "b.png", "c.png"]);
  });

  it("remembers the chosen sort across mounts", async () => {
    stubListing({
      "": [
        { name: "a.txt", kind: "file", size: 10, hidden: false },
        { name: "z.txt", kind: "file", size: 10, hidden: false },
      ],
    });
    const first = renderBrowser({ multiSelect: true });
    await screen.findByText("a.txt");
    await pickSort("Name Z–A");
    expect(rowPaths()).toEqual(["z.txt", "a.txt"]);
    first.unmount();

    renderBrowser({ multiSelect: true });
    await screen.findByText("a.txt");
    expect(rowPaths()).toEqual(["z.txt", "a.txt"]);
  });

  it("filters rows by name, shows a count, and clears", async () => {
    stubListing({
      "": [
        { name: "beach.jpg", kind: "file", size: 10, hidden: false },
        { name: "notes.txt", kind: "file", size: 10, hidden: false },
        { name: "album", kind: "dir", size: 0, hidden: false },
      ],
    });
    renderBrowser({ multiSelect: true });
    const input = await screen.findByLabelText("Find in this folder");
    // The clear button holds its slot (so the bar never changes height) but
    // stays hidden and out of reach until there's text.
    const clear = screen.getByLabelText("Clear the folder filter");
    expect(clear.parentElement).toHaveClass("opacity-0");
    expect(screen.queryByRole("button", { name: "Clear the folder filter" })).toBeNull();
    fireEvent.change(input, { target: { value: "bea" } });
    expect(clear.parentElement).not.toHaveClass("opacity-0");

    expect(screen.getByText("beach.jpg")).toBeInTheDocument();
    expect(screen.queryByText("notes.txt")).not.toBeInTheDocument();
    expect(screen.queryByText("album")).not.toBeInTheDocument();
    expect(screen.getByText("1 of 3")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Clear the folder filter" }));
    expect(screen.getByText("notes.txt")).toBeInTheDocument();
    expect(screen.queryByText("1 of 3")).not.toBeInTheDocument();
    expect(clear.parentElement).toHaveClass("opacity-0");
  });

  it("filters by kind with the All / Folders / Files control", async () => {
    stubListing({
      "": [
        { name: "album", kind: "dir", size: 0, hidden: false },
        { name: "beach.jpg", kind: "file", size: 10, hidden: false },
      ],
    });
    renderBrowser({ multiSelect: true });
    await screen.findByText("beach.jpg");

    fireEvent.click(screen.getByRole("radio", { name: "Folders" }));
    expect(screen.queryByText("beach.jpg")).not.toBeInTheDocument();
    expect(screen.getByText("album")).toBeInTheDocument();
    expect(screen.getByText("1 of 2")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "Files" }));
    expect(screen.getByText("beach.jpg")).toBeInTheDocument();
    expect(screen.queryByText("album")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "All" }));
    expect(screen.getByText("album")).toBeInTheDocument();
    expect(screen.getByText("beach.jpg")).toBeInTheDocument();
  });

  it("shows a filtered-empty state and Show everything restores the list", async () => {
    stubListing({
      "": [{ name: "beach.jpg", kind: "file", size: 10, hidden: false }],
    });
    renderBrowser({ multiSelect: true });
    const input = await screen.findByLabelText("Find in this folder");
    fireEvent.change(input, { target: { value: "zzz" } });

    expect(await screen.findByText('Nothing matches "zzz" in this folder')).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show everything" }));
    expect(screen.getByText("beach.jpg")).toBeInTheDocument();
  });

  it("shows a kind-filter empty state", async () => {
    stubListing({
      "": [{ name: "beach.jpg", kind: "file", size: 10, hidden: false }],
    });
    renderBrowser({ multiSelect: true });
    await screen.findByText("beach.jpg");
    fireEvent.click(screen.getByRole("radio", { name: "Folders" }));
    expect(await screen.findByText("No folders in this folder")).toBeInTheDocument();
  });

  it("clears the name filter when navigating into another folder", async () => {
    stubListing({
      "": [
        { name: "sub", kind: "dir", size: 0, hidden: false },
        { name: "aaa.txt", kind: "file", size: 10, hidden: false },
      ],
      sub: [{ name: "inner.txt", kind: "file", size: 5, hidden: false }],
    });
    renderBrowser({ multiSelect: true });
    const input = await screen.findByLabelText("Find in this folder");
    // "s" keeps the "sub" row visible while hiding aaa.txt.
    fireEvent.change(input, { target: { value: "s" } });
    expect(screen.queryByText("aaa.txt")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "sub" }));
    expect(await screen.findByText("inner.txt")).toBeInTheDocument();
    expect(screen.getByLabelText("Find in this folder")).toHaveValue("");
    expect(screen.getByText("inner.txt")).toBeInTheDocument();
  });

  it("select-all covers only the filtered rows", async () => {
    stubListing({
      "": [
        { name: "a.txt", kind: "file", size: 10, hidden: false },
        { name: "b.txt", kind: "file", size: 10, hidden: false },
      ],
    });
    renderBrowser({ multiSelect: true });
    const input = await screen.findByLabelText("Find in this folder");
    fireEvent.change(input, { target: { value: "a" } });

    fireEvent.click(screen.getByLabelText("Select all in this folder"));
    expect(await screen.findByText("1 selected")).toBeInTheDocument();
    expect(screen.getByLabelText("Select a.txt")).toBeChecked();
  });

  it("keeps local name matches and adds content matches from the server", async () => {
    stubListing({
      "": [
        { name: "plumbing.txt", kind: "file", size: 10, hidden: false },
        { name: "notes.txt", kind: "file", size: 10, hidden: false },
        { name: "beach.jpg", kind: "file", size: 10, hidden: false },
      ],
    }, (url) => ({
      hits: url.searchParams.get("q") === "plumb"
        ? [{
          drive_id: "d1", path: "notes.txt", parent: "", name: "notes.txt",
          kind: "file", size: 10, modified: 0, match: "content",
        }]
        : [],
    }));
    renderBrowser({ multiSelect: true });
    const input = await screen.findByLabelText("Find in this folder");
    fireEvent.change(input, { target: { value: "plumb" } });
    expect(screen.getByText("plumbing.txt")).toBeInTheDocument();
    expect(await screen.findByText("notes.txt")).toBeInTheDocument();
    expect(screen.queryByText("beach.jpg")).not.toBeInTheDocument();
    expect(screen.getByText("2 of 3")).toBeInTheDocument();
  });

  it("shows a child folder when a file inside it matches, without listing the file", async () => {
    stubListing({
      "": [
        { name: "album", kind: "dir", size: 0, hidden: false },
        { name: "beach.jpg", kind: "file", size: 10, hidden: false },
      ],
      album: [{ name: "hidden-beach.jpg", kind: "file", size: 10, hidden: false }],
    }, (url) => ({
      hits: url.searchParams.get("q") === "harbor"
        ? [{
          drive_id: "d1", path: "album", parent: "", name: "album",
          kind: "dir", size: 0, modified: 0, match: "content",
        }]
        : [],
    }));
    renderBrowser({ multiSelect: true });
    const input = await screen.findByLabelText("Find in this folder");
    fireEvent.change(input, { target: { value: "harbor" } });
    expect(await screen.findByText("album")).toBeInTheDocument();
    expect(screen.queryByText("beach.jpg")).not.toBeInTheDocument();
    expect(screen.queryByText("hidden-beach.jpg")).not.toBeInTheDocument();
    expect(screen.getByText("1 of 2")).toBeInTheDocument();
  });

  it("opens a properties modal with details instead of inline columns", async () => {
    const modified = 1700000000;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => {
        const parsed = new URL(String(url), "http://luna.test");
        if (parsed.pathname.endsWith("/files/stat")) {
          return new Response(
            JSON.stringify({
              name: "old.txt",
              kind: "file",
              size: 1234,
              modified,
              created: modified - 100,
              hidden: false,
              writable: true,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (parsed.pathname.includes("/files")) {
          const path = parsed.searchParams.get("path") || "";
          const listing = {
            "": [{ name: "old.txt", kind: "file", size: 1234, modified, hidden: false }],
          };
          return new Response(JSON.stringify(listing[path] || []), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("{}", { status: 500 });
      }),
    );
    renderBrowser({ multiSelect: true });
    await screen.findByText("old.txt");
    // Details moved out of the row into the dedicated modal.
    expect(screen.queryByText("1.2 KB")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Properties for old.txt/i }));
    const dialog = await screen.findByRole("dialog");
    // Headline stat: human size up top, exact bytes underneath.
    expect(await within(dialog).findByText("Size")).toBeInTheDocument();
    expect(within(dialog).getByText("1.2 KB")).toBeInTheDocument();
    expect(within(dialog).getByText("1,234 bytes")).toBeInTheDocument();
    // Type appears in the hero pill and the Details row.
    expect(within(dialog).getAllByText("Text file (.txt)").length).toBeGreaterThan(0);
    expect(within(dialog).getByText("Details")).toBeInTheDocument();
    expect(within(dialog).getByText("Activity")).toBeInTheDocument();
    expect(within(dialog).getByText("Last changed")).toBeInTheDocument();
    // Access is a status pill now, not a table row.
    expect(within(dialog).getByText("View and change")).toBeInTheDocument();
  });

  it("shows a folder's recursive totals in the properties modal", async () => {
    const modified = 1700000000;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => {
        const parsed = new URL(String(url), "http://luna.test");
        if (parsed.pathname.endsWith("/files/stat")) {
          return new Response(
            JSON.stringify({
              name: "album",
              kind: "dir",
              size: 4096,
              modified,
              hidden: false,
              writable: false,
              children: { dirs: 1, files: 2, other: 0 },
              totals: { bytes: 12500, dirs: 3, files: 8, other: 1, complete: true },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (parsed.pathname.includes("/files")) {
          const path = parsed.searchParams.get("path") || "";
          const listing = {
            "": [{ name: "album", kind: "dir", size: 0, modified, hidden: false }],
          };
          return new Response(JSON.stringify(listing[path] || []), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("{}", { status: 500 });
      }),
    );
    renderBrowser({ multiSelect: true });
    await screen.findByText("album");
    fireEvent.click(screen.getByRole("button", { name: /Properties for album/i }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("Total size")).toBeInTheDocument();
    expect(within(dialog).getByText("12.5 KB")).toBeInTheDocument();
    expect(within(dialog).getByText("12,500 bytes altogether")).toBeInTheDocument();
    expect(within(dialog).getByText("3")).toBeInTheDocument();
    expect(within(dialog).getByText("8")).toBeInTheDocument();
    expect(within(dialog).getByText("files")).toBeInTheDocument();
    expect(within(dialog).getByText("folders")).toBeInTheDocument();
    expect(within(dialog).getByText("View only")).toBeInTheDocument();
  });

  it("marks an unfinished folder count as a lower bound, not a failure", async () => {
    const modified = 1700000000;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => {
        const parsed = new URL(String(url), "http://luna.test");
        if (parsed.pathname.endsWith("/files/stat")) {
          return new Response(
            JSON.stringify({
              name: "big",
              kind: "dir",
              size: 4096,
              modified,
              hidden: false,
              writable: true,
              children: { dirs: 1, files: 2, other: 0 },
              totals: { bytes: 12500, dirs: 3, files: 8, other: 0, complete: false },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (parsed.pathname.includes("/files")) {
          const path = parsed.searchParams.get("path") || "";
          const listing = {
            "": [{ name: "big", kind: "dir", size: 0, modified, hidden: false }],
          };
          return new Response(JSON.stringify(listing[path] || []), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("{}", { status: 500 });
      }),
    );
    renderBrowser({ multiSelect: true });
    await screen.findByText("big");
    fireEvent.click(screen.getByRole("button", { name: /Properties for big/i }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("≥ 12.5 KB")).toBeInTheDocument();
    expect(
      within(dialog).getByText(/At least 12,500 bytes/),
    ).toBeInTheDocument();
    expect(within(dialog).getByText("8+")).toBeInTheDocument();
    // Never claims the folder was too big to count.
    expect(within(dialog).queryByText(/too (much|large|big)/)).not.toBeInTheDocument();
  });

  it("shows the view controls in picker mode without the select-all checkbox", async () => {
    stubListing({
      "": [
        { name: "album", kind: "dir", size: 0, hidden: false },
        { name: "note.txt", kind: "file", size: 10, hidden: false },
      ],
    });
    renderBrowser({ pickerMode: "folder", multiSelect: false, onSelect: vi.fn() });
    await screen.findByText("album");
    expect(screen.getByLabelText("Find in this folder")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sort files" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Select all in this folder")).not.toBeInTheDocument();
  });

  it("marks private folders and their contents with a lock, ordinary ones without", async () => {
    stubListing({
      "": [
        { name: "Taxes", kind: "dir", size: 0, hidden: false, private: true },
        { name: "note.txt", kind: "file", size: 1200, hidden: false, in_private: true },
        { name: "readme.txt", kind: "file", size: 1200, hidden: false },
      ],
    });
    renderBrowser({ multiSelect: false });
    expect(await screen.findByText("Taxes")).toBeInTheDocument();
    const taxesRow = document.querySelector('[data-file-path="Taxes"]');
    expect(taxesRow?.querySelector('[aria-label="Private folder"]')).not.toBeNull();
    const noteRow = document.querySelector('[data-file-path="note.txt"]');
    expect(noteRow?.querySelector('[aria-label="In a private folder"]')).not.toBeNull();
    const readmeRow = document.querySelector('[data-file-path="readme.txt"]');
    expect(readmeRow?.querySelector('[data-slot="private-badge"]')).toBeNull();
  });
});

describe("FileBrowser keyboard", () => {
  const listing = {
    "": [
      { name: "album", kind: "dir", size: 0, hidden: false },
      { name: "a.txt", kind: "file", size: 1, hidden: false },
      { name: "b.txt", kind: "file", size: 2, hidden: false },
    ],
    album: [{ name: "c.txt", kind: "file", size: 3, hidden: false }],
  };
  const press = (init) => fireEvent.keyDown(document.body, init);

  function renderKeys(props = {}) {
    stubListing(listing);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onSelectedPathsChange = vi.fn();
    function Harness() {
      const [selected, setSelected] = useState([]);
      return (
        <FileBrowser
          driveId="d1"
          driveLabel="Photos"
          selectedPaths={selected}
          onSelectedPathsChange={(next) => {
            onSelectedPathsChange(next);
            setSelected(next);
          }}
          {...props}
        />
      );
    }
    render(
      <ShortcutsProvider>
        <QueryClientProvider client={client}>
          <MemoryRouter>
            <Harness />
          </MemoryRouter>
        </QueryClientProvider>
      </ShortcutsProvider>,
    );
    return { onSelectedPathsChange };
  }

  it("moves the selection with the arrow keys and extends it with Shift", async () => {
    const { onSelectedPathsChange } = renderKeys();
    await screen.findByText("a.txt");
    press({ key: "ArrowDown" });
    expect(onSelectedPathsChange).toHaveBeenLastCalledWith(["album"]);
    press({ key: "ArrowDown" });
    expect(onSelectedPathsChange).toHaveBeenLastCalledWith(["a.txt"]);
    press({ key: "ArrowDown", shiftKey: true });
    expect(onSelectedPathsChange).toHaveBeenLastCalledWith(["a.txt", "b.txt"]);
    press({ key: "ArrowUp" });
    expect(onSelectedPathsChange).toHaveBeenLastCalledWith(["a.txt"]);
  });

  it("selects everything with Ctrl+A", async () => {
    const { onSelectedPathsChange } = renderKeys();
    await screen.findByText("a.txt");
    press({ key: "a", ctrlKey: true });
    expect(onSelectedPathsChange).toHaveBeenLastCalledWith(["album", "a.txt", "b.txt"]);
  });

  it("opens a folder with Enter and goes back up with Backspace", async () => {
    renderKeys();
    await screen.findByText("a.txt");
    press({ key: "ArrowDown" });
    press({ key: "Enter" });
    expect(await screen.findByText("c.txt")).toBeInTheDocument();
    press({ key: "Backspace" });
    expect(await screen.findByText("b.txt")).toBeInTheDocument();
  });

  it("renames, deletes, shares and opens the selected row", async () => {
    const onRename = vi.fn();
    const onDelete = vi.fn();
    const onShare = vi.fn();
    const onOpenFile = vi.fn();
    renderKeys({ onRename, onDelete, onShare, onOpenFile });
    await screen.findByText("a.txt");
    press({ key: "ArrowDown" });
    press({ key: "ArrowDown" });
    press({ key: "F2" });
    expect(onRename).toHaveBeenCalledWith(expect.objectContaining({ fullPath: "a.txt" }));
    press({ key: "Delete" });
    expect(onDelete).toHaveBeenCalledWith(["a.txt"]);
    press({ key: " " });
    expect(onOpenFile).toHaveBeenCalledWith(expect.objectContaining({ fullPath: "a.txt" }));
    // Sharing needs at least Read on the row; this row carries no caps.
    press({ key: "s" });
    expect(onShare).not.toHaveBeenCalled();
  });

  it("jumps to the folder search with /, even from a selection", async () => {
    renderKeys();
    await screen.findByText("a.txt");
    press({ key: "/" });
    expect(screen.getByLabelText("Find in this folder")).toHaveFocus();
    fireEvent.blur(screen.getByLabelText("Find in this folder"));
    press({ key: "ArrowDown" });
    press({ key: "/" });
    await waitFor(() => expect(screen.getByLabelText("Find in this folder")).toHaveFocus());
  });

  it("does not steal keys while typing in the folder search", async () => {
    const { onSelectedPathsChange } = renderKeys();
    await screen.findByText("a.txt");
    const input = screen.getByLabelText("Find in this folder");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "a", ctrlKey: true });
    expect(onSelectedPathsChange).not.toHaveBeenCalled();
  });

  it("ignores the keys in a picker", async () => {
    const { onSelectedPathsChange } = renderKeys({ pickerMode: "folder" });
    await screen.findByText("a.txt");
    press({ key: "ArrowDown" });
    expect(onSelectedPathsChange).not.toHaveBeenCalled();
  });
});

describe("FileBrowser long folders", () => {
  const names = Array.from({ length: 600 }, (_, i) => `file-${String(i).padStart(4, "0")}.txt`);

  it("mounts only the rows near the viewport but still counts every row", async () => {
    // jsdom has no layout: give rows a real height so the window can measure.
    /** @this {HTMLElement} */
    function rowHeight() {
      return this.hasAttribute("data-index") ? 45 : 0;
    }
    const offsetHeight = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get")
      .mockImplementation(rowHeight);
    stubListing({ "": names.map((name) => ({ name, kind: "file", size: 1 })) });
    renderBrowser();
    await screen.findByText("file-0000.txt");
    const rows = document.querySelectorAll("[data-file-path]");
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(150);
    expect(rows[0]).toHaveAttribute("aria-setsize", "600");
    offsetHeight.mockRestore();
  });

  /**
   * Scroll the window to `rows` rows down and let the list window follow,
   * until the scroll counts as over (150 ms): while it lasts fewer rows stay
   * behind it, so a loaded machine read the window mid-scroll one time and
   * settled the next.
   */
  async function scrollToRow(rows) {
    await act(async () => {
      window.scrollY = rows * 45;
      window.dispatchEvent(new Event("scroll"));
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
  }

  afterEach(() => {
    window.scrollY = 0;
    vi.restoreAllMocks();
  });

  it("reuses row elements for the rows that scroll in", async () => {
    /** @this {HTMLElement} */
    function rowHeight() {
      return this.hasAttribute("data-index") ? 45 : 0;
    }
    const offsetHeight = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get")
      .mockImplementation(rowHeight);
    stubListing({ "": names.map((name) => ({ name, kind: "file", size: 1 })) });
    renderBrowser();
    await screen.findByText("file-0000.txt");
    // Away from the top, so the window holds its full headroom on both sides.
    await scrollToRow(100);
    await screen.findByText("file-0100.txt");
    const before = new Set(document.querySelectorAll("li[data-file-path]"));
    await scrollToRow(300);
    await screen.findByText("file-0300.txt");
    expect(screen.queryByText("file-0100.txt")).not.toBeInTheDocument();
    const after = [...document.querySelectorAll("li[data-file-path]")];
    expect(after.length).toBe(before.size);
    expect(after.every((li) => before.has(li))).toBe(true);
    // Each element now names its own row.
    const row = screen.getByText("file-0300.txt").closest("li");
    expect(row).toHaveAttribute("data-file-path", "file-0300.txt");
    expect(row).toHaveAttribute("aria-posinset", "301");
    window.scrollY = 0;
    offsetHeight.mockRestore();
  });

  it("drops focus when the focused row's element goes to another row", async () => {
    /** @this {HTMLElement} */
    function rowHeight() {
      return this.hasAttribute("data-index") ? 45 : 0;
    }
    const offsetHeight = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get")
      .mockImplementation(rowHeight);
    stubListing({ "": names.map((name) => ({ name, kind: "file", size: 1 })) });
    renderBrowser({ onCopy: vi.fn() });
    await screen.findByText("file-0000.txt");
    await scrollToRow(100);
    await screen.findByText("file-0100.txt");
    const copy = screen.getByRole("button", { name: "Copy file-0100.txt" });
    act(() => copy.focus());
    expect(document.activeElement).toBe(copy);
    await scrollToRow(300);
    await screen.findByText("file-0300.txt");
    // Enter must not act on a file the person never picked.
    expect(copy.getAttribute("aria-label")).not.toBe("Copy file-0100.txt");
    expect(document.activeElement).not.toBe(copy);
    window.scrollY = 0;
    offsetHeight.mockRestore();
  });
});

describe("FileBrowser row click forwarding", () => {
  function LocationProbe() {
    const { pathname, search } = useLocation();
    return <div data-testid="location">{pathname + search}</div>;
  }

  function renderWithLocation(props = {}) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <ToastProvider>
        <ShortcutsProvider>
          <QueryClientProvider client={client}>
            <MemoryRouter>
              <FileBrowser driveId="d1" driveLabel="Photos" {...props} />
              <LocationProbe />
            </MemoryRouter>
          </QueryClientProvider>
        </ShortcutsProvider>
      </ToastProvider>,
    );
  }

  it("opens Trash from its row's empty space and ignores modified row clicks", async () => {
    stubListing({ "": [{ name: "photo.jpg", kind: "file", size: 10, hidden: false }] });
    renderWithLocation({
      multiSelect: false,
      linkNavigation: true,
      trashHref: "/files/d1?path=.luna-trash",
    });
    const trashLink = await screen.findByRole("link", { name: "Trash" });
    const trashRow = trashLink.closest("li");

    // Modified click on the row itself must not hijack the current tab.
    fireEvent.click(trashRow, { ctrlKey: true });
    expect(screen.getByTestId("location").textContent).toBe("/");

    // Unmodified click on the row's empty space opens Trash.
    await userEvent.click(trashRow);
    expect(screen.getByTestId("location").textContent).toBe("/files/d1?path=.luna-trash");
  });

  it("opens Trash Properties without navigating into Trash", async () => {
    stubListing({ "": [{ name: "photo.jpg", kind: "file", size: 10, hidden: false }] });
    renderWithLocation({
      multiSelect: false,
      linkNavigation: true,
      trashHref: "/files/d1?path=.luna-trash",
    });
    await screen.findByRole("link", { name: "Trash" });
    await userEvent.click(screen.getByRole("button", { name: "Properties for Trash" }));
    expect(screen.getByTestId("location").textContent).toBe("/");
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });

  it("opens Backups from its row's empty space", async () => {
    stubListing({ "": [{ name: "photo.jpg", kind: "file", size: 10, hidden: false }] });
    renderWithLocation({
      multiSelect: false,
      linkNavigation: true,
      backupsHref: "/files/d1?backups=1",
    });
    const backupsRow = (await screen.findByRole("link", { name: "Backups" })).closest("li");
    fireEvent.click(backupsRow, { metaKey: true });
    expect(screen.getByTestId("location").textContent).toBe("/");

    await userEvent.click(backupsRow);
    expect(screen.getByTestId("location").textContent).toBe("/files/d1?backups=1");
  });

  it("leaves file rows inert in a file picker without onOpenFile while folders still open", async () => {
    stubListing({
      "": [
        { name: "album", kind: "dir", size: 0, hidden: false },
        { name: "cover.png", kind: "file", size: 10, hidden: false },
      ],
      album: [{ name: "inside.png", kind: "file", size: 10, hidden: false }],
    });
    const onPathChange = vi.fn();
    renderBrowser({
      pickerMode: "file",
      onSelect: vi.fn(),
      onPathChange,
      multiSelect: false,
    });
    await screen.findByText("cover.png");
    expect(screen.queryByRole("button", { name: "cover.png" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "cover.png" })).not.toBeInTheDocument();

    await userEvent.click(document.querySelector('[data-file-path="album"]'));
    expect(onPathChange).toHaveBeenCalledWith("album");
  });

  it("shows a fresh truncated root preview immediately and swaps to the full listing once loaded", async () => {
    /** @type {(res: Response) => void} */
    let resolveFull = () => {};
    vi.stubGlobal("fetch", vi.fn(() => new Promise((resolve) => {
      resolveFull = resolve;
    })));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(fileListPreviewKey(driveSource, "d1", ""), [
      { name: "PreviewFolder", kind: "dir", size: 0, hidden: false },
    ]);

    render(
      <ToastProvider>
        <ShortcutsProvider>
          <QueryClientProvider client={client}>
            <MemoryRouter>
              <FileBrowser driveId="d1" driveLabel="Photos" />
            </MemoryRouter>
          </QueryClientProvider>
        </ShortcutsProvider>
      </ToastProvider>,
    );

    expect(await screen.findByText("PreviewFolder")).toBeInTheDocument();

    resolveFull(new Response(JSON.stringify([
      { name: "PreviewFolder", kind: "dir", size: 0, hidden: false },
      { name: "LoadedFile.txt", kind: "file", size: 42, hidden: false },
    ]), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));

    expect(await screen.findByText("LoadedFile.txt")).toBeInTheDocument();
  });
});
