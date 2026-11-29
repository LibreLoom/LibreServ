import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { AuthProvider } from "../context/AuthContext";
import { FileOpsProvider } from "../context/FileOpsContext.jsx";
import PhotosPage, {
  downloadErrorMessage,
  downloadFailureDescription,
  PhotosDownloadError,
  photosUrl,
  openDownloadFile,
  parsePhotosHash,
  saveDownloadResponse,
  cancelDownloadResponse,
} from "./PhotosPage";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import Toaster from "@libreloom/ui/components/common/Toaster.jsx";
import { ShortcutsProvider } from "@libreloom/ui/context/ShortcutsContext.jsx";

const STATUS_OK = { scanning: false, pending: 0, busy: false };

/**
 * Indexed rows always carry a generation. Tests override it explicitly when
 * they exercise replacements; otherwise give each listed row a stable one so
 * Trash has the same proof a real listing would supply.
 * @param {any[]} items
 */
function withGenerations(items) {
  return items.map((item, i) => ({
    ...item,
    generation: item.generation || `gen-${item.path || i}`,
  }));
}

/**
 * @param {{
 *   places?: unknown[],
 *   albums?: unknown[],
 *   albumsHold?: Promise<void>,
 *   photosHold?: Promise<void>,
 *   photosItems?: unknown[] | null,
 *   omitGenerations?: boolean,
 *   role?: string,
 *   drives?: unknown[] | null,
 * }} [options]
 */
function stubPhotosFetch({
  places = [],
  albums = [],
  albumsHold,
  photosHold,
  photosItems,
  omitGenerations = false,
  role = "admin",
  drives = [
    { id: "a", label: "Family" },
    { id: "b", label: "Travel" },
  ],
} = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url) => {
      const u = String(url);
      if (u.includes("/auth/me") || u.endsWith("/auth/status")) {
        return new Response(
          JSON.stringify({
            id: "1",
            username: role === "admin" ? "max" : "jamie",
            role,
            has_admin: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (u.includes("/setup")) {
        return new Response(
          JSON.stringify({ name: "Luna", setup_completed: true }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (u.endsWith("/drives")) {
        return new Response(JSON.stringify(drives ?? []), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.includes("/photos/status")) {
        return new Response(JSON.stringify(STATUS_OK), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.includes("/photos/places")) {
        return new Response(JSON.stringify(places), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.includes("/members") || u.includes("/invites")) {
        return new Response("[]", {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.includes("/photos/albums")) {
        if (albumsHold) await albumsHold;
        return new Response(JSON.stringify(albums), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.includes("/photos")) {
        if (photosHold) await photosHold;
        const items = omitGenerations
          ? photosItems || []
          : withGenerations(
            photosItems !== undefined
              ? photosItems
              : [
                {
                  drive_id: "a",
                  path: "one.jpg",
                  name: "one.jpg",
                  taken_at: 1_700_000_000,
                  thumb: "/t1",
                  kind: "image",
                },
                {
                  drive_id: "b",
                  path: "two.jpg",
                  name: "two.jpg",
                  taken_at: 1_700_000_100,
                  thumb: "/t2",
                  kind: "image",
                },
              ],
        );
        return new Response(
          JSON.stringify({
            items: items || [],
            next_offset: (items || []).length,
            has_more: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    }),
  );
}

/**
 * Uploads go over XHR (progress), not fetch. A fake that records every open()
 * and answers success, so the drop only has to reach the upload queue.
 * @returns {Array<[string, string]>} the recorded [method, url] pairs
 */
function stubUploadXhr() {
  const opens = [];
  class FakeXhr {
    constructor() {
      /** @type {any} */
      this.upload = {};
      this.onload = null;
      this.onerror = null;
      this.status = 200;
      this.responseText = "{}";
    }
    /** @param {string} method @param {string} url */
    open(method, url) {
      opens.push([method, String(url)]);
    }
    setRequestHeader() {}
    send() {
      queueMicrotask(() => this.onload?.());
    }
  }
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
  return opens;
}

/** @param {{ withShortcuts?: boolean, withToaster?: boolean, client?: QueryClient }} [options] */
function renderPhotos({ withShortcuts = false, withToaster = false, client } = {}) {
  client ??= new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <ToastProvider>
    {withToaster && <Toaster />}
    <QueryClientProvider client={client}>
      <FileOpsProvider>
      <MemoryRouter>
        <AuthProvider>
          {withShortcuts ? (
            <ShortcutsProvider>
              <PhotosPage />
            </ShortcutsProvider>
          ) : (
            <PhotosPage />
          )}
        </AuthProvider>
      </MemoryRouter>
      </FileOpsProvider>
    </QueryClientProvider>
    </ToastProvider>,
  );
}

describe("PhotosPage photo upload", () => {
  it("sends a dropped photo through the file operation store", async () => {
    stubPhotosFetch({ drives: [{ id: "a", label: "Family", state: "as_is", mount_point: "/mnt/a" }] });
    const opens = stubUploadXhr();
    renderPhotos();
    await screen.findByRole("button", { name: /rescan/i }).catch(() => null);
    const photo = new File(["x"], "beach.jpg", { type: "image/jpeg" });
    const drop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(drop, "dataTransfer", { value: { files: [photo] } });
    await act(async () => {
      // The page listens on its drop zone; dropping on a child bubbles up to it.
      screen.getByLabelText("Search photos").dispatchEvent(drop);
    });
    await waitFor(() => {
      expect(opens.some(([method, url]) => method !== "GET" && /upload/.test(String(url)))).toBe(true);
    });
  });
});

describe("photosUrl", () => {
  it("asks for favorites with true/false that lunad can parse", () => {
    expect(photosUrl({ favorites: true, offset: 0 })).toContain("favorites=true");
    expect(photosUrl({ favorites: true, offset: 0 })).not.toMatch(/favorites=1(?:&|$)/);
    expect(photosUrl({ favorites: false, offset: 0 })).not.toContain("favorites=");
  });

  it("wires day bounds as from/to unix seconds", () => {
    const url = photosUrl({ from: 1700000000, to: 1700086399, offset: 0 });
    expect(url).toContain("from=1700000000");
    expect(url).toContain("to=1700086399");
  });

  it("asks for a kind filter", () => {
    expect(photosUrl({ kind: "video" })).toContain("kind=video");
  });

  it("includes camera_make and place_bbox when set", () => {
    const url = photosUrl({
      cameraMake: "Canon",
      cameraModel: "EOS R5",
      placeBbox: "-10,20,-5,30",
    });
    expect(url).toContain("camera_make=Canon");
    expect(url).toContain("camera_model=EOS");
    expect(url).toContain("place_bbox=-10%2C20%2C-5%2C30");
  });

  it("wires undated and album_membership", () => {
    expect(photosUrl({ undated: true })).toContain("undated=true");
    expect(photosUrl({ albumMembership: "none" })).toContain("album_membership=none");
    expect(photosUrl({ albumMembership: "any" })).toContain("album_membership=any");
    expect(photosUrl({ albumMembership: "maybe" })).not.toContain("album_membership=");
  });

  it("wires month_day and a custom page size for the On this day view", () => {
    const url = photosUrl({ monthDay: "03-14", to: 1700000000, limit: 80 });
    expect(url).toContain("month_day=03-14");
    expect(url).toContain("to=1700000000");
    expect(url).toContain("limit=80");
    expect(photosUrl({ limit: 1 })).toContain("limit=1");
  });
});

describe("parsePhotosHash", () => {
  it("parses day deep links", () => {
    expect(parsePhotosHash("#day/2024-06-01")).toEqual({
      segment: "library",
      day: "2024-06-01",
    });
  });

  it("parses scroll and photo params on the library", () => {
    const p = `${encodeURIComponent("a")}|${encodeURIComponent("dir/one.jpg")}`;
    expect(parsePhotosHash(`#library?y=2400&p=${p}`)).toEqual({
      segment: "library",
      y: 2400,
      photo: "a\0dir/one.jpg",
    });
  });

  it("keeps params on album deep links", () => {
    const p = `${encodeURIComponent("a")}|${encodeURIComponent("x.jpg")}`;
    expect(parsePhotosHash(`#albums/a/al1?p=${p}`)).toEqual({
      segment: "albums",
      albumHome: "a",
      albumId: "al1",
      photo: "a\0x.jpg",
    });
  });

  it("parses the On this day deep link", () => {
    expect(parsePhotosHash("#onthisday")).toEqual({
      segment: "library",
      onThisDay: true,
    });
  });
});

describe("PhotosPage", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/photos");
    // jsdom has no layout engine or scrollIntoView; jumps scroll a day header.
    Element.prototype.scrollIntoView = vi.fn();
  });

  describe("saveDownloadResponse", () => {
    it("writes the response as it arrives when file streaming is supported", async () => {
      const writes = [];
      const close = vi.fn();
      vi.stubGlobal("showSaveFilePicker", vi.fn(async (options) => {
        expect(options.suggestedName).toBe("photos.zip");
        return {
          createWritable: async () => ({
            write: async (chunk) => writes.push(chunk),
            close,
            abort: vi.fn(),
          }),
        };
      }));

      const writable = await openDownloadFile("photos.zip");
      await saveDownloadResponse(new Response("zip contents"), "photos.zip", writable);

      expect(new TextDecoder().decode(writes[0])).toBe("zip contents");
      expect(close).toHaveBeenCalledOnce();
    });

    it("stops reading and aborts the file when writing fails", async () => {
      const failure = new DOMException("Disk full", "QuotaExceededError");
      const cancel = vi.fn().mockResolvedValue(undefined);
      const abort = vi.fn().mockResolvedValue(undefined);
      const close = vi.fn();
      const response = new Response(new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array([1])); },
        cancel,
      }));
      vi.stubGlobal("showSaveFilePicker", vi.fn(async () => ({
        createWritable: async () => ({ write: vi.fn().mockRejectedValue(failure), abort, close }),
      })));
      const writable = await openDownloadFile("photos.zip");

      await expect(saveDownloadResponse(response, "photos.zip", writable)).rejects.toBe(failure);
      expect(cancel).toHaveBeenCalledOnce();
      expect(abort).toHaveBeenCalledOnce();
      expect(close).not.toHaveBeenCalled();
    });
  });

  describe("downloadErrorMessage", () => {
    it("keeps the server's plain-language error", async () => {
      const message = await downloadErrorMessage(
        new Response(JSON.stringify({ error: "Select fewer photos and try again." }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        }),
      );
      expect(message).toBe("Select fewer photos and try again.");
    });

    it("names a failed download when the response is not JSON", async () => {
      const message = await downloadErrorMessage(new Response("offline", { status: 503 }));
      expect(message).toBe("Luna couldn't prepare that download. Try again.");
    });
  });

  describe("cancelDownloadResponse", () => {
    it("cancels a response body when its download cannot be used", async () => {
      const cancel = vi.fn();
      await cancelDownloadResponse({ body: { cancel } });
      expect(cancel).toHaveBeenCalledOnce();
    });
  });

  describe("downloadFailureDescription", () => {
    it("keeps server errors regardless of their wording", () => {
      const message = "You don't have permission to download one of these photos.";
      expect(downloadFailureDescription(new PhotosDownloadError(message))).toBe(message);
    });

    it("names the chosen save location when it runs out of space", () => {
      expect(downloadFailureDescription(new DOMException("Full", "QuotaExceededError")))
        .toBe("This device couldn't save the file. Make sure the chosen save location has enough space.");
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
    delete Element.prototype.scrollIntoView;
  });

  it("retries the failed next page instead of refetching loaded pages when a date jump fails", async () => {
    vi.stubGlobal("IntersectionObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    stubPhotosFetch();
    const baseFetch = globalThis.fetch;
    let failNextPage = true;
    const fetchMock = vi.fn(async (url, init) => {
      const u = String(url);
      if (u.startsWith("/api/v1/photos?")) {
        const offset = Number(new URL(u, "http://luna.local").searchParams.get("offset"));
        if (offset === 0) {
          return new Response(JSON.stringify({
            items: [{
              drive_id: "a", path: "recent.jpg", name: "recent.jpg",
              taken_at: 1_700_000_000, thumb: "/t1", kind: "image",
            }],
            next_offset: 1, has_more: true,
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (failNextPage) return new Response("", { status: 500 });
        return new Response(JSON.stringify({
          items: [{
            drive_id: "a", path: "older.jpg", name: "older.jpg",
            taken_at: 946_684_800, thumb: "/t0", kind: "image",
          }],
          next_offset: offset + 1, has_more: false,
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return baseFetch(url, init);
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    renderPhotos();

    await screen.findByLabelText("recent.jpg");
    await user.click(screen.getByRole("button", { name: "More options" }));
    await user.click(await screen.findByRole("menuitem", { name: "Jump to a day" }));
    fireEvent.change(screen.getByLabelText("Day to jump to"), {
      target: { value: "2020-01-01" },
    });

    expect(await screen.findByText("Luna couldn't open Photos. Try again.")).toBeInTheDocument();
    const offsetZeroCalls = () => fetchMock.mock.calls.filter(([url]) => {
      const u = String(url);
      return u.startsWith("/api/v1/photos?")
        && !u.includes("month_day=")
        && new URL(u, "http://luna.local").searchParams.get("offset") === "0";
    }).length;
    const beforeRetry = offsetZeroCalls();

    failNextPage = false;
    await user.click(screen.getByRole("button", { name: "Try again" }));

    expect(await screen.findByLabelText("older.jpg")).toBeInTheDocument();
    expect(offsetZeroCalls()).toBe(beforeRetry);
  });

  it("finishes a new jump from loaded days even while a next-page failure is pending", async () => {
    vi.stubGlobal("IntersectionObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    stubPhotosFetch();
    const baseFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (url, init) => {
      const u = String(url);
      if (u.startsWith("/api/v1/photos?")) {
        const offset = Number(new URL(u, "http://luna.local").searchParams.get("offset"));
        if (offset === 0) {
          return new Response(JSON.stringify({
            items: [{
              drive_id: "a", path: "recent.jpg", name: "recent.jpg",
              taken_at: 1_700_000_000, thumb: "/t1", kind: "image",
            }],
            next_offset: 1, has_more: true,
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response("", { status: 500 });
      }
      return baseFetch(url, init);
    });
    vi.stubGlobal("fetch", fetchMock);
    const nextPageCalls = () => fetchMock.mock.calls.filter(([url, init]) => {
      const u = String(url);
      return u.startsWith("/api/v1/photos?")
        && init?.priority !== "low"
        && Number(new URL(u, "http://luna.local").searchParams.get("offset")) > 0;
    }).length;
    const user = userEvent.setup();
    renderPhotos();

    await screen.findByLabelText("recent.jpg");
    await user.click(screen.getByRole("button", { name: "More options" }));
    await user.click(await screen.findByRole("menuitem", { name: "Jump to a day" }));
    fireEvent.change(screen.getByLabelText("Day to jump to"), {
      target: { value: "2020-01-01" },
    });
    expect(await screen.findByText("Luna couldn't open Photos. Try again.")).toBeInTheDocument();
    const before = nextPageCalls();

    await user.click(screen.getByRole("button", { name: "More options" }));
    await user.click(await screen.findByRole("menuitem", { name: "Jump to a day" }));
    fireEvent.change(screen.getByLabelText("Day to jump to"), {
      target: { value: "2023-11-14" },
    });

    await waitFor(() => expect(Element.prototype.scrollIntoView).toHaveBeenCalled());
    expect(nextPageCalls()).toBe(before);
  });

  it("in-page Back on a pending album deep link frees the URL for later albums", async () => {
    stubPhotosFetch({
      albums: [
        { id: "al1", home_drive_id: "a", name: "Trip" },
        { id: "al2", home_drive_id: "a", name: "Cabin" },
      ],
      photosHold: new Promise(() => {}),
    });
    window.history.replaceState(null, "", "/photos#albums/a/al1?y=350");
    renderPhotos();

    expect(await screen.findByRole("button", { name: /^Back$/i })).toBeInTheDocument();
    expect(window.location.hash).toBe("#albums/a/al1?y=350");

    fireEvent.click(screen.getByRole("button", { name: /^Back$/i }));
    await waitFor(() => expect(window.location.hash).toBe("#albums"));

    fireEvent.click(await screen.findByRole("button", { name: /^Cabin\b/i }));
    await waitFor(() => expect(window.location.hash).toBe("#albums/a/al2"));
  });

  it("abandons a pending photo restore when Back removes ?p=", async () => {
    vi.stubGlobal("IntersectionObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    stubPhotosFetch();
    const baseFetch = globalThis.fetch;
    const p = `${encodeURIComponent("b")}|${encodeURIComponent("older.jpg")}`;
    window.history.replaceState(null, "", `/photos#library?p=${p}`);
    let releasePage;
    const slowPage = new Promise((resolve) => { releasePage = resolve; });
    const fetchMock = vi.fn(async (url, init) => {
      const u = String(url);
      if (u.startsWith("/api/v1/photos?")) {
        const offset = Number(new URL(u, "http://luna.local").searchParams.get("offset"));
        if (offset === 0) {
          return new Response(JSON.stringify({
            items: [{
              drive_id: "a", path: "recent.jpg", name: "recent.jpg",
              taken_at: 1_700_000_000, thumb: "/t1", kind: "image",
            }],
            next_offset: 1, has_more: true,
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        await slowPage;
        return new Response(JSON.stringify({
          items: [{
            drive_id: "b", path: "older.jpg", name: "older.jpg",
            taken_at: 946_684_800, thumb: "/t0", kind: "image",
          }],
          next_offset: offset + 1, has_more: false,
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return baseFetch(url, init);
    });
    vi.stubGlobal("fetch", fetchMock);
    renderPhotos();

    await screen.findByLabelText("recent.jpg");
    await waitFor(() => {
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes("offset=1"))).toBe(true);
    });

    act(() => { window.location.hash = "library"; });
    await waitFor(() => expect(window.location.hash).toBe("#library"));

    await act(async () => {
      releasePage();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(await screen.findByLabelText("older.jpg")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() => expect(window.location.hash).toBe("#library"));
  });

  it("retries the failed next page instead of refetching loaded pages when a date jump loses the connection", async () => {
    vi.stubGlobal("IntersectionObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    stubPhotosFetch();
    const baseFetch = globalThis.fetch;
    let failNextPage = true;
    const fetchMock = vi.fn(async (url, init) => {
      const u = String(url);
      if (u.startsWith("/api/v1/photos?")) {
        const offset = Number(new URL(u, "http://luna.local").searchParams.get("offset"));
        if (offset === 0) {
          return new Response(JSON.stringify({
            items: [{
              drive_id: "a", path: "recent.jpg", name: "recent.jpg",
              taken_at: 1_700_000_000, thumb: "/t1", kind: "image",
            }],
            next_offset: 1, has_more: true,
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (failNextPage) throw new TypeError("Failed to fetch");
        return new Response(JSON.stringify({
          items: [{
            drive_id: "a", path: "older.jpg", name: "older.jpg",
            taken_at: 946_684_800, thumb: "/t0", kind: "image",
          }],
          next_offset: offset + 1, has_more: false,
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return baseFetch(url, init);
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    renderPhotos();

    await screen.findByLabelText("recent.jpg");
    await user.click(screen.getByRole("button", { name: "More options" }));
    await user.click(await screen.findByRole("menuitem", { name: "Jump to a day" }));
    fireEvent.change(screen.getByLabelText("Day to jump to"), {
      target: { value: "2020-01-01" },
    });

    expect(await screen.findByLabelText("recent.jpg")).toBeInTheDocument();
    expect(await screen.findByText(/Couldn't reach Luna\. Check this device/)).toBeInTheDocument();
    expect(screen.queryByText("Couldn't reach Luna")).not.toBeInTheDocument();
    const offsetZeroCalls = () => fetchMock.mock.calls.filter(([url]) => {
      const u = String(url);
      return u.startsWith("/api/v1/photos?")
        && !u.includes("month_day=")
        && new URL(u, "http://luna.local").searchParams.get("offset") === "0";
    }).length;
    const beforeRetry = offsetZeroCalls();

    failNextPage = false;
    await user.click(screen.getByRole("button", { name: "Try again" }));

    expect(await screen.findByLabelText("older.jpg")).toBeInTheDocument();
    expect(offsetZeroCalls()).toBe(beforeRetry);
  });

  it("shows photos from every drive without asking which one", async () => {
    stubPhotosFetch();
    renderPhotos();
    expect(await screen.findByLabelText("one.jpg")).toBeInTheDocument();
    expect(screen.getByLabelText("two.jpg")).toBeInTheDocument();
    expect(screen.getByRole("radiogroup")).toBeInTheDocument();
  });

  it("points Admins to Files when there is nothing to look in", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => {
        const u = String(url);
        if (u.includes("/auth/me") || u.endsWith("/auth/status")) {
          return new Response(
            JSON.stringify({ id: "1", username: "max", role: "admin", has_admin: true }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (u.includes("/setup")) {
          return new Response(
            JSON.stringify({ name: "Luna", setup_completed: true }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (u.includes("/photos/status")) {
          return new Response(JSON.stringify(STATUS_OK), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (u.includes("/photos?")) {
          return new Response(JSON.stringify({ items: [], next_offset: 0, has_more: false }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
      }),
    );
    renderPhotos();
    expect(await screen.findByText(/No drives yet/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Go to Files/i })).toHaveAttribute("href", "/files");
    expect(screen.queryByRole("radiogroup")).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Search photos/i)).not.toBeInTheDocument();
    expect(document.querySelector("[data-slot=photos-toolbar]")).toBeNull();
  });

  it("tells Members to ask an Admin when they have no drives", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => {
        const u = String(url);
        if (u.includes("/auth/me") || u.endsWith("/auth/status")) {
          return new Response(
            JSON.stringify({ id: "2", username: "jamie", role: "user", has_admin: true }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (u.includes("/setup")) {
          return new Response(
            JSON.stringify({ name: "Luna", setup_completed: true }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (u.includes("/photos/status")) {
          return new Response(JSON.stringify(STATUS_OK), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
      }),
    );
    renderPhotos();
    expect(await screen.findByText(/No photos you can open yet/i)).toBeInTheDocument();
    expect(
      screen.getByText(/Ask an Admin to share a drive, folder, or album with photos/i),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Go to Files/i })).not.toBeInTheDocument();
  });

  it("lets album-only Members open Albums when they have no drives", async () => {
    stubPhotosFetch({
      role: "user",
      drives: [],
      photosItems: [],
      albums: [
        {
          id: "al-shared",
          home_drive_id: "a",
          name: "Family trip",
          item_count: 3,
          shared: true,
          cover_thumb: null,
        },
      ],
    });
    renderPhotos();
    expect(await screen.findByText(/Shared photos are in Albums/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Open albums/i }));
    expect(await screen.findByRole("button", { name: /^Family trip\b/i })).toBeInTheDocument();
    expect(screen.queryByText(/No photos you can open yet/i)).not.toBeInTheDocument();
  });

  it("focuses the photo search when / is pressed", async () => {
    stubPhotosFetch();
    renderPhotos({ withShortcuts: true });
    await screen.findByLabelText("one.jpg");
    const input = screen.getByLabelText("Search photos");
    expect(input).not.toHaveFocus();
    await userEvent.keyboard("/");
    await waitFor(() => expect(input).toHaveFocus());
    expect(input).toHaveValue("");
  });

  it("defaults the URL hash to #library when none is set", async () => {
    stubPhotosFetch();
    renderPhotos();
    await screen.findByRole("radio", { name: /^Library$/i });
    await waitFor(() => {
      expect(window.location.hash).toBe("#library");
    });
    expect(screen.getByRole("radio", { name: /^Library$/i })).toHaveAttribute("aria-checked", "true");
  });

  it("slides the album Back + title row in from the left on open", async () => {
    window.history.replaceState(null, "", "/photos#albums");
    stubPhotosFetch({
      albums: [
        {
          id: "al1",
          home_drive_id: "a",
          name: "test",
          item_count: 0,
          shared: false,
          cover_thumb: null,
        },
      ],
    });
    renderPhotos();
    // Prefer the open-album control; /test/i also matches "Delete album test".
    fireEvent.click(await screen.findByRole("button", { name: /^test\b/i }));
    expect(await screen.findByRole("button", { name: /^Back$/i })).toBeInTheDocument();
    const chrome = document.querySelector("[data-slot=photos-detail-chrome]");
    expect(chrome).toBeTruthy();
    expect(within(/** @type {HTMLElement} */ (chrome)).getByText("test")).toBeInTheDocument();
    expect(chrome?.className).toContain("animate-nav-slide-in");
    expect(chrome?.className).toContain("mb-4");
    expect(chrome?.className).toContain("flex");
  });

  it("shows a centered spinner while albums are still loading", async () => {
    /** @type {((value?: unknown) => void) | undefined} */
    let releaseAlbums;
    const albumsHold = new Promise((resolve) => {
      releaseAlbums = resolve;
    });
    window.history.replaceState(null, "", "/photos#albums");
    stubPhotosFetch({ albumsHold });
    renderPhotos();
    expect(await screen.findByText(/Loading albums/i)).toBeInTheDocument();
    expect(document.querySelector("[data-slot=spinner]")).toBeTruthy();
    releaseAlbums?.();
    expect(await screen.findByText(/No albums yet/i)).toBeInTheDocument();
  });

  it("shows a centered spinner while the library list is still loading", async () => {
    /** @type {((value?: unknown) => void) | undefined} */
    let releasePhotos;
    const photosHold = new Promise((resolve) => {
      releasePhotos = resolve;
    });
    stubPhotosFetch({ photosHold });
    renderPhotos();
    expect(await screen.findByText(/Loading library/i)).toBeInTheDocument();
    expect(document.querySelector("[data-slot=spinner]")).toBeTruthy();
    expect(screen.queryByText(/Looking through your drives/i)).not.toBeInTheDocument();
    releasePhotos?.();
    expect(await screen.findByLabelText("one.jpg")).toBeInTheDocument();
    expect(screen.queryByText(/Loading library/i)).not.toBeInTheDocument();
  });

  it("shows a centered spinner while favorites are still loading", async () => {
    /** @type {((value?: unknown) => void) | undefined} */
    let releasePhotos;
    const photosHold = new Promise((resolve) => {
      releasePhotos = resolve;
    });
    window.history.replaceState(null, "", "/photos#favorites");
    stubPhotosFetch({ photosHold, photosItems: [] });
    renderPhotos();
    expect(await screen.findByText(/Loading favorites/i)).toBeInTheDocument();
    expect(document.querySelector("[data-slot=spinner]")).toBeTruthy();
    expect(screen.queryByText(/No favorites yet/i)).not.toBeInTheDocument();
    releasePhotos?.();
    expect(await screen.findByText(/No favorites yet/i)).toBeInTheDocument();
    expect(screen.queryByText(/Loading favorites/i)).not.toBeInTheDocument();
  });

  it("opens Places when loaded with #places", async () => {
    window.history.replaceState(null, "", "/photos#places");
    stubPhotosFetch({
      places: [{ key: "home", label: "Home", count: 2, lat: 1, lon: 2 }],
    });
    renderPhotos();
    expect(await screen.findByRole("radio", { name: /^Places$/i })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(window.location.hash).toBe("#places");
    const page = document.querySelector("[data-slot=page]");
    expect(page?.className).toMatch(/\bflex\b/);
    expect(page?.className).toMatch(/100dvh/);
    expect(page?.className).toMatch(/\boverflow-hidden\b/);
    expect(page?.className).toMatch(/\bpb-6\b/);
    expect(page?.className).toMatch(/xl:pb-\[108px\]/);
    // Wait for places fetch → map (HeaderCard also uses data-slot=card).
    await waitFor(() => {
      expect(document.querySelector(".places-map")).toBeTruthy();
    });
    const mapCard = document.querySelector(".places-map")?.closest("[data-slot=card]");
    expect(mapCard?.className).toMatch(/\bflex-1\b/);
    expect(mapCard?.className).toMatch(/\bmin-h-0\b/);
  });

  it("shows a pop-in card while Luna is still finding photos", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => {
        const u = String(url);
        if (u.endsWith("/drives")) {
          return new Response(JSON.stringify([{ id: "a", label: "Family" }]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (u.includes("/photos/status")) {
          return new Response(
            JSON.stringify({
              scanning: true,
              pending: 3,
              busy: true,
              phase: "scanning",
              drive_id: "a",
              drive_label: "Family",
              found_count: 4,
              last_error: null,
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }
        if (u.includes("/photos?")) {
          return new Response(JSON.stringify({ items: [], next_offset: 0, has_more: false }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
      }),
    );
    renderPhotos();
    expect(await screen.findByText(/Looking through your drives/i)).toBeInTheDocument();
    expect(screen.getByText(/as they're found/i)).toBeInTheDocument();
    // Status (found_count / drive_label) can resolve after the Looking card
    // already appears from photoQuery.isLoading — wait for progress text.
    expect(await screen.findByText(/Found 4 photos on Family/i)).toBeInTheDocument();
    expect(screen.queryByText(/Previews stay on your drive/i)).not.toBeInTheDocument();
    const card = screen.getByText(/Looking through your drives/i).closest("[data-slot=card-clip]");
    expect(card?.className).toMatch(/pop-in/);
  });

  it("shows Places empty state entering like the other segments when there are no geotagged photos", async () => {
    window.history.replaceState(null, "", "/photos#places");
    stubPhotosFetch({ places: [] });
    renderPhotos();
    expect(await screen.findByText(/No places yet/i)).toBeInTheDocument();
    const empty = document.querySelector("[data-slot=empty-state]");
    expect(empty).toBeTruthy();
    const clip = empty?.closest("[data-slot=card-clip]") || empty?.closest("[data-slot=card]");
    // Mounts after the segment slide, so it cascades in like the rest, not Card's pop-in.
    expect(clip?.className).toMatch(/animate-cascade-in/);
    expect(clip?.className).not.toMatch(/\bpop-in\b/);
  });

  it("updates the hash when a segment is selected", async () => {
    stubPhotosFetch();
    const user = userEvent.setup();
    renderPhotos();
    await screen.findByRole("radio", { name: /^Library$/i });
    await user.click(screen.getByRole("radio", { name: /^Favorites$/i }));
    await waitFor(() => {
      expect(window.location.hash).toBe("#favorites");
    });
    expect(screen.getByRole("radio", { name: /^Favorites$/i })).toHaveAttribute(
      "aria-checked",
      "true",
    );
  });

  it("reopens the lightbox photo from the hash on reload", async () => {
    const p = `${encodeURIComponent("b")}|${encodeURIComponent("two.jpg")}`;
    window.history.replaceState(null, "", `/photos#library?p=${p}`);
    stubPhotosFetch();
    renderPhotos();
    expect(await screen.findByRole("dialog", { name: "two.jpg" })).toBeInTheDocument();
    await waitFor(() => {
      expect(window.location.hash).toBe(`#library?p=${p}`);
    });
  });

  it("keeps a date jump through a failed first page and finishes it after Try again", async () => {
    vi.stubGlobal("IntersectionObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    stubPhotosFetch();
    const baseFetch = globalThis.fetch;
    let releaseFirstPage;
    const firstPageHold = new Promise((resolve) => { releaseFirstPage = resolve; });
    let failFirstPage = true;
    const fetchMock = vi.fn(async (url, init) => {
      const u = String(url);
      if (u.startsWith("/api/v1/photos?")) {
        const offset = Number(new URL(u, "http://luna.local").searchParams.get("offset"));
        if (offset === 0) {
          await firstPageHold;
          if (failFirstPage) throw new TypeError("Failed to fetch");
        }
        return new Response(JSON.stringify({
          items: [{
            drive_id: "a", path: "beach.jpg", name: "beach.jpg",
            taken_at: 1_600_000_000, thumb: "/t0", kind: "image",
          }],
          next_offset: 1, has_more: false,
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return baseFetch(url, init);
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    renderPhotos();

    await user.click(screen.getByRole("button", { name: "More options" }));
    await user.click(await screen.findByRole("menuitem", { name: "Jump to a day" }));
    fireEvent.change(screen.getByLabelText("Day to jump to"), {
      target: { value: "2020-01-01" },
    });

    await act(async () => {
      releaseFirstPage();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(await screen.findByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();

    failFirstPage = false;
    await user.click(screen.getByRole("button", { name: "Try again" }));

    expect(await screen.findByLabelText("beach.jpg")).toBeInTheDocument();
    await waitFor(() => expect(Element.prototype.scrollIntoView).toHaveBeenCalled());
  });

  it("keeps cached photos and the day picker when a drive refresh fails offline", async () => {
    vi.stubGlobal("IntersectionObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    stubPhotosFetch();
    const baseFetch = globalThis.fetch;
    let drivesCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      if (u.endsWith("/drives")) {
        drivesCalls += 1;
        if (drivesCalls > 1) throw new TypeError("Failed to fetch");
      }
      if (u.startsWith("/api/v1/photos?")) {
        const offset = Number(new URL(u, "http://luna.local").searchParams.get("offset"));
        if (offset === 0) {
          return new Response(JSON.stringify({
            items: [{
              drive_id: "a", path: "recent.jpg", name: "recent.jpg",
              taken_at: 1_700_000_000, thumb: "/t1", kind: "image",
            }],
            next_offset: 1, has_more: true,
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        throw new TypeError("Failed to fetch");
      }
      return baseFetch(url, init);
    }));
    renderPhotos({ client });

    expect(await screen.findByLabelText("recent.jpg")).toBeInTheDocument();

    await act(async () => {
      await client.invalidateQueries({ queryKey: ["drives"] });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(screen.getByLabelText("recent.jpg")).toBeInTheDocument();
    expect(document.querySelector('[data-slot="photo-timeline"]')).toBeTruthy();
    expect(screen.getByRole("button", { name: /More options/i })).toBeInTheDocument();
    expect(screen.queryByText("Couldn't reach Luna")).not.toBeInTheDocument();
  });

  it("waits for Try again when a deep-linked photo needs a failed next page", async () => {
    vi.stubGlobal("IntersectionObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    stubPhotosFetch();
    const baseFetch = globalThis.fetch;
    const p = `${encodeURIComponent("b")}|${encodeURIComponent("older.jpg")}`;
    window.history.replaceState(null, "", `/photos#library?p=${p}`);
    let failNextPage = true;
    const fetchMock = vi.fn(async (url, init) => {
      const u = String(url);
      if (u.startsWith("/api/v1/photos?")) {
        const offset = Number(new URL(u, "http://luna.local").searchParams.get("offset"));
        if (offset === 0) {
          return new Response(JSON.stringify({
            items: [{
              drive_id: "a", path: "recent.jpg", name: "recent.jpg",
              taken_at: 1_700_000_000, thumb: "/t1", kind: "image",
            }],
            next_offset: 1, has_more: true,
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (failNextPage) throw new TypeError("Failed to fetch");
        return new Response(JSON.stringify({
          items: [{
            drive_id: "b", path: "older.jpg", name: "older.jpg",
            taken_at: 946_684_800, thumb: "/t0", kind: "image",
          }],
          next_offset: offset + 1, has_more: false,
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return baseFetch(url, init);
    });
    vi.stubGlobal("fetch", fetchMock);
    const nextPageCalls = () => fetchMock.mock.calls.filter(([url, init]) => {
      const u = String(url);
      return u.startsWith("/api/v1/photos?")
        && init?.priority !== "low"
        && Number(new URL(u, "http://luna.local").searchParams.get("offset")) > 0;
    }).length;
    const user = userEvent.setup();
    renderPhotos();

    expect(await screen.findByLabelText("recent.jpg")).toBeInTheDocument();
    expect(await screen.findByText(/Couldn't reach Luna\. Check this device/)).toBeInTheDocument();
    expect(screen.queryByText("Couldn't reach Luna")).not.toBeInTheDocument();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    expect(nextPageCalls()).toBe(1);
    expect(screen.queryByRole("dialog", { name: "older.jpg" })).not.toBeInTheDocument();

    failNextPage = false;
    await user.click(screen.getByRole("button", { name: "Try again" }));

    expect(await screen.findByRole("dialog", { name: "older.jpg" })).toBeInTheDocument();
    expect(nextPageCalls()).toBe(2);
    await waitFor(() => {
      expect(window.location.hash).toBe(`#library?p=${p}`);
    });
  });

  it("keeps a deep-linked photo when the first page fails and Try again reloads", async () => {
    vi.stubGlobal("IntersectionObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    stubPhotosFetch();
    const baseFetch = globalThis.fetch;
    const p = `${encodeURIComponent("b")}|${encodeURIComponent("beach.jpg")}`;
    window.history.replaceState(null, "", `/photos#library?p=${p}`);
    let failFirstPage = true;
    const fetchMock = vi.fn(async (url, init) => {
      const u = String(url);
      if (u.startsWith("/api/v1/photos?")) {
        const offset = Number(new URL(u, "http://luna.local").searchParams.get("offset"));
        if (offset === 0 && failFirstPage) throw new TypeError("Failed to fetch");
        return new Response(JSON.stringify({
          items: [{
            drive_id: "b", path: "beach.jpg", name: "beach.jpg",
            taken_at: 1_700_000_000, thumb: "/t0", kind: "image",
          }],
          next_offset: 1, has_more: false,
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return baseFetch(url, init);
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    renderPhotos();

    expect(await screen.findByText("Couldn't reach Luna")).toBeInTheDocument();
    expect(window.location.hash).toBe(`#library?p=${p}`);

    failFirstPage = false;
    await user.click(screen.getByRole("button", { name: "Try again" }));

    expect(await screen.findByRole("dialog", { name: "beach.jpg" })).toBeInTheDocument();
    expect(window.location.hash).toBe(`#library?p=${p}`);
  });

  it("keeps an album photo deep link until the album's own list loads", async () => {
    let releaseAlbums;
    const albumsHold = new Promise((resolve) => { releaseAlbums = resolve; });
    stubPhotosFetch({
      albums: [{ id: "al1", home_drive_id: "a", name: "Trip", item_count: 1 }],
      albumsHold,
    });
    const baseFetch = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      if (u.startsWith("/api/v1/photos?")) {
        const inAlbum =
          new URL(u, "http://luna.local").searchParams.get("album_id") === "al1";
        return new Response(JSON.stringify({
          items: [inAlbum
            ? { drive_id: "a", path: "beach.jpg", name: "beach.jpg", taken_at: 1_700_000_000, thumb: "/t0", kind: "image" }
            : { drive_id: "a", path: "decoy.jpg", name: "decoy.jpg", taken_at: 1_600_000_000, thumb: "/t1", kind: "image" }],
          next_offset: 1, has_more: false,
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return baseFetch(url, init);
    }));
    const p = `${encodeURIComponent("a")}|${encodeURIComponent("beach.jpg")}`;
    window.history.replaceState(null, "", `/photos#albums/a/al1?p=${p}`);
    renderPhotos();

    expect(window.location.hash).toBe(`#albums/a/al1?p=${p}`);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    await act(async () => {
      releaseAlbums();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(await screen.findByRole("dialog", { name: "beach.jpg" })).toBeInTheDocument();
    expect(window.location.hash).toBe(`#albums/a/al1?p=${p}`);
  });

  it("resolves a missing album named by a hashchange after the album list settled", async () => {
    stubPhotosFetch({
      albums: [{ id: "al1", home_drive_id: "a", name: "Trip" }],
    });
    window.history.replaceState(null, "", "/photos#albums");
    renderPhotos();

    await screen.findByRole("button", { name: /^Trip/ });

    act(() => {
      window.location.hash = "albums/a/gone";
    });
    // A cache miss revalidates once before the link is declared dead.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(await screen.findByText("That album no longer exists.")).toBeInTheDocument();
    await waitFor(() => expect(window.location.hash).toBe("#albums"));
  });

  it("ejects a deleted album deep link once the album list settles", async () => {
    let releaseAlbums;
    const albumsHold = new Promise((resolve) => { releaseAlbums = resolve; });
    stubPhotosFetch({
      albums: [{ id: "al2", home_drive_id: "a", name: "Trip", item_count: 1 }],
      albumsHold,
    });
    const p = `${encodeURIComponent("a")}|${encodeURIComponent("beach.jpg")}`;
    window.history.replaceState(null, "", `/photos#albums/a/al1?p=${p}`);
    renderPhotos();

    expect(window.location.hash).toBe(`#albums/a/al1?p=${p}`);
    expect(screen.queryByText("That album no longer exists.")).not.toBeInTheDocument();

    await act(async () => {
      releaseAlbums();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // The first settled miss triggers one revalidation before ejecting.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(await screen.findByText("That album no longer exists.")).toBeInTheDocument();
    await waitFor(() => expect(window.location.hash).toBe("#albums"));

    fireEvent.click(await screen.findByRole("button", { name: /^Trip/ }));
    await waitFor(() => expect(window.location.hash).toBe("#albums/a/al2"));
  });

  it("holds a deep-linked photo while the first page is paused offline", async () => {
    vi.stubGlobal("IntersectionObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    stubPhotosFetch();
    const baseFetch = globalThis.fetch;
    const p = `${encodeURIComponent("b")}|${encodeURIComponent("beach.jpg")}`;
    window.history.replaceState(null, "", `/photos#library?p=${p}`);
    const fetchMock = vi.fn(async (url, init) => {
      const u = String(url);
      if (u.startsWith("/api/v1/photos?")) {
        return new Response(JSON.stringify({
          items: [{
            drive_id: "b", path: "beach.jpg", name: "beach.jpg",
            taken_at: 1_700_000_000, thumb: "/t0", kind: "image",
          }],
          next_offset: 1, has_more: false,
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return baseFetch(url, init);
    });
    vi.stubGlobal("fetch", fetchMock);
    // TanStack Query tracks connectivity through its own online manager;
    // overriding navigator.onLine alone would only exercise the error path.
    onlineManager.setOnline(false);
    try {
      renderPhotos();

      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      // The paused first page never fetched, so restoration must stay armed.
      expect(fetchMock.mock.calls.filter(([url]) => String(url).startsWith("/api/v1/photos?"))).toHaveLength(0);
      expect(window.location.hash).toBe(`#library?p=${p}`);
      expect(screen.queryByRole("dialog", { name: "beach.jpg" })).not.toBeInTheDocument();

      await act(async () => {
        onlineManager.setOnline(true);
      });
      // Resuming the paused query restores the deep link with no manual retry.
      expect(await screen.findByRole("dialog", { name: "beach.jpg" })).toBeInTheDocument();
      expect(window.location.hash).toBe(`#library?p=${p}`);
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("follows hashchange for back/forward navigation", async () => {
    stubPhotosFetch();
    renderPhotos();
    await screen.findByRole("radio", { name: /^Library$/i });
    await waitFor(() => {
      expect(window.location.hash).toBe("#library");
    });

    act(() => {
      window.location.hash = "albums";
    });
    await waitFor(() => {
      expect(screen.getByRole("radio", { name: /^Albums$/i })).toHaveAttribute(
        "aria-checked",
        "true",
      );
    });

    act(() => {
      window.location.hash = "library";
    });
    await waitFor(() => {
      expect(screen.getByRole("radio", { name: /^Library$/i })).toHaveAttribute(
        "aria-checked",
        "true",
      );
    });
  });

  it("returns to the albums grid on browser Back and reopens the album on Forward", async () => {
    window.history.replaceState(null, "", "/photos#albums");
    stubPhotosFetch({
      albums: [{ id: "al1", home_drive_id: "a", name: "Trip", item_count: 2 }],
    });
    renderPhotos();

    // Open the album — the hash deep-link pushes a history entry.
    fireEvent.click(await screen.findByRole("button", { name: /^Trip/ }));
    await waitFor(() => {
      expect(window.location.hash).toBe("#albums/a/al1");
    });
    const chrome = document.querySelector("[data-slot=photos-detail-chrome]");
    expect(within(/** @type {HTMLElement} */ (chrome)).getByText("Trip")).toBeInTheDocument();

    // Browser Back lands on the albums grid, not wherever we were before Albums.
    act(() => {
      window.history.back();
    });
    await waitFor(() => {
      expect(window.location.hash).toBe("#albums");
    });
    expect(await screen.findByRole("button", { name: /^Trip/ })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Back$/i })).not.toBeInTheDocument());

    // Forward reopens the same album.
    act(() => {
      window.history.forward();
    });
    await waitFor(() => {
      expect(window.location.hash).toBe("#albums/a/al1");
    });
    const chrome2 = await screen.findByText("Trip");
    expect(chrome2.closest("[data-slot=photos-detail-chrome]")).toBeTruthy();

    // The detail chrome's Back button pops the pushed entry too.
    fireEvent.click(screen.getByRole("button", { name: /^Back$/i }));
    await waitFor(() => {
      expect(window.location.hash).toBe("#albums");
    });
    expect(await screen.findByRole("button", { name: /^Trip/ })).toBeInTheDocument();
  });

  it("opens the share sheet from the album's Share button, which reads just Share", async () => {
    window.history.replaceState(null, "", "/photos#albums");
    stubPhotosFetch({
      albums: [{ id: "al1", home_drive_id: "a", name: "Trip", item_count: 2 }],
    });
    const user = userEvent.setup();
    renderPhotos();

    await user.click(await screen.findByRole("button", { name: /^Trip/ }));
    await waitFor(() => {
      expect(window.location.hash).toBe("#albums/a/al1");
    });

    const chrome = /** @type {HTMLElement} */ (
      document.querySelector("[data-slot=photos-detail-chrome]")
    );
    const share = within(chrome).getByRole("button", { name: "Share album" });
    // Visible label is just "Share"; the album name is not repeated in the
    // accessible name because this bar holds one album only.
    expect(share).toHaveTextContent(/^Share$/);
    expect(within(chrome).queryByRole("button", { name: "Share" })).toBeNull();

    await user.click(share);
    expect(await screen.findByRole("heading", { name: "Sharing" })).toBeInTheDocument();
  });

  it("steps back out of a day view to the full library", async () => {
    window.history.replaceState(null, "", "/photos#library");
    stubPhotosFetch();
    renderPhotos();
    expect(await screen.findByLabelText("one.jpg")).toBeInTheDocument();

    // Clicking a day header scopes the timeline and pushes a history entry.
    const dayBtn = document.querySelector("button[id^='day-']");
    expect(dayBtn).toBeTruthy();
    fireEvent.click(/** @type {HTMLElement} */ (dayBtn));
    await waitFor(() => {
      expect(window.location.hash).toMatch(/^#day\//);
    });
    expect(window.history.state?.lunaPhotosDetail).toBe(true);
    expect(await screen.findByRole("button", { name: /^Back$/i })).toBeInTheDocument();

    // Browser Back clears the day scope, returning to the whole library.
    act(() => {
      window.history.back();
    });
    await waitFor(() => {
      expect(window.location.hash).toBe("#library");
    });
    expect(await screen.findByLabelText("one.jpg")).toBeInTheDocument();
    expect(screen.getByLabelText("two.jpg")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Back$/i })).not.toBeInTheDocument());
  });

  it("closes the lightbox on browser Back and reopens it on Forward", async () => {
    window.history.replaceState(null, "", "/photos#library");
    stubPhotosFetch();
    renderPhotos();
    fireEvent.click(await screen.findByLabelText("one.jpg"));

    // The open photo is a pushed `?p=` entry.
    await waitFor(() => {
      expect(window.location.hash).toContain("p=");
    });
    expect(await screen.findByRole("dialog", { name: "one.jpg" })).toBeInTheDocument();
    expect(document.documentElement.hasAttribute("data-scroll-lock")).toBe(true);

    // Back closes the lightbox but stays on the library.
    act(() => {
      window.history.back();
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
    expect(window.location.hash).toBe("#library");
    expect(screen.getByLabelText("one.jpg")).toBeInTheDocument();
    expect(document.documentElement.hasAttribute("data-scroll-lock")).toBe(false);

    // Forward reopens the same photo.
    act(() => {
      window.history.forward();
    });
    expect(await screen.findByRole("dialog", { name: "one.jpg" })).toBeInTheDocument();
    expect(document.documentElement.hasAttribute("data-scroll-lock")).toBe(true);
  });

  it("releases scroll lock when exiting lightbox on scrolled timeline via browser Back", async () => {
    Object.defineProperty(document.documentElement, "scrollHeight", { value: 2000, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });
    window.history.replaceState(null, "", "/photos#library?y=350");
    stubPhotosFetch();
    renderPhotos();
    fireEvent.click(await screen.findByLabelText("one.jpg"));

    await waitFor(() => {
      expect(window.location.hash).toContain("p=");
    });
    expect(await screen.findByRole("dialog", { name: "one.jpg" })).toBeInTheDocument();
    expect(document.documentElement.hasAttribute("data-scroll-lock")).toBe(true);

    act(() => {
      window.history.back();
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
    expect(window.location.hash).toBe("#library?y=350");
    expect(screen.getByLabelText("one.jpg")).toBeInTheDocument();
    expect(document.documentElement.hasAttribute("data-scroll-lock")).toBe(false);
  });

  it("releases scroll lock when exiting lightbox on scrolled timeline via Close button", async () => {
    Object.defineProperty(document.documentElement, "scrollHeight", { value: 2000, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });
    window.history.replaceState(null, "", "/photos#library?y=350");
    stubPhotosFetch();
    renderPhotos();
    fireEvent.click(await screen.findByLabelText("one.jpg"));

    await waitFor(() => {
      expect(window.location.hash).toContain("p=");
    });
    expect(await screen.findByRole("dialog", { name: "one.jpg" })).toBeInTheDocument();
    expect(document.documentElement.hasAttribute("data-scroll-lock")).toBe(true);

    fireEvent.click(screen.getByLabelText("Close"));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
    expect(window.location.hash).toBe("#library?y=350");
    expect(screen.getByLabelText("one.jpg")).toBeInTheDocument();
    expect(document.documentElement.hasAttribute("data-scroll-lock")).toBe(false);
  });

  it("loads Favorites with favorites=true and shows favorited photos", async () => {
    const fetchMock = vi.fn(async (url) => {
      const u = String(url);
      if (u.endsWith("/drives")) {
        return new Response(JSON.stringify([{ id: "a", label: "Family" }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.includes("/photos/status")) {
        return new Response(JSON.stringify(STATUS_OK), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.includes("/photos?")) {
        const favoritedOnly = u.includes("favorites=true");
        const items = favoritedOnly
          ? [
              {
                drive_id: "a",
                path: "fav.jpg",
                name: "fav.jpg",
                taken_at: 1_700_000_000,
                thumb: "/tf",
                kind: "image",
                favorited: true,
              },
            ]
          : [
              {
                drive_id: "a",
                path: "other.jpg",
                name: "other.jpg",
                taken_at: 1_700_000_050,
                thumb: "/to",
                kind: "image",
                favorited: false,
              },
            ];
        return new Response(JSON.stringify({ items, next_offset: 1, has_more: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    renderPhotos();
    expect(await screen.findByLabelText("other.jpg")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: /Favorites/i }));

    expect(await screen.findByLabelText("fav.jpg")).toBeInTheDocument();
    // The outgoing page animates out, so wait for it to leave the DOM.
    await waitFor(() => expect(screen.queryByLabelText("other.jpg")).not.toBeInTheDocument());
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(([url]) => String(url).includes("favorites=true")),
      ).toBe(true);
    });
    expect(fetchMock.mock.calls.every(([url]) => !/favorites=1(?:&|$)/.test(String(url)))).toBe(
      true,
    );
  });

  it("explains an empty Favorites list", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => {
        const u = String(url);
        if (u.endsWith("/drives")) {
          return new Response(JSON.stringify([{ id: "a", label: "Family" }]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (u.includes("/photos/status")) {
          return new Response(JSON.stringify(STATUS_OK), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (u.includes("/photos?")) {
          return new Response(JSON.stringify({ items: [], next_offset: 0, has_more: false }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
      }),
    );
    renderPhotos();
    fireEvent.click(await screen.findByRole("radio", { name: /Favorites/i }));
    expect(await screen.findByText(/No favorites yet/i)).toBeInTheDocument();
    expect(screen.getByText(/tap the heart/i)).toBeInTheDocument();
  });

  it("shows one empty state when search and filters both match nothing", async () => {
    window.history.replaceState(null, "", "/photos#albums");
    stubPhotosFetch({ photosItems: [] });
    renderPhotos();
    // Smart album "Videos" applies the kind=video filter inside Albums.
    fireEvent.click(await screen.findByRole("button", { name: /Smart albums/i }));
    fireEvent.click(await screen.findByRole("option", { name: /^Videos$/i }));
    const noMatch = await screen.findByText(/No photos match these filters/i);
    // The Back chrome sits above the empty state, not under it.
    const chrome = document.querySelector("[data-slot=photos-detail-chrome]");
    const emptyStateEl = noMatch.closest("[data-slot=empty-state]");
    expect(chrome).toBeTruthy();
    expect(emptyStateEl).toBeTruthy();
    expect(
      /** @type {HTMLElement} */ (chrome).compareDocumentPosition(
        /** @type {Element} */ (emptyStateEl),
      ),
    ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);

    fireEvent.change(screen.getByLabelText(/Search photos/i), { target: { value: "fuji" } });

    const card = await screen.findByText(/with these filters on/i);
    // The outgoing page animates out; wait for it to leave the DOM.
    await waitFor(() => {
      expect(screen.queryByText(/No photos match these filters/i)).not.toBeInTheDocument();
      expect(document.querySelectorAll("[data-slot=empty-state]")).toHaveLength(1);
    });
    const emptyState = /** @type {HTMLElement} */ (card.closest("[data-slot=empty-state]"));
    expect(within(emptyState).getByRole("button", { name: /^Clear search$/i })).toBeInTheDocument();

    // Clearing the filters also clears the search, so the combined empty
    // state goes away and the normal grid (with its own empty state) returns.
    fireEvent.click(within(emptyState).getByRole("button", { name: /^Clear filters$/i }));
    await waitFor(() => {
      expect(screen.queryByText(/with these filters on/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/Try another word or clear the search/i)).not.toBeInTheDocument();
    });
    // The normal grid really came back, not just an empty page: this test
    // starts in Albums, whose own empty state is the positive assertion.
    expect(await screen.findByText(/No albums yet/i)).toBeInTheDocument();
  });

  it("keeps a smart album inside Albums, can save it as an album, and Back returns to the grid", async () => {
    window.history.replaceState(null, "", "/photos#albums");
    stubPhotosFetch();
    renderPhotos();

    fireEvent.click(await screen.findByRole("button", { name: /Smart albums/i }));
    fireEvent.click(await screen.findByRole("option", { name: /^Videos$/i }));

    // The Albums segment stays selected and the smart view gets its own chrome.
    expect(await screen.findByRole("button", { name: /^Back$/i })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /^Albums$/i })).toHaveAttribute("aria-checked", "true");
    const chrome = document.querySelector("[data-slot=photos-detail-chrome]");
    expect(chrome).toBeTruthy();
    expect(within(/** @type {HTMLElement} */ (chrome)).getByText("Videos")).toBeInTheDocument();
    await waitFor(() => {
      expect(
        vi.mocked(globalThis.fetch).mock.calls.some(([url]) =>
          String(url).includes("kind=video"),
        ),
      ).toBe(true);
    });

    // Save as album opens the New album modal seeded with the shown photos.
    fireEvent.click(
      within(/** @type {HTMLElement} */ (chrome)).getByRole("button", { name: /Save as album/i }),
    );
    const nameInput = await screen.findByLabelText(/Album name/i);
    expect(nameInput).toHaveValue("Videos");
    expect(screen.getByText(/Adds 2 selected photos/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^Create$/i }));
    await waitFor(() => {
      expect(
        vi.mocked(globalThis.fetch).mock.calls.some(
          ([url, init]) =>
            String(url).includes("/photos/albums") &&
            (init?.method || "GET").toUpperCase() === "POST",
        ),
      ).toBe(true);
    });

    // Back returns to the albums grid, not the library.
    fireEvent.click(await screen.findByRole("button", { name: /^Back$/i }));
    expect(await screen.findByRole("button", { name: /Smart albums/i })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /^Albums$/i })).toHaveAttribute("aria-checked", "true");
    await waitFor(() => expect(screen.queryByText("Videos")).not.toBeInTheDocument());
  });

  it("shows only the search empty state when a Favorites search matches nothing", async () => {
    stubPhotosFetch({ photosItems: [] });
    renderPhotos();
    fireEvent.click(await screen.findByRole("radio", { name: /Favorites/i }));
    expect(await screen.findByText(/No favorites yet/i)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/Search photos/i), { target: { value: "fuji" } });

    expect(await screen.findByText(/Nothing matched/i)).toBeInTheDocument();
    expect(screen.queryByText(/No favorites yet/i)).not.toBeInTheDocument();
    await waitFor(() => expect(document.querySelectorAll("[data-slot=empty-state]")).toHaveLength(1));
  });

  it("names the album when a search inside it matches nothing", async () => {
    window.history.replaceState(null, "", "/photos#albums");
    stubPhotosFetch({
      photosItems: [],
      albums: [
        {
          id: "al1",
          home_drive_id: "a",
          name: "Trips",
          item_count: 0,
          shared: false,
          cover_thumb: null,
        },
      ],
    });
    renderPhotos();
    fireEvent.click(await screen.findByRole("button", { name: /^Trips\b/i }));
    expect(await screen.findByText(/This album is empty/i)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/Search photos/i), { target: { value: "fuji" } });

    expect(await screen.findByText(/in this album/i)).toBeInTheDocument();
    expect(screen.queryByText(/This album is empty/i)).not.toBeInTheDocument();
    await waitFor(() => expect(document.querySelectorAll("[data-slot=empty-state]")).toHaveLength(1));
  });

  it("stays inside a real album when Clear filters is pressed on a no-match", async () => {
    window.history.replaceState(null, "", "/photos#albums");
    stubPhotosFetch({
      photosItems: [
        { drive_id: "a", path: "one.jpg", name: "one.jpg", taken_at: 1_700_000_000, thumb: "/t1", kind: "image" },
      ],
      albums: [
        { id: "al1", home_drive_id: "a", name: "Trips", item_count: 1, shared: false, cover_thumb: null },
      ],
    });
    // The shared stub ignores query params; make "fuji" genuinely match
    // nothing so the album's no-results state can be exercised.
    const baseFetch = /** @type {typeof fetch} */ (globalThis.fetch);
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      if (u.includes("/photos?") && u.includes("q=fuji")) {
        return new Response(JSON.stringify({ items: [], next_offset: 0, has_more: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return baseFetch(url, init);
    }));
    renderPhotos();
    fireEvent.click(await screen.findByRole("button", { name: /^Trips\b/i }));
    expect(await screen.findByRole("button", { name: /^Back$/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^Filters$/i }));
    fireEvent.click(await screen.findByRole("button", { name: /^Undated$/i }));
    fireEvent.click(await screen.findByRole("button", { name: /^Apply$/i }));
    fireEvent.change(screen.getByLabelText(/Search photos/i), { target: { value: "fuji" } });
    const noMatch = await screen.findByText(/in this album/i);
    const emptyState = /** @type {HTMLElement} */ (noMatch.closest("[data-slot=empty-state]"));
    fireEvent.click(within(emptyState).getByRole("button", { name: /^Clear filters$/i }));

    // The real album stays open with its photo; only filters and search clear.
    expect(await screen.findByRole("button", { name: /^Back$/i })).toBeInTheDocument();
    expect(await screen.findByLabelText(/one\.jpg/i)).toBeInTheDocument();
    expect(document.querySelector("[data-slot=photos-detail-chrome]")).toBeTruthy();
    expect(screen.queryByText(/in this album/i)).not.toBeInTheDocument();
  });

  it("shows an empty Favorites state even while photos indexing is busy", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => {
        const u = String(url);
        if (u.endsWith("/drives")) {
          return new Response(JSON.stringify([{ id: "a", label: "Family" }]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (u.includes("/photos/status")) {
          return new Response(JSON.stringify({ scanning: true, pending: 3, busy: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (u.includes("/photos?")) {
          return new Response(JSON.stringify({ items: [], next_offset: 0, has_more: false }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
      }),
    );
    renderPhotos();
    fireEvent.click(await screen.findByRole("radio", { name: /Favorites/i }));
    expect(await screen.findByText(/No favorites yet/i)).toBeInTheDocument();
  });

  it("offers Rescan drives when the library is idle and empty", async () => {
    const fetchMock = vi.fn(async (url, init = {}) => {
      const u = String(url);
      const method = (init.method || "GET").toUpperCase();
      if (u.includes("/auth/me") || u.endsWith("/auth/status")) {
        return new Response(JSON.stringify({ id: "1", username: "max", role: "admin", has_admin: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.includes("/setup")) {
        return new Response(JSON.stringify({ name: "Luna", setup_completed: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.endsWith("/drives")) {
        return new Response(JSON.stringify([{ id: "a", label: "Family" }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.includes("/photos/rescan") && method === "POST") {
        return new Response(JSON.stringify({ ok: true, queued: 1, busy: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.includes("/photos/status")) {
        return new Response(JSON.stringify(STATUS_OK), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.includes("/photos?")) {
        return new Response(JSON.stringify({ items: [], next_offset: 0, has_more: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    renderPhotos();
    expect(await screen.findByText(/No photos yet/i)).toBeInTheDocument();
    expect(screen.getByText(/Add pictures to a drive/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Rescan drives/i }));
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([url, init]) =>
            String(url).includes("/photos/rescan") &&
            (init?.method || "GET").toUpperCase() === "POST",
        ),
      ).toBe(true);
    });
  });

  it("refreshes photos queries once when busy ends", async () => {
    let busy = true;
    const fetchMock = vi.fn(async (url) => {
      const u = String(url);
      if (u.includes("/auth/me") || u.endsWith("/auth/status")) {
        return new Response(
          JSON.stringify({ id: "1", username: "max", role: "admin", has_admin: true }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (u.includes("/setup")) {
        return new Response(
          JSON.stringify({ name: "Luna", setup_completed: true }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (u.endsWith("/drives")) {
        return new Response(JSON.stringify([{ id: "a", label: "Family" }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.includes("/photos/status")) {
        return new Response(
          JSON.stringify({
            scanning: busy,
            pending: busy ? 2 : 0,
            busy,
            phase: busy ? "scanning" : "idle",
            found_count: busy ? 1 : 2,
            drive_id: busy ? "a" : null,
            drive_label: busy ? "Family" : null,
            last_error: null,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (u.includes("/photos?")) {
        return new Response(
          JSON.stringify({
            items: busy
              ? []
              : [
                  {
                    drive_id: "a",
                    path: "done.jpg",
                    name: "done.jpg",
                    taken_at: 1_700_000_000,
                    thumb: "/td",
                    kind: "image",
                  },
                ],
            next_offset: 0,
            has_more: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
    });
    render(
      <ToastProvider>
      <QueryClientProvider client={client}>
        <FileOpsProvider>
        <MemoryRouter>
          <AuthProvider>
            <PhotosPage />
          </AuthProvider>
        </MemoryRouter>
        </FileOpsProvider>
      </QueryClientProvider>
      </ToastProvider>,
    );
    expect(await screen.findByText(/Looking through your drives/i)).toBeInTheDocument();
    // Wait until indexing status is live so wasIndexingRef is armed; otherwise
    // flipping busy before the first status resolve skips the final refresh.
    expect(await screen.findByText(/Found 1 photo on Family/i)).toBeInTheDocument();
    const photosCallsWhileBusy = fetchMock.mock.calls.filter(([url]) =>
      String(url).includes("/photos?"),
    ).length;

    busy = false;
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["photos-status"] });
    });

    expect(await screen.findByLabelText("done.jpg")).toBeInTheDocument();
    await waitFor(() => {
      const photosCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes("/photos?"));
      expect(photosCalls.length).toBeGreaterThan(photosCallsWhileBusy);
    });
  });

  it("shows a placeholder hint on the New album name field", async () => {
    window.history.replaceState(null, "", "/photos#albums");
    stubPhotosFetch();
    renderPhotos();
    expect(await screen.findByText(/No albums yet/i)).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole("button", { name: /New album/i })[0]);

    expect(await screen.findByRole("heading", { name: "New album" })).toBeInTheDocument();
    expect(screen.getByLabelText(/Album name/i)).toHaveAttribute(
      "placeholder",
      "e.g. Family Trip to Beijing",
    );
  });

  it("renders Add to album modal with search, selection, and outline Cancel", async () => {
    stubPhotosFetch({
      albums: [
        {
          id: "alb1",
          home_drive_id: "a",
          name: "test",
          item_count: 0,
          shared: false,
        },
        {
          id: "alb2",
          home_drive_id: "a",
          name: "Vacation",
          item_count: 2,
          shared: false,
        },
      ],
    });
    renderPhotos();
    const photo = await screen.findByLabelText("one.jpg");
    fireEvent.click(photo);

    const addToAlbumBtn = await screen.findByRole("button", { name: /Add to album/i });
    fireEvent.click(addToAlbumBtn);

    expect(await screen.findByRole("heading", { name: "Add to album" })).toBeInTheDocument();
    expect(await screen.findByLabelText(/Search albums/i)).toBeInTheDocument();
    expect(await screen.findByRole("checkbox", { name: /test/i })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: /Vacation/i })).toBeInTheDocument();

    const applyBtn = screen.getByRole("button", { name: /^Apply$/i });
    expect(applyBtn).toBeDisabled();

    const cancelBtn = screen.getByRole("button", { name: "Cancel" });
    expect(cancelBtn).toBeInTheDocument();
    expect(cancelBtn.className).toContain("border-2");
    expect(cancelBtn.className).toContain("border-primary");

    fireEvent.click(cancelBtn);
    await waitFor(() => {
      expect(screen.queryByRole("heading", { name: "Add to album" })).not.toBeInTheDocument();
    });
  });

  it("adds a photo to the selected album and closes the modal", async () => {
    const albums = [
      {
        id: "alb1",
        home_drive_id: "a",
        name: "test",
        item_count: 0,
        shared: false,
      },
    ];
    const fetchMock = vi.fn(async (url, init = {}) => {
      const u = String(url);
      const method = (init.method || "GET").toUpperCase();
      if (u.endsWith("/drives")) {
        return new Response(JSON.stringify([{ id: "a", label: "Family" }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.includes("/photos/status")) {
        return new Response(JSON.stringify(STATUS_OK), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.includes("/photos/albums/a/alb1/items") && method === "POST") {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.includes("/photos/albums") && method === "GET") {
        return new Response(JSON.stringify(albums), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.includes("/photos?")) {
        return new Response(
          JSON.stringify({
            items: [
              {
                drive_id: "a",
                path: "one.jpg",
                name: "one.jpg",
                taken_at: 1_700_000_000,
                thumb: "/t1",
                kind: "image",
              },
            ],
            next_offset: 1,
            has_more: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    renderPhotos();
    fireEvent.click(await screen.findByLabelText("one.jpg"));
    fireEvent.click(await screen.findByRole("button", { name: /Add to album/i }));

    expect(await screen.findByRole("heading", { name: "Add to album" })).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("checkbox", { name: /test/i }));
    fireEvent.click(screen.getByRole("button", { name: /^Apply$/i }));

    await waitFor(() => {
      const post = fetchMock.mock.calls.find(
        ([url, init]) =>
          String(url).includes("/photos/albums/a/alb1/items")
          && (init?.method || "GET").toUpperCase() === "POST",
      );
      expect(post).toBeTruthy();
      expect(JSON.parse(String(post[1].body))).toEqual({
        items: [{ drive_id: "a", path: "one.jpg" }],
      });
    });

    await waitFor(() => {
      expect(screen.queryByRole("heading", { name: "Add to album" })).not.toBeInTheDocument();
    });
  });

  it("shows a delete control on album cards and removes the album after confirm", async () => {
    const album = {
      id: "alb1",
      home_drive_id: "a",
      name: "Vacation",
      item_count: 2,
      shared: false,
    };
    let albumsList = [album];
    const fetchMock = vi.fn(async (url, init = {}) => {
      const u = String(url);
      const method = (init.method || "GET").toUpperCase();
      if (u.endsWith("/drives")) {
        return new Response(JSON.stringify([{ id: "a", label: "Family" }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.includes("/photos/status")) {
        return new Response(JSON.stringify(STATUS_OK), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.includes("/photos/albums/a/alb1") && method === "DELETE") {
        albumsList = [];
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.includes("/photos/albums") && method === "GET") {
        return new Response(JSON.stringify(albumsList), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.includes("/photos?")) {
        return new Response(JSON.stringify({ items: [], next_offset: 0, has_more: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    window.history.replaceState(null, "", "/photos#albums");
    const user = userEvent.setup();
    renderPhotos();

    expect(await screen.findByText("Vacation")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Share album Vacation" })).toBeInTheDocument();
    const deleteBtn = screen.getByRole("button", { name: "Delete album Vacation" });
    expect(deleteBtn.className).toMatch(/shrink-0/);
    await user.click(deleteBtn);

    expect(await screen.findByRole("heading", { name: "Delete album?" })).toBeInTheDocument();
    expect(
      screen.getByText(/Its photos stay in your library\. Everyone it is shared with loses access/i),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /^Delete album$/i }));

    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([url, init]) =>
            String(url).includes("/photos/albums/a/alb1") &&
            (init?.method || "GET").toUpperCase() === "DELETE",
        ),
      ).toBe(true);
    });
    await waitFor(() => {
      expect(screen.queryByText("Vacation")).not.toBeInTheDocument();
    });
    expect(await screen.findByText(/No albums yet/i)).toBeInTheDocument();
  });

  it("keeps the album when delete is cancelled", async () => {
    const album = {
      id: "alb1",
      home_drive_id: "a",
      name: "Keep me",
      item_count: 0,
      shared: false,
    };
    const fetchMock = vi.fn(async (url) => {
      const u = String(url);
      if (u.endsWith("/drives")) {
        return new Response(JSON.stringify([{ id: "a", label: "Family" }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.includes("/photos/status")) {
        return new Response(JSON.stringify(STATUS_OK), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.includes("/photos/albums")) {
        return new Response(JSON.stringify([album]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.includes("/photos?")) {
        return new Response(JSON.stringify({ items: [], next_offset: 0, has_more: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    window.history.replaceState(null, "", "/photos#albums");
    const user = userEvent.setup();
    renderPhotos();

    expect(await screen.findByText("Keep me")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Delete album Keep me" }));
    expect(await screen.findByRole("heading", { name: "Delete album?" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^Cancel$/i }));

    await waitFor(() => {
      expect(screen.queryByRole("heading", { name: "Delete album?" })).not.toBeInTheDocument();
    });
    expect(screen.getByText("Keep me")).toBeInTheDocument();
    expect(
      fetchMock.mock.calls.every((call) => {
        /** @type {any} */
        const c = call;
        return ((c[1]?.method) || "GET").toUpperCase() !== "DELETE";
      }),
    ).toBe(true);
  });

  it.each([
    { role: "admin", myCaps: "full+share", canMakeLink: true },
    { role: "user", myCaps: "view+share", canMakeLink: true },
    { role: "user", myCaps: "view", canMakeLink: false },
  ])("opens album sharing from the card with $myCaps", async ({ role, myCaps, canMakeLink }) => {
    const album = {
      id: "alb-share",
      home_drive_id: "a",
      name: "Shared Moments",
      item_count: 5,
      cover_thumb: "/thumb",
    };
    const fetchMock = vi.fn(async (url) => {
      const u = String(url);
      if (u.includes("/auth/me") || u.endsWith("/auth/status")) {
        return Response.json({ id: "u1", username: "sam", role, has_admin: true });
      }
      if (u.endsWith("/drives")) {
        return new Response(JSON.stringify([{ id: "a", label: "Drive A" }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.includes("/photos/status")) {
        return new Response(JSON.stringify(STATUS_OK), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.includes("/api/v1/access/subject")) {
        return new Response(
          JSON.stringify({
            subject: {
              kind: "album",
              drive_id: "a",
              path: "",
              album_id: "alb-share",
              is_file: false,
              exists: true,
              name: "Shared Moments",
              item_count: 5,
            },
            my_caps: myCaps,
            members: [],
            links: [
              {
                id: "lnk-1",
                caps: "view+upload",
                has_password: false,
                expires_at: null,
                created_at: 1,
                created_by: "u1",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (u.includes("/users/directory")) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.includes("/photos/albums")) {
        return new Response(JSON.stringify([album]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.includes("/photos?")) {
        return new Response(JSON.stringify({ items: [], next_offset: 0, has_more: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    window.history.replaceState(null, "", "/photos#albums");
    const user = userEvent.setup();
    renderPhotos();

    expect(await screen.findByText("Shared Moments")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Share album Shared Moments" }));

    expect(await screen.findByRole("heading", { name: "Sharing" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "People" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Links" })).toBeInTheDocument();
    if (canMakeLink) {
      expect(screen.getByRole("button", { name: /New link/i })).toBeInTheDocument();
    } else {
      expect(screen.queryByRole("button", { name: /New link|Copy link/i })).not.toBeInTheDocument();
    }
    if (role === "user") {
      expect(screen.queryByRole("button", { name: /Rename album|Delete album/i })).not.toBeInTheDocument();
    }
    expect(await screen.findByText(/Can view \+ add photos/)).toBeInTheDocument();
  });

  it("labels the album card's button Share but keeps the album in its accessible name", async () => {
    stubPhotosFetch({
      albums: [{ id: "alb-label", home_drive_id: "a", name: "Summer", item_count: 3 }],
    });
    window.history.replaceState(null, "", "/photos#albums");
    renderPhotos();

    expect(await screen.findByText("Summer")).toBeInTheDocument();
    const share = screen.getByRole("button", { name: "Share album Summer" });
    // The visible label lost "album"; the accessible name keeps it so the
    // card's other buttons stay distinguishable.
    expect(share).toHaveTextContent(/^Share$/);
  });

  it("shows a dismissable On this day pill that opens a filter view", async () => {
    localStorage.clear();
    const fetchMock = vi.fn(async (url) => {
      const u = String(url);
      if (u.includes("/auth/me") || u.endsWith("/auth/status")) {
        return new Response(
          JSON.stringify({ id: "1", username: "max", role: "admin", has_admin: true }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (u.includes("/setup")) {
        return new Response(
          JSON.stringify({ name: "Luna", setup_completed: true }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (u.endsWith("/drives")) {
        return new Response(JSON.stringify([{ id: "a", label: "Family" }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.includes("/photos/status")) {
        return new Response(JSON.stringify(STATUS_OK), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.includes("/photos?")) {
        const items = u.includes("month_day=")
          ? [
              {
                drive_id: "a",
                path: "memory.jpg",
                name: "memory.jpg",
                taken_at: 1_647_216_000,
                thumb: "/tm",
                kind: "image",
              },
            ]
          : [
              {
                drive_id: "a",
                path: "one.jpg",
                name: "one.jpg",
                taken_at: 1_700_000_000,
                thumb: "/t1",
                kind: "image",
              },
            ];
        return new Response(
          JSON.stringify({ items, next_offset: items.length, has_more: false }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    renderPhotos();

    // The pill appears once the probe finds photos from previous years.
    const openBtn = await screen.findByRole("button", { name: /On this day · 1 photo/i });
    expect(screen.getByRole("button", { name: /Dismiss On this day/i })).toBeInTheDocument();

    // It opens a filter view: chrome label, deep link, only memory photos.
    fireEvent.click(openBtn);
    expect(await screen.findByLabelText("memory.jpg")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByLabelText("one.jpg")).not.toBeInTheDocument());
    const chrome = document.querySelector("[data-slot=photos-detail-chrome]");
    expect(chrome).toBeTruthy();
    expect(
      within(/** @type {HTMLElement} */ (chrome)).getByText("On this day"),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(window.location.hash).toBe("#onthisday");
    });

    // A filter view offers Save as album, prefilled with the view name.
    fireEvent.click(
      within(/** @type {HTMLElement} */ (chrome)).getByRole("button", {
        name: /Save as album/i,
      }),
    );
    expect(await screen.findByLabelText(/Album name/i)).toHaveValue("On this day");
    fireEvent.click(screen.getByRole("button", { name: /^Cancel$/i }));

    // It rides the same rail as other filters: the chip can dismiss the view.
    fireEvent.click(
      await screen.findByRole("button", { name: /Remove filter On this day/i }),
    );
    expect(await screen.findByLabelText("one.jpg")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByLabelText("memory.jpg")).not.toBeInTheDocument());

    // Reopen, then Back also returns to the library and the pill comes back.
    fireEvent.click(
      await screen.findByRole("button", { name: /On this day · 1 photo/i }),
    );
    expect(await screen.findByLabelText("memory.jpg")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: /^Back$/i }));
    expect(
      await screen.findByRole("button", { name: /On this day · 1 photo/i }),
    ).toBeInTheDocument();

    // Dismiss hides it for the rest of the day.
    fireEvent.click(screen.getByRole("button", { name: /Dismiss On this day/i }));
    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: /On this day ·/i }),
      ).not.toBeInTheDocument();
    });
  });

  it("offers a retry when a cached Duplicates refresh fails", async () => {
    window.history.replaceState(null, "", "/photos#albums");
    stubPhotosFetch();
    const baseFetch = globalThis.fetch;
    let fail = false;
    let calls = 0;
    const fetchMock = vi.fn(async (url, init) => {
      const u = String(url);
      if (u.includes("/photos/duplicates")) {
        calls += 1;
        if (fail) throw new TypeError("Failed to fetch");
        return new Response(JSON.stringify({ groups: [{
          key: "g1",
          name: "one.jpg",
          items: [
            { drive_id: "a", path: "one.jpg", name: "one.jpg", taken_at: 1, thumb: "/t", kind: "image" },
            { drive_id: "b", path: "copy.jpg", name: "one.jpg", taken_at: 2, thumb: "/t", kind: "image" },
          ],
        }] }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return baseFetch(url, init);
    });
    vi.stubGlobal("fetch", fetchMock);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const user = userEvent.setup();
    renderPhotos({ client });

    fireEvent.click(await screen.findByRole("button", { name: /Smart albums/i }));
    fireEvent.click(await screen.findByRole("option", { name: /Possible duplicates/i }));
    expect(await screen.findByText(/one.jpg · 2 copies/i)).toBeInTheDocument();

    fail = true;
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["photos-duplicates"] });
    });
    expect(await screen.findByText(/Couldn't check for duplicates/i)).toBeInTheDocument();
    expect(screen.getByText(/one.jpg · 2 copies/i)).toBeInTheDocument();
    expect(screen.queryByText("Couldn't reach Luna")).not.toBeInTheDocument();
    const before = calls;

    fail = false;
    await user.click(screen.getByRole("button", { name: "Try again" }));

    await waitFor(() =>
      expect(screen.queryByText(/Couldn't check for duplicates/i)).not.toBeInTheDocument(),
    );
    expect(calls).toBeGreaterThan(before);
  });

  it("offers a retry when the album list fails", async () => {
    stubPhotosFetch({
      albums: [{ id: "al1", home_drive_id: "a", name: "Trip", item_count: 1 }],
    });
    const baseFetch = globalThis.fetch;
    let fail = true;
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      if (u.includes("/photos/albums") && fail) throw new TypeError("Failed to fetch");
      return baseFetch(url, init);
    }));
    window.history.replaceState(null, "", "/photos#albums");
    const user = userEvent.setup();
    renderPhotos();

    expect(await screen.findByText("Couldn't load albums")).toBeInTheDocument();
    expect(screen.queryByText("No albums yet")).not.toBeInTheDocument();

    fail = false;
    await user.click(screen.getByRole("button", { name: "Try again" }));

    expect(await screen.findByRole("button", { name: /^Trip/ })).toBeInTheDocument();
  });

  it("keeps a working Albums grid when the background photo list fails offline", async () => {
    stubPhotosFetch({ albums: [{ id: "al1", home_drive_id: "a", name: "Trip", item_count: 1 }] });
    const baseFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (url, init) => {
      if (String(url).startsWith("/api/v1/photos?")) throw new TypeError("Failed to fetch");
      return baseFetch(url, init);
    });
    vi.stubGlobal("fetch", fetchMock);
    window.history.replaceState(null, "", "/photos#albums");
    renderPhotos();

    await screen.findByRole("button", { name: /^Trip/ });
    await waitFor(() => expect(fetchMock.mock.calls.some(
      ([url]) => String(url).startsWith("/api/v1/photos?"),
    )).toBe(true));
    expect(screen.queryByText("Couldn't reach Luna")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Trip/ })).toBeInTheDocument();
  });

  it("keeps a bare album deep link while the album lookup is pending", async () => {
    let releaseAlbums;
    const albumsHold = new Promise((resolve) => { releaseAlbums = resolve; });
    stubPhotosFetch({
      albums: [{ id: "al1", home_drive_id: "a", name: "Trip", item_count: 1 }],
      albumsHold,
      photosHold: new Promise(() => {}),
    });
    window.history.replaceState(null, "", "/photos#albums/a/al1");
    renderPhotos();

    expect(window.location.hash).toBe("#albums/a/al1");

    await act(async () => { releaseAlbums(); });

    expect(await screen.findByText("Trip")).toBeInTheDocument();
    expect(window.location.hash).toBe("#albums/a/al1");
  });

  it("refreshes the Library timeline on an identical idle status poll", async () => {
    stubPhotosFetch();
    const baseFetch = globalThis.fetch;
    let timelineCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      if (u.includes("/photos?") && !u.includes("month_day=")) timelineCalls += 1;
      return baseFetch(url, init);
    }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client });
    expect(await screen.findByLabelText("one.jpg")).toBeInTheDocument();
    const before = timelineCalls;

    // A restore can finish between two idle polls, leaving every Member-visible
    // status field identical; only the poll tick can mark a completed index.
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["photos-status"] });
    });

    await waitFor(() => expect(timelineCalls).toBeGreaterThan(before));
  });

  it("refreshes a paged timeline once after an idle poll, then ignores the next idle poll", async () => {
    // The sentinel must not page on its own: this test holds the later page
    // until a date jump asks for it, with page one already cached.
    vi.stubGlobal("IntersectionObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    stubPhotosFetch();
    const baseFetch = globalThis.fetch;
    let releaseNextPage;
    const nextPageHold = new Promise((resolve) => { releaseNextPage = resolve; });
    let firstPageCalls = 0;
    let laterPageCalls = 0;
    const fetchMock = vi.fn(async (url, init) => {
      const u = String(url);
      if (u.startsWith("/api/v1/photos?")) {
        const offset = Number(new URL(u, "http://luna.local").searchParams.get("offset"));
        if (offset === 0) {
          firstPageCalls += 1;
          return new Response(JSON.stringify({
            items: [{
              drive_id: "a", path: "one.jpg", name: "one.jpg",
              taken_at: 1_700_000_000, thumb: "/t1", kind: "image",
            }],
            next_offset: 1, has_more: true,
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        laterPageCalls += 1;
        await nextPageHold;
        return new Response(JSON.stringify({
          items: [{
            drive_id: "a", path: "two.jpg", name: "two.jpg",
            taken_at: 1_699_000_000, thumb: "/t2", kind: "image",
          }],
          next_offset: 2, has_more: false,
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return baseFetch(url, init);
    });
    vi.stubGlobal("fetch", fetchMock);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const user = userEvent.setup();
    renderPhotos({ client });

    // Page one lands first, and its look-ahead starts the held later request.
    expect(await screen.findByLabelText("one.jpg")).toBeInTheDocument();
    expect(firstPageCalls).toBe(1);
    await waitFor(() => expect(laterPageCalls).toBe(1));

    await user.click(screen.getByRole("button", { name: "More options" }));
    await user.click(await screen.findByRole("menuitem", { name: "Jump to a day" }));
    fireEvent.change(screen.getByLabelText("Day to jump to"), {
      target: { value: "2020-01-01" },
    });
    // The jump's fetchNextPage consumes the held page with cached data present.
    expect(await screen.findByText("Loading more…")).toBeInTheDocument();
    const firstBeforeTick = firstPageCalls;

    // A tick during the next-page fetch only marks the pages stale. It must
    // not restart page one while page two is still on its way.
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["photos-status"] });
    });
    expect(firstPageCalls).toBe(firstBeforeTick);

    await act(async () => { releaseNextPage(); });
    expect(await screen.findByLabelText("two.jpg")).toBeInTheDocument();
    // Once both pages are here, the queued tick earns exactly one refresh, so
    // a restore that landed between polls can appear in the loaded timeline.
    await waitFor(() => expect(firstPageCalls).toBe(firstBeforeTick + 1));
    const afterRefresh = firstPageCalls;

    // A second, identical idle poll must not start another full reload.
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["photos-status"] });
    });
    expect(firstPageCalls).toBe(afterRefresh);
  });

  it("keeps Try again for a failed next page after a queued idle refresh", async () => {
    // The poll lands while the next page is in flight, so it only queues a
    // refresh. That queued refresh must not clear the failed page's error as
    // soon as the request settles: a pending deep link would retry it alone.
    vi.stubGlobal("IntersectionObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    stubPhotosFetch();
    const baseFetch = globalThis.fetch;
    const p = `${encodeURIComponent("b")}|${encodeURIComponent("older.jpg")}`;
    window.history.replaceState(null, "", `/photos#library?p=${p}`);
    let releaseNext;
    const nextHold = new Promise((resolve) => { releaseNext = resolve; });
    let failNext = true;
    let firstPageCalls = 0;
    const fetchMock = vi.fn(async (url, init) => {
      const u = String(url);
      if (u.startsWith("/api/v1/photos?") && !u.includes("month_day=")) {
        const offset = Number(new URL(u, "http://luna.local").searchParams.get("offset"));
        if (offset === 0) {
          firstPageCalls += 1;
          return new Response(JSON.stringify({
            items: [{
              drive_id: "a", path: "recent.jpg", name: "recent.jpg",
              taken_at: 1_700_000_000, thumb: "/t1", kind: "image",
            }],
            next_offset: 1, has_more: true,
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        await nextHold;
        if (failNext) throw new TypeError("Failed to fetch");
        return new Response(JSON.stringify({
          items: [{
            drive_id: "b", path: "older.jpg", name: "older.jpg",
            taken_at: 946_684_800, thumb: "/t0", kind: "image",
          }],
          next_offset: offset + 1, has_more: false,
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return baseFetch(url, init);
    });
    vi.stubGlobal("fetch", fetchMock);
    const realNextCalls = () => fetchMock.mock.calls.filter(([url]) => {
      const u = String(url);
      return u.startsWith("/api/v1/photos?")
        && !u.includes("month_day=")
        && Number(new URL(u, "http://luna.local").searchParams.get("offset")) > 0;
    }).length;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const user = userEvent.setup();
    renderPhotos({ client });

    expect(await screen.findByLabelText("recent.jpg")).toBeInTheDocument();
    await waitFor(() => expect(realNextCalls()).toBe(1));
    // Let React render and process the poll while the page is still held;
    // otherwise the completion is handled after the failure instead of during
    // the in-flight request.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    const firstBeforeTick = firstPageCalls;

    await act(async () => {
      await client.invalidateQueries({ queryKey: ["photos-status"] });
    });
    await act(async () => { releaseNext(); });
    expect(await screen.findByText(/Couldn't reach Luna\. Check this device/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
    const nextAfterFailure = realNextCalls();
    expect(firstPageCalls).toBe(firstBeforeTick);
    expect(realNextCalls()).toBe(nextAfterFailure);

    failNext = false;
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(realNextCalls()).toBeGreaterThan(nextAfterFailure));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument());
  });

  it("does not rescan duplicates on repeated identical idle polls", async () => {
    stubPhotosFetch();
    const baseFetch = globalThis.fetch;
    let duplicateCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      if (String(url).includes("/photos/duplicates")) duplicateCalls += 1;
      return baseFetch(url, init);
    }));
    window.history.replaceState(null, "", "/photos#albums");
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client });

    fireEvent.click(await screen.findByRole("button", { name: /Smart albums/i }));
    fireEvent.click(await screen.findByRole("option", { name: /Possible duplicates/i }));
    await waitFor(() => expect(duplicateCalls).toBeGreaterThan(0));
    const before = duplicateCalls;

    await act(async () => {
      await client.invalidateQueries({ queryKey: ["photos-status"] });
    });
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["photos-status"] });
    });

    expect(duplicateCalls).toBe(before);
  });

  it("retries only the unfinished photos after a partial bulk trash", async () => {
    window.history.replaceState(null, "", "/photos#library");
    stubPhotosFetch();
    const baseFetch = globalThis.fetch;
    /** @type {string[]} */
    const deleted = [];
    let failTwo = true;
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      if ((init?.method || "GET").toUpperCase() === "DELETE" && u.includes("?path=")) {
        const path = new URL(u, "http://luna.local").searchParams.get("path");
        if (path === "two.jpg" && failTwo) {
          return new Response(JSON.stringify({ error: "Couldn't move it" }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          });
        }
        deleted.push(path);
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(client, "invalidateQueries");
    renderPhotos({ client });

    fireEvent.contextMenu(await screen.findByLabelText("one.jpg"));
    fireEvent.click(screen.getByLabelText("two.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    const beforeInvalidations = invalidate.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));

    await waitFor(() =>
      expect(screen.getByText(/Luna will move 1 items to Trash/)).toBeInTheDocument(),
    );
    expect(deleted).toEqual(["one.jpg"]);
    expect(invalidate.mock.calls.slice(beforeInvalidations).some(
      ([filters]) => filters?.queryKey?.[0] === "photos-albums",
    )).toBe(true);

    failTwo = false;
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(deleted).toEqual(["one.jpg", "two.jpg"]));
  });

  it("does not retry a photo whose lost delete response still landed in Trash", async () => {
    window.history.replaceState(null, "", "/photos#library");
    stubPhotosFetch({
      photosItems: [
        { drive_id: "a", path: "one.jpg", name: "one.jpg", taken_at: 1_700_000_000, thumb: "/t1", kind: "image" },
        { drive_id: "a", path: "two.jpg", name: "two.jpg", taken_at: 1_700_000_100, thumb: "/t2", kind: "image" },
        { drive_id: "a", path: "three.jpg", name: "three.jpg", taken_at: 1_700_000_200, thumb: "/t3", kind: "image" },
      ],
    });
    const baseFetch = globalThis.fetch;
    /** @type {string[]} */
    const deleted = [];
    /** @type {{name: string, original_path: string, kind: string}[]} */
    const trashEntries = [];
    let dropTwoResponse = true;
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      if (u.includes(".luna-trash")) {
        return new Response(JSON.stringify(trashEntries), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if ((init?.method || "GET").toUpperCase() === "GET" && u.includes("/files/stat?")) {
        const path = new URL(u, "http://luna.local").searchParams.get("path");
        if (path === "two.jpg") {
          // The lost delete did land: lunad stats the original path and answers
          // its `not_found` 404, and the Trash listing gains a new entry for it.
          return new Response(JSON.stringify({
            error: "Luna can't find that file or folder.", code: "not_found",
          }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          });
        }
      }
      if ((init?.method || "GET").toUpperCase() === "DELETE" && u.includes("?path=")) {
        const path = new URL(u, "http://luna.local").searchParams.get("path");
        deleted.push(path);
        if (path === "two.jpg" && dropTwoResponse) {
          // Luna moved it, but the connection dropped before the answer arrived.
          // The entry is new relative to the batch's start snapshot, so the
          // lost response can be reconciled without retrying two.jpg.
          trashEntries.push({ name: "1710000000-two.jpg", original_path: "two.jpg", kind: "file" });
          throw new TypeError("Failed to fetch");
        }
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client });

    fireEvent.contextMenu(await screen.findByLabelText("one.jpg"));
    fireEvent.click(screen.getByLabelText("two.jpg"));
    fireEvent.click(screen.getByLabelText("three.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));

    await waitFor(() => expect(deleted).toEqual(["one.jpg", "two.jpg"]));
    // The retry list starts at three.jpg, never at the already-trashed two.jpg.
    await waitFor(() =>
      expect(screen.getByText(/Luna will move 1 items to Trash/)).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(deleted).toEqual(["one.jpg", "two.jpg", "three.jpg"]));
  });

  it("reconciles a lost delete on retry with the batch's original Trash snapshot", async () => {
    window.history.replaceState(null, "", "/photos#library");
    stubPhotosFetch({
      photosItems: [
        { drive_id: "a", path: "one.jpg", name: "one.jpg", taken_at: 1_700_000_000, thumb: "/t1", kind: "image" },
        { drive_id: "a", path: "two.jpg", name: "two.jpg", taken_at: 1_700_000_100, thumb: "/t2", kind: "image" },
        { drive_id: "a", path: "three.jpg", name: "three.jpg", taken_at: 1_700_000_200, thumb: "/t3", kind: "image" },
      ],
    });
    const baseFetch = globalThis.fetch;
    /** @type {string[]} */
    const deleted = [];
    /** @type {{name: string, original_path: string, kind: string}[]} */
    const trashEntries = [];
    let probes = 0;
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      const method = (init?.method || "GET").toUpperCase();
      if (u.includes(".luna-trash")) {
        return new Response(JSON.stringify(trashEntries), {
          status: 200, headers: { "Content-Type": "application/json" },
        });
      }
      if (method === "GET" && u.includes("/files/stat?")) {
        const path = new URL(u, "http://luna.local").searchParams.get("path");
        if (path === "two.jpg") {
          probes += 1;
          // The first reconciliation probe is lost too, so the landed delete
          // stays in the retry list. The retry's probe can then answer.
          if (probes === 1) throw new TypeError("Failed to fetch");
          return new Response(JSON.stringify({
            error: "Luna can't find that file or folder.", code: "not_found",
          }), {
            status: 404, headers: { "Content-Type": "application/json" },
          });
        }
      }
      if (method === "DELETE" && u.includes("?path=")) {
        const path = new URL(u, "http://luna.local").searchParams.get("path");
        deleted.push(path);
        if (path === "two.jpg") {
          if (trashEntries.length === 0) {
            // The first delete landed but its answer never arrived.
            trashEntries.push({ name: "1710000000-two.jpg", original_path: "two.jpg", kind: "file" });
            throw new TypeError("Failed to fetch");
          }
          // A stray retry DELETE would hit the already-emptied path and get
          // 404; the pre-delete probe is what keeps it from being sent.
          return new Response(JSON.stringify({
            error: "Luna can't find that file or folder.", code: "not_found",
          }), {
            status: 404, headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client });

    fireEvent.contextMenu(await screen.findByLabelText("one.jpg"));
    fireEvent.click(screen.getByLabelText("two.jpg"));
    fireEvent.click(screen.getByLabelText("three.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));

    await waitFor(() => expect(deleted).toEqual(["one.jpg", "two.jpg"]));
    // The lost probe leaves two.jpg in the retry list with three.jpg.
    await waitFor(() =>
      expect(screen.getByText(/Luna will move 2 items to Trash/)).toBeInTheDocument(),
    );

    // The retry must compare against the snapshot taken before the FIRST
    // delete. Re-listing Trash here would make the entry from that delete look
    // preexisting, so the 404 would never reconcile and two.jpg would strand
    // the batch on every later retry. It also probes before deleting: a second
    // DELETE at a path another client has since reused would move their file.
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(deleted).toEqual(["one.jpg", "two.jpg", "three.jpg"]));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Move selected to trash?" })).not.toBeInTheDocument(),
    );
  });

  it.each([
    ["an unknown drive", { error: "Luna can't find this drive.", code: "unknown_drive" }],
    ["a 404 with no code", { error: "missing" }],
  ])("keeps a photo whose Trash probe finds %s in the retry list", async (_label, statBody) => {
    window.history.replaceState(null, "", "/photos#library");
    stubPhotosFetch({
      photosItems: [
        { drive_id: "a", path: "one.jpg", name: "one.jpg", taken_at: 1_700_000_000, thumb: "/t1", kind: "image" },
        { drive_id: "a", path: "two.jpg", name: "two.jpg", taken_at: 1_700_000_100, thumb: "/t2", kind: "image" },
        { drive_id: "a", path: "three.jpg", name: "three.jpg", taken_at: 1_700_000_200, thumb: "/t3", kind: "image" },
      ],
    });
    const baseFetch = globalThis.fetch;
    /** @type {string[]} */
    const deleted = [];
    let dropTwoResponse = true;
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      if ((init?.method || "GET").toUpperCase() === "GET" && u.includes("/files/stat?")) {
        const path = new URL(u, "http://luna.local").searchParams.get("path");
        if (path === "two.jpg") {
          // A 404 that is not lunad's `not_found` does not prove the photo
          // moved — an unplugged drive answers 404 too.
          return new Response(JSON.stringify(statBody), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          });
        }
      }
      if ((init?.method || "GET").toUpperCase() === "DELETE" && u.includes("?path=")) {
        const path = new URL(u, "http://luna.local").searchParams.get("path");
        deleted.push(path);
        if (path === "two.jpg" && dropTwoResponse) throw new TypeError("Failed to fetch");
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client });

    fireEvent.contextMenu(await screen.findByLabelText("one.jpg"));
    fireEvent.click(screen.getByLabelText("two.jpg"));
    fireEvent.click(screen.getByLabelText("three.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));

    await waitFor(() => expect(deleted).toEqual(["one.jpg", "two.jpg"]));
    // two.jpg stays in the retry list with three.jpg: the probe was ambiguous.
    await waitFor(() =>
      expect(screen.getByText(/Luna will move 2 items to Trash/)).toBeInTheDocument(),
    );
    expect(screen.getByText("Couldn't reach Luna. Check this device's connection and try again.")).toBeInTheDocument();
    dropTwoResponse = false;
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(deleted).toEqual(["one.jpg", "two.jpg", "two.jpg", "three.jpg"]));
  });

  it("finishes a batch with success when the last delete's response is lost", async () => {
    window.history.replaceState(null, "", "/photos#library");
    stubPhotosFetch({
      photosItems: [
        { drive_id: "a", path: "one.jpg", name: "one.jpg", taken_at: 1_700_000_000, thumb: "/t1", kind: "image" },
        { drive_id: "a", path: "two.jpg", name: "two.jpg", taken_at: 1_700_000_100, thumb: "/t2", kind: "image" },
      ],
    });
    const baseFetch = globalThis.fetch;
    /** @type {string[]} */
    const deleted = [];
    /** @type {{name: string, original_path: string, kind: string}[]} */
    const trashEntries = [];
    let dropTwoResponse = true;
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      if (u.includes(".luna-trash")) {
        return new Response(JSON.stringify(trashEntries), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if ((init?.method || "GET").toUpperCase() === "GET" && u.includes("/files/stat?")) {
        const path = new URL(u, "http://luna.local").searchParams.get("path");
        if (path === "two.jpg") {
          // The last delete landed: the original path is gone and Trash has a
          // new entry for it, even though only its response was lost.
          return new Response(JSON.stringify({
            error: "Luna can't find that file or folder.", code: "not_found",
          }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          });
        }
      }
      if ((init?.method || "GET").toUpperCase() === "DELETE" && u.includes("?path=")) {
        const path = new URL(u, "http://luna.local").searchParams.get("path");
        deleted.push(path);
        if (path === "two.jpg" && dropTwoResponse) {
          trashEntries.push({ name: "1710000000-two.jpg", original_path: "two.jpg", kind: "file" });
          throw new TypeError("Failed to fetch");
        }
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(client, "invalidateQueries");
    renderPhotos({ client, withToaster: true });

    fireEvent.contextMenu(await screen.findByLabelText("one.jpg"));
    fireEvent.click(screen.getByLabelText("two.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    const beforeInvalidations = invalidate.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));

    await waitFor(() => expect(deleted).toEqual(["one.jpg", "two.jpg"]));
    // A fully reconciled batch takes the normal success path: one toast, no
    // empty retry dialog, cleared selection, and one refresh per changed view.
    expect(await screen.findByText("Moved 2 items to Trash.")).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Move selected to trash?" })).not.toBeInTheDocument(),
    );
    expect(screen.queryByText("2 selected")).not.toBeInTheDocument();
    expect(screen.queryByText("Some photos could not be moved to Trash.")).not.toBeInTheDocument();
    const refreshes = invalidate.mock.calls
      .slice(beforeInvalidations)
      .filter(([filters]) => {
        const key = /** @type {any} */ (filters)?.queryKey?.[0];
        return key === "photos" || key === "photos-duplicates" || key === "photos-albums";
      })
      .map(([filters]) => /** @type {any} */ (filters).queryKey[0]);
    expect(refreshes).toEqual(["photos", "photos-duplicates", "photos-albums"]);
  });

  it("retries a replacement that is still at the original path", async () => {
    window.history.replaceState(null, "", "/photos#library");
    stubPhotosFetch({
      photosItems: [
        { drive_id: "a", path: "one.jpg", name: "one.jpg", taken_at: 1_700_000_000, thumb: "/t1", kind: "image" },
        { drive_id: "a", path: "two.jpg", name: "two.jpg", taken_at: 1_700_000_100, thumb: "/t2", kind: "image" },
        { drive_id: "a", path: "three.jpg", name: "three.jpg", taken_at: 1_700_000_200, thumb: "/t3", kind: "image" },
      ],
    });
    const baseFetch = globalThis.fetch;
    /** @type {string[]} */
    const deleted = [];
    let dropTwoResponse = true;
    // This Trash entry is already present when the batch starts, and its name
    // prefix comes from another clock (an hour in the future here). It is not a
    // NEW entry for this attempt, so it cannot vouch for the replacement whose
    // delete failed; only a stat of the original path can.
    const unrelatedEntry = `${Math.floor(Date.now() / 1000) + 3600}-two.jpg`;
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      if ((init?.method || "GET").toUpperCase() === "GET" && u.includes(".luna-trash")) {
        return new Response(JSON.stringify([
          { name: unrelatedEntry, original_path: "two.jpg", kind: "file" },
        ]), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if ((init?.method || "GET").toUpperCase() === "GET" && u.includes("/files/stat?")) {
        const path = new URL(u, "http://luna.local").searchParams.get("path");
        if (path === "two.jpg") {
          // The replacement is still there, so this delete did not land.
          return new Response(JSON.stringify({ name: "two.jpg", kind: "file" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
      }
      if ((init?.method || "GET").toUpperCase() === "DELETE" && u.includes("?path=")) {
        const path = new URL(u, "http://luna.local").searchParams.get("path");
        deleted.push(path);
        if (path === "two.jpg" && dropTwoResponse) {
          throw new TypeError("Failed to fetch");
        }
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client });

    fireEvent.contextMenu(await screen.findByLabelText("one.jpg"));
    fireEvent.click(screen.getByLabelText("two.jpg"));
    fireEvent.click(screen.getByLabelText("three.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));

    await waitFor(() => expect(deleted).toEqual(["one.jpg", "two.jpg"]));
    // The pre-existing Trash entry is not new, and the stat found the
    // replacement still here, so two.jpg stays in the retry list with three.jpg.
    await waitFor(() =>
      expect(screen.getByText(/Luna will move 2 items to Trash/)).toBeInTheDocument(),
    );
    dropTwoResponse = false;
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(deleted).toEqual(["one.jpg", "two.jpg", "two.jpg", "three.jpg"]));
  });

  it("skips a second DELETE when the receipt proves a landed move at a reused path", async () => {
    window.history.replaceState(null, "", "/photos#library");
    stubPhotosFetch({
      photosItems: [
        { drive_id: "a", path: "one.jpg", name: "one.jpg", size: 1200, taken_at: 1_700_000_000, thumb: "/t1", kind: "image" },
        { drive_id: "a", path: "two.jpg", name: "two.jpg", size: 2300, taken_at: 1_700_000_100, thumb: "/t2", kind: "image" },
        { drive_id: "a", path: "three.jpg", name: "three.jpg", size: 3400, taken_at: 1_700_000_200, thumb: "/t3", kind: "image" },
      ],
    });
    const baseFetch = globalThis.fetch;
    /** @type {string[]} */
    const deleted = [];
    /** @type {string[]} */
    const twoDeleteUrls = [];
    /** @type {Set<string>} */
    const completedOps = new Set();
    let lostAnswer = true;
    const jsonHeaders = { "Content-Type": "application/json" };
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      const method = (init?.method || "GET").toUpperCase();
      if (method === "GET" && u.includes("/files/delete-receipt?")) {
        const op = new URL(u, "http://luna.local").searchParams.get("op");
        if (op && completedOps.has(op)) {
          return new Response(JSON.stringify({ completed: true, path: "two.jpg" }), {
            status: 200, headers: jsonHeaders,
          });
        }
        return new Response("{}", { status: 404, headers: jsonHeaders });
      }
      if (method === "GET" && u.includes(".luna-trash")) {
        // A lost answer must be reconciled by receipt, not by comparing a
        // Trash entry whose name comes from another clock.
        return new Response("[]", { status: 200, headers: jsonHeaders });
      }
      if (method === "GET" && u.includes("/files/stat?")) {
        // Another client reused the path after the original move landed.
        return new Response(JSON.stringify({ name: "two.jpg", size: 9999, kind: "file" }), {
          status: 200, headers: jsonHeaders,
        });
      }
      if (method === "DELETE" && u.includes("?path=")) {
        const target = new URL(u, "http://luna.local");
        const path = target.searchParams.get("path");
        deleted.push(path);
        if (path === "two.jpg") {
          twoDeleteUrls.push(u);
          const op = target.searchParams.get("op");
          if (op && lostAnswer) {
            // The move landed, its receipt was recorded, and another client
            // reused the path before the answer got back to the client.
            completedOps.add(op);
            lostAnswer = false;
            throw new TypeError("Failed to fetch");
          }
        }
        return new Response("{}", { status: 200, headers: jsonHeaders });
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client });
    fireEvent.contextMenu(await screen.findByLabelText("one.jpg"));
    fireEvent.click(screen.getByLabelText("two.jpg"));
    fireEvent.click(screen.getByLabelText("three.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));

    await waitFor(() => expect(deleted).toEqual(["one.jpg", "two.jpg"]));
    expect(twoDeleteUrls).toHaveLength(1);
    expect(twoDeleteUrls[0]).toContain("size=2300");
    expect(new URL(twoDeleteUrls[0], "http://luna.local").searchParams.get("op")).toBeTruthy();

    // The receipt, not the 200 stat at the reused path, ends two.jpg's story.
    await waitFor(() =>
      expect(screen.getByText(/Luna will move 1 items to Trash/)).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(deleted).toEqual(["one.jpg", "two.jpg", "three.jpg"]));
    expect(twoDeleteUrls).toHaveLength(1);
  });

  it("reuses a lost move's receipt id when its dialog is dismissed and reopened", async () => {
    window.history.replaceState(null, "", "/photos#library");
    stubPhotosFetch({
      photosItems: [
        { drive_id: "a", path: "two.jpg", name: "two.jpg", size: 2300, taken_at: 1_700_000_100, thumb: "/t2", kind: "image" },
        { drive_id: "a", path: "three.jpg", name: "three.jpg", size: 3400, taken_at: 1_700_000_200, thumb: "/t3", kind: "image" },
      ],
    });
    const baseFetch = globalThis.fetch;
    /** @type {string[]} */
    const deleted = [];
    /** @type {(string|null)[]} */
    const twoOps = [];
    /** @type {Set<string>} */
    const completedOps = new Set();
    let receiptProbes = 0;
    const jsonHeaders = { "Content-Type": "application/json" };
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      const method = (init?.method || "GET").toUpperCase();
      if (method === "GET" && u.includes("/files/delete-receipt?")) {
        const op = new URL(u, "http://luna.local").searchParams.get("op");
        receiptProbes += 1;
        // The first reconciliation answer is lost too, so the landed move
        // stays unresolved when this dialog is dismissed.
        if (receiptProbes === 1) return new Response("{}", { status: 500, headers: jsonHeaders });
        if (op && completedOps.has(op)) {
          return new Response(JSON.stringify({ completed: true, path: "two.jpg" }), {
            status: 200, headers: jsonHeaders,
          });
        }
        return new Response("{}", { status: 404, headers: jsonHeaders });
      }
      if (method === "GET" && u.includes(".luna-trash")) {
        return new Response("[]", { status: 200, headers: jsonHeaders });
      }
      if (method === "GET" && u.includes("/files/stat?")) {
        // A same-size replacement occupies the path after the first move.
        return new Response(JSON.stringify({ name: "two.jpg", size: 2300, kind: "file" }), {
          status: 200, headers: jsonHeaders,
        });
      }
      if (method === "DELETE" && u.includes("?path=")) {
        const target = new URL(u, "http://luna.local");
        const path = target.searchParams.get("path");
        deleted.push(path);
        if (path === "two.jpg") {
          const op = target.searchParams.get("op");
          twoOps.push(op);
          if (op && twoOps.length === 1) {
            // The move landed and its receipt was recorded, but the answer
            // never arrived — the crash window this regression covers.
            completedOps.add(op);
            throw new TypeError("Failed to fetch");
          }
        }
        return new Response("{}", { status: 200, headers: jsonHeaders });
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client, withToaster: true });
    fireEvent.contextMenu(await screen.findByLabelText("two.jpg"));
    fireEvent.click(screen.getByLabelText("three.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));

    await waitFor(() => expect(deleted).toEqual(["two.jpg"]));
    await waitFor(() =>
      expect(screen.getByText(/Luna will move 2 items to Trash/)).toBeInTheDocument(),
    );

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Move selected to trash?" })).not.toBeInTheDocument(),
    );
    // The reopened batch must ask for the FIRST op id. A fresh one would miss
    // the receipt and send a second DELETE that trashes the replacement.
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));

    await waitFor(() => expect(deleted).toEqual(["two.jpg", "three.jpg"]));
    expect(twoOps).toHaveLength(1);
    expect(twoOps[0]).toBeTruthy();
    expect(await screen.findByText("Moved 2 items to Trash.")).toBeInTheDocument();
  });

  it("blocks only the expired photo and keeps deleting the rest of the batch", async () => {
    window.history.replaceState(null, "", "/photos#library");
    /** @type {any[]} */
    const photos = [
      { drive_id: "a", path: "two.jpg", name: "two.jpg", size: 2300, taken_at: 1_700_000_100, thumb: "/t2", kind: "image" },
      { drive_id: "a", path: "three.jpg", name: "three.jpg", size: 3400, taken_at: 1_700_000_200, thumb: "/t3", kind: "image" },
    ];
    stubPhotosFetch({ photosItems: photos });
    const baseFetch = globalThis.fetch;
    /** @type {string[]} */
    const deleted = [];
    /** @type {string[]} */
    const deleteOps = [];
    /** @type {string[]} */
    const receiptOps = [];
    let now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    let landed = false;
    const jsonHeaders = { "Content-Type": "application/json" };
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      const method = (init?.method || "GET").toUpperCase();
      if (method === "GET" && u.includes("/files/delete-receipt?")) {
        receiptOps.push(new URL(u, "http://luna.local").searchParams.get("op"));
        // The receipt was pruned after a day: no proof either way.
        return new Response("{}", { status: 404, headers: jsonHeaders });
      }
      if (method === "GET" && u.includes(".luna-trash")) {
        return new Response(JSON.stringify(landed
          ? [{ name: "1710000100-two.jpg", original_path: "two.jpg" }]
          : []), { status: 200, headers: jsonHeaders });
      }
      if (method === "GET" && u.includes("/files/stat?")) {
        return new Response(JSON.stringify({ name: "two.jpg", size: 2300, kind: "file" }), {
          status: 200, headers: jsonHeaders,
        });
      }
      if (method === "DELETE" && u.includes("?path=")) {
        const params = new URL(u, "http://luna.local").searchParams;
        const path = params.get("path");
        deleted.push(path);
        deleteOps.push(params.get("op"));
        if (path === "two.jpg" && !landed) {
          landed = true;
          // The move landed, its answer was lost, and another client then put
          // a replacement at the original path.
          throw new TypeError("Failed to fetch");
        }
        return new Response("{}", { status: 200, headers: jsonHeaders });
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client, withToaster: true });
    fireEvent.contextMenu(await screen.findByLabelText("two.jpg"));
    fireEvent.click(screen.getByLabelText("three.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(deleted).toEqual(["two.jpg"]));
    await waitFor(() =>
      expect(screen.getByText(/Luna will move 2 items to Trash/)).toBeInTheDocument(),
    );

    // A day passes while the tab stays open. The stale id blocks only that
    // photo; three.jpg must still reach DELETE on the same retry.
    now += 24 * 60 * 60 * 1000 + 1;
    const before = receiptOps.length;
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(deleted).toEqual(["two.jpg", "three.jpg"]));
    expect(await screen.findByText("Moved to Trash.")).toBeInTheDocument();
    expect(screen.getByText("Luna couldn't check that move.")).toBeInTheDocument();
    expect(
      screen.getByText("Refresh Photos, then select the photo again to try. It may already be in Trash."),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Move selected to trash?" })).not.toBeInTheDocument(),
    );
    expect(receiptOps).toHaveLength(before);
    expect(screen.queryByText("2 selected")).not.toBeInTheDocument();

    // The stale row is still in the grid after a failed or slow refresh.
    // Selecting it again must NOT send a fresh DELETE with a new id.
    fireEvent.click(await screen.findByLabelText("two.jpg"));
    expect(
      screen.queryByRole("dialog", { name: "Move selected to trash?" }),
    ).not.toBeInTheDocument();
    expect(deleted).toEqual(["two.jpg", "three.jpg"]);

    // A successful refresh that supplies a row with new facts releases the
    // path. Choosing that row allocates a new id and can delete the file.
    photos.splice(0, photos.length, {
      drive_id: "a", path: "two.jpg", name: "two.jpg", size: 9999,
      taken_at: 1_700_000_300, thumb: "/t2b", kind: "image",
    });
    now += 1000;
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["photos"] });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    fireEvent.click(screen.getByRole("button", { name: /Clear selection/i }));
    fireEvent.contextMenu(await screen.findByLabelText("two.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(deleted).toEqual(["two.jpg", "three.jpg", "two.jpg"]));
    expect(deleteOps).toHaveLength(3);
    expect(deleteOps[2]).toBeTruthy();
    expect(deleteOps[2]).not.toBe(deleteOps[0]);
    nowSpy.mockRestore();
  });

  it("reuses the lightbox trash receipt when its answer is lost", async () => {
    window.history.replaceState(null, "", "/photos#library");
    stubPhotosFetch({
      photosItems: [
        {
          drive_id: "a",
          path: "one.jpg",
          name: "one.jpg",
          taken_at: 1_700_000_000,
          thumb: "/t1",
          kind: "image",
          size: 1200,
        },
      ],
    });
    const baseFetch = globalThis.fetch;
    const jsonHeaders = { "Content-Type": "application/json" };
    /** @type {{ op: string|null, size: string|null }[]} */
    const deletes = [];
    /** @type {string[]} */
    const receiptOps = [];
    let receiptProbes = 0;
    let moveLanded = false;
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      const method = (init?.method || "GET").toUpperCase();
      if (method === "DELETE" && u.includes("?path=")) {
        const params = new URL(u, "http://luna.local").searchParams;
        deletes.push({ op: params.get("op"), size: params.get("size") });
        if (!moveLanded) {
          // The move reaches Luna but the connection drops before the answer.
          moveLanded = true;
          throw new TypeError("Failed to fetch");
        }
        throw new Error("a second DELETE would trash a replacement");
      }
      if (method === "GET" && u.includes("/files/delete-receipt?")) {
        receiptOps.push(new URL(u, "http://luna.local").searchParams.get("op"));
        receiptProbes += 1;
        if (receiptProbes === 1) {
          // The first reconciliation probe is lost too, so the dialog stays
          // open and the retry must reuse this same operation id.
          return new Response("{}", { status: 500, headers: jsonHeaders });
        }
        return new Response(
          JSON.stringify({
            completed: true,
            path: "one.jpg",
            trash_path: ".luna-trash/1710000000-op-one.jpg",
          }),
          { status: 200, headers: jsonHeaders },
        );
      }
      if (method === "GET" && u.includes("/files/stat?")) {
        // A code-less 404 is not proof of a move; the retry waits for receipt.
        return new Response(JSON.stringify({ error: "missing" }), {
          status: 404,
          headers: jsonHeaders,
        });
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client, withToaster: true });

    fireEvent.click(await screen.findByLabelText("one.jpg"));
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    const dialog = await screen.findByRole("dialog", { name: "Move to trash?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Move to trash" }));

    await waitFor(() => expect(deletes).toHaveLength(1));
    expect(deletes[0].op).toBeTruthy();
    expect(deletes[0].size).toBe("1200");
    await waitFor(() =>
      expect(screen.getByText(/Couldn't reach Luna/)).toBeInTheDocument(),
    );

    // Confirming again must settle from the same receipt, never send a second
    // DELETE, and clear the id once the move is confirmed.
    fireEvent.click(
      within(screen.getByRole("dialog", { name: "Move to trash?" })).getByRole("button", {
        name: "Move to trash",
      }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Move to trash?" }),
      ).not.toBeInTheDocument(),
    );
    expect(deletes).toHaveLength(1);
    expect(receiptOps).toHaveLength(2);
    expect(new Set(receiptOps)).toEqual(new Set([deletes[0].op]));
  });

  it("blocks a single expired receipt instead of reusing its id on a replacement", async () => {
    window.history.replaceState(null, "", "/photos#library");
    const photos = [
      { drive_id: "a", path: "one.jpg", name: "one.jpg", size: 1200, taken_at: 1_700_000_000, thumb: "/t1", kind: "image" },
    ];
    stubPhotosFetch({ photosItems: photos });
    const baseFetch = globalThis.fetch;
    /** @type {{ op: string|null, size: string|null }[]} */
    const deletes = [];
    /** @type {string[]} */
    const receiptOps = [];
    let now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    let landed = false;
    const jsonHeaders = { "Content-Type": "application/json" };
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      const method = (init?.method || "GET").toUpperCase();
      if (method === "DELETE" && u.includes("?path=")) {
        const params = new URL(u, "http://luna.local").searchParams;
        deletes.push({ op: params.get("op"), size: params.get("size") });
        if (!landed) {
          landed = true;
          throw new TypeError("Failed to fetch");
        }
        return new Response("{}", { status: 200, headers: jsonHeaders });
      }
      if (method === "GET" && u.includes("/files/delete-receipt?")) {
        receiptOps.push(new URL(u, "http://luna.local").searchParams.get("op"));
        return new Response("{}", { status: 404, headers: jsonHeaders });
      }
      if (method === "GET" && u.includes("/files/stat?")) {
        // The original path still answers: there is no proof of a landed move.
        return new Response(JSON.stringify({ name: "one.jpg", size: 1200, kind: "file" }), {
          status: 200, headers: jsonHeaders,
        });
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client, withToaster: true });
    fireEvent.click((await screen.findAllByLabelText("one.jpg"))[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Move to trash?" }))
      .getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(deletes).toHaveLength(1));
    await waitFor(() => expect(screen.getByText(/Couldn't reach Luna/)).toBeInTheDocument());

    // A day later the retained id can no longer prove the move. Confirming
    // again must not send another DELETE at a possibly reused path.
    now += 24 * 60 * 60 * 1000 + 1;
    const probes = receiptOps.length;
    fireEvent.click(within(screen.getByRole("dialog", { name: "Move to trash?" }))
      .getByRole("button", { name: "Move to trash" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Move to trash?" }),
      ).not.toBeInTheDocument(),
    );
    expect(deletes).toHaveLength(1);
    expect(receiptOps).toHaveLength(probes);
    expect(screen.getByText("Luna couldn't check that move.")).toBeInTheDocument();
    expect(
      screen.getByText("Refresh Photos, then select the photo again to try. It may already be in Trash."),
    ).toBeInTheDocument();

    // Until a refresh supplies a row with new facts, the stale selection is
    // still blocked: reopening the lightbox must not offer another delete.
    fireEvent.click(await screen.findByLabelText("one.jpg"));
    expect(
      screen.queryByRole("dialog", { name: "Move to trash?" }),
    ).not.toBeInTheDocument();
    expect(deletes).toHaveLength(1);

    // A successful refresh started after the block releases the path, and a
    // fresh confirmation gets a new id.
    now += 1000;
    photos.splice(0, photos.length, {
      drive_id: "a", path: "one.jpg", name: "one.jpg", size: 9999,
      taken_at: 1_700_000_300, thumb: "/t1b", kind: "image",
    });
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["photos"] });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    fireEvent.click((await screen.findAllByLabelText("one.jpg"))[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Move to trash?" }))
      .getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(deletes).toHaveLength(2));
    expect(deletes[1].op).toBeTruthy();
    expect(deletes[1].op).not.toBe(deletes[0].op);
    expect(deletes[1].size).toBe("9999");
    nowSpy.mockRestore();
  });

  it("a cached row from another view cannot release a blocked Trash path", async () => {
    window.history.replaceState(null, "", "/photos#library");
    const photos = [
      { drive_id: "a", path: "one.jpg", name: "one.jpg", size: 1200, taken_at: 1_700_000_000, thumb: "/t1", kind: "image" },
    ];
    stubPhotosFetch({ photosItems: photos });
    const baseFetch = globalThis.fetch;
    /** @type {{ op: string|null, size: string|null }[]} */
    const deletes = [];
    const jsonHeaders = { "Content-Type": "application/json" };
    let now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      const method = (init?.method || "GET").toUpperCase();
      if (method === "DELETE" && u.includes("?path=")) {
        const params = new URL(u, "http://luna.local").searchParams;
        deletes.push({ op: params.get("op"), size: params.get("size") });
        return new Response(JSON.stringify({
          error: "Luna can't check that move anymore. Refresh Photos and try again.",
          code: "expired_receipt",
        }), { status: 409, headers: jsonHeaders });
      }
      if (u.includes("/photos/duplicates")) {
        // A cached row with the same identity key but new facts. Its arrival
        // must not release the block on the stale timeline row.
        return new Response(JSON.stringify({ groups: [{
          key: "g1",
          name: "one.jpg",
          items: [
            { drive_id: "a", path: "one.jpg", name: "one.jpg", size: 9999, taken_at: 1_700_000_300, thumb: "/t1b", kind: "image" },
          ],
        }] }), { status: 200, headers: jsonHeaders });
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client, withToaster: true });

    // The 409 blocks the path: lunad can no longer prove the earlier move.
    fireEvent.click((await screen.findAllByLabelText("one.jpg"))[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Move to trash?" }))
      .getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(deletes).toHaveLength(1));
    expect(await screen.findByText("Luna couldn't check that move.")).toBeInTheDocument();

    // Switching views lands a cached row for the same key with a different
    // fingerprint. Only the active timeline may release the block.
    fireEvent.click(await screen.findByRole("radio", { name: /^Albums$/i }));
    fireEvent.click(await screen.findByRole("button", { name: /Smart albums/i }));
    fireEvent.click(await screen.findByRole("option", { name: /Possible duplicates/i }));
    expect(await screen.findByText("one.jpg \u00b7 1 copies")).toBeInTheDocument();

    // Back on the Library timeline the stale row is still blocked; selecting
    // it must not offer another delete.
    fireEvent.click(screen.getByRole("radio", { name: /^Library$/i }));
    fireEvent.click((await screen.findAllByLabelText("one.jpg"))[0]);
    expect(
      screen.queryByRole("dialog", { name: "Move to trash?" }),
    ).not.toBeInTheDocument();
    expect(deletes).toHaveLength(1);

    // A successful refresh started after the block releases it. The
    // confirmation then carries the exact row the fetch returned.
    now += 1000;
    photos.splice(0, photos.length, {
      drive_id: "a", path: "one.jpg", name: "one.jpg", size: 9999,
      taken_at: 1_700_000_300, thumb: "/t1b", kind: "image",
    });
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["photos"] });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    fireEvent.click((await screen.findAllByLabelText("one.jpg"))[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Move to trash?" }))
      .getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(deletes).toHaveLength(2));
    expect(deletes[1].size).toBe("9999");
    nowSpy.mockRestore();
  });

  it("a response fetched before a block cannot release it with a new identity", async () => {
    window.history.replaceState(null, "", "/photos#library");
    const photos = [
      { drive_id: "a", path: "one.jpg", name: "one.jpg", size: 1200, taken_at: 1_700_000_000, thumb: "/t1", kind: "image" , generation: "gen-one"},
    ];
    stubPhotosFetch({ photosItems: photos });
    const baseFetch = globalThis.fetch;
    const jsonHeaders = { "Content-Type": "application/json" };
    const deleted = [];
    let now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      if ((init?.method || "GET").toUpperCase() === "DELETE" && u.includes("?path=")) {
        deleted.push(u);
        return new Response(JSON.stringify({
          error: "Luna can't check that move anymore. Refresh Photos and try again.",
          code: "expired_receipt",
        }), { status: 409, headers: jsonHeaders });
      }
      return baseFetch(url, init);
    }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client, withToaster: true });

    fireEvent.click((await screen.findAllByLabelText("one.jpg"))[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Move to trash?" }))
      .getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(deleted).toHaveLength(1));
    expect(await screen.findByText("Luna couldn't check that move.")).toBeInTheDocument();

    const replacement = {
      drive_id: "a", path: "one.jpg", name: "one.jpg", size: 9999, generation: "gen-one",
      taken_at: 1_700_000_300, thumb: "/t1b", kind: "image",
    };
    const putPage = (requestedAt) => {
      client.setQueriesData({ queryKey: ["photos"] }, (old) =>
        old?.pages
          ? {
              ...old,
              pages: old.pages.map((page, i) =>
                i === 0 ? { ...page, requestedAt, items: [replacement] } : page),
            }
          : old);
    };

    // Even with new bytes, a row from a request started before the block must
    // not release it: dataUpdatedAt records only the later commit time.
    await act(async () => {
      putPage(now - 10);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    fireEvent.click((await screen.findAllByLabelText("one.jpg"))[0]);
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Move to trash?" })).not.toBeInTheDocument(),
    );
    expect(deleted).toHaveLength(1);

    // A request started after the block can release it with the same row.
    now += 1000;
    await act(async () => {
      putPage(now);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    fireEvent.click((await screen.findAllByLabelText("one.jpg"))[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Move to trash?" }))
      .getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(deleted).toHaveLength(2));
    nowSpy.mockRestore();
  });

  it("a request in flight when a path is blocked cannot release it when it lands", async () => {
    window.history.replaceState(null, "", "/photos#library");
    const photos = [
      { drive_id: "a", path: "one.jpg", name: "one.jpg", size: 1200, taken_at: 1_700_000_000, thumb: "/t1", kind: "image" , generation: "gen-one"},
    ];
    stubPhotosFetch({ photosItems: photos });
    const baseFetch = globalThis.fetch;
    const jsonHeaders = { "Content-Type": "application/json" };
    const deleted = [];
    let now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      if ((init?.method || "GET").toUpperCase() === "DELETE" && u.includes("?path=")) {
        deleted.push(u);
        return new Response(JSON.stringify({
          error: "Luna can't check that move anymore. Refresh Photos and try again.",
          code: "expired_receipt",
        }), { status: 409, headers: jsonHeaders });
      }
      return baseFetch(url, init);
    }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client, withToaster: true });

    fireEvent.click((await screen.findAllByLabelText("one.jpg"))[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    // The block is made at T0 + 20. The row on screen came from the fetch at
    // T0, so recording T0 as the cutoff would let the T0 + 10 request below
    // release it even though that request started before the block.
    now += 20;
    fireEvent.click(within(screen.getByRole("dialog", { name: "Move to trash?" }))
      .getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(deleted).toHaveLength(1));
    expect(await screen.findByText("Luna couldn't check that move.")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Move to trash?" })).not.toBeInTheDocument(),
    );

    const putPage = (requestedAt) => {
      client.setQueriesData({ queryKey: ["photos"] }, (old) =>
        old?.pages
          ? {
              ...old,
              pages: old.pages.map((page, i) =>
                i === 0
                  ? {
                      ...page,
                      requestedAt,
                      items: [{
                        drive_id: "a", path: "one.jpg", name: "one.jpg", size: 9999, generation: "gen-one",
                        taken_at: 1_700_000_300, thumb: "/t1b", kind: "image",
                      }],
                    }
                  : page),
            }
          : old);
    };

    // That earlier request resolves with entirely new bytes, but its start is
    // still before the block: the stale selection must stay blocked.
    await act(async () => {
      putPage(now - 10);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    fireEvent.click((await screen.findAllByLabelText("one.jpg"))[0]);
    expect(screen.queryByRole("dialog", { name: "Move to trash?" })).not.toBeInTheDocument();
    expect(deleted).toHaveLength(1);

    // A fetch started after the block can release it with the same row.
    now += 1000;
    await act(async () => {
      putPage(now);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    fireEvent.click((await screen.findAllByLabelText("one.jpg"))[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Move to trash?" }))
      .getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(deleted).toHaveLength(2));
    expect(deleted[1]).toContain("size=9999");
    nowSpy.mockRestore();
  });

  it("a fresh Duplicates response releases a block made in Possible duplicates", async () => {
    window.history.replaceState(null, "", "/photos#albums");
    stubPhotosFetch();
    const baseFetch = globalThis.fetch;
    const jsonHeaders = { "Content-Type": "application/json" };
    const deleted = [];
    let duplicateSize = 1200;
    let now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      if ((init?.method || "GET").toUpperCase() === "DELETE" && u.includes("?path=")) {
        deleted.push(u);
        return new Response(JSON.stringify({
          error: "Luna can't check that move anymore. Refresh Photos and try again.",
          code: "expired_receipt",
        }), { status: 409, headers: jsonHeaders });
      }
      if (u.includes("/photos/duplicates")) {
        return new Response(JSON.stringify({ groups: [{
          key: "g1",
          name: "one.jpg",
          items: [{
            drive_id: "a", path: "one.jpg", name: "one.jpg", size: duplicateSize, generation: "gen-one",
            taken_at: 1_700_000_300, thumb: "/t1b", kind: "image",
          }],
        }] }), { status: 200, headers: jsonHeaders });
      }
      return baseFetch(url, init);
    }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client, withToaster: true });

    fireEvent.click(await screen.findByRole("button", { name: /Smart albums/i }));
    fireEvent.click(await screen.findByRole("option", { name: /Possible duplicates/i }));
    expect(await screen.findByText("one.jpg \u00b7 1 copies")).toBeInTheDocument();

    fireEvent.contextMenu((await screen.findAllByLabelText("one.jpg"))[0]);
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(deleted).toHaveLength(1));
    expect(await screen.findByText("Luna couldn't check that move.")).toBeInTheDocument();

    // A Library refresh is a different query and cannot release this block.
    fireEvent.click(await screen.findByRole("radio", { name: /^Library$/i }));
    now += 1000;
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["photos"] });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    fireEvent.click(await screen.findByRole("radio", { name: /^Albums$/i }));
    fireEvent.click(await screen.findByRole("button", { name: /Smart albums/i }));
    fireEvent.click(await screen.findByRole("option", { name: /Possible duplicates/i }));
    fireEvent.click((await screen.findAllByLabelText("one.jpg"))[0]);
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Move to trash?" })).not.toBeInTheDocument(),
    );
    expect(deleted).toHaveLength(1);

    // A fresh response from the query that supplied the row releases it.
    duplicateSize = 9999;
    now += 1000;
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["photos-duplicates"] });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(await screen.findByText("one.jpg \u00b7 1 copies")).toBeInTheDocument();
    fireEvent.contextMenu((await screen.findAllByLabelText("one.jpg"))[0]);
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(within(screen.getByRole("dialog", { name: "Move selected to trash?" }))
      .getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(deleted).toHaveLength(2));
    nowSpy.mockRestore();
  });

  it("blocks only the photo whose receipt expires mid-batch and moves the rest", async () => {
    window.history.replaceState(null, "", "/photos#library");
    const photos = [
      { drive_id: "a", path: "one.jpg", name: "one.jpg", size: 1200, taken_at: 1_700_000_000, thumb: "/t1", kind: "image" , generation: "gen-one"},
      { drive_id: "a", path: "two.jpg", name: "two.jpg", size: 2300, taken_at: 1_700_000_100, thumb: "/t2", kind: "image" , generation: "gen-two"},
    ];
    stubPhotosFetch({ photosItems: photos });
    const baseFetch = globalThis.fetch;
    const jsonHeaders = { "Content-Type": "application/json" };
    /** @type {string[]} */
    const deleted = [];
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      const method = (init?.method || "GET").toUpperCase();
      if (method === "DELETE" && u.includes("?path=")) {
        const path = new URL(u, "http://luna.local").searchParams.get("path");
        deleted.push(path);
        if (path === "one.jpg") {
          // The id passed the client's own expiry check, but lunad's receipt
          // aged out while the request was in flight: a 409, not a network
          // error. The client clock is untouched, so the next photo in the
          // batch must not be swept up by the same failure.
          return new Response(JSON.stringify({
            error: "Luna can't check that move anymore. Refresh Photos and try again.",
            code: "expired_receipt",
          }), { status: 409, headers: jsonHeaders });
        }
        return new Response("{}", { status: 200, headers: jsonHeaders });
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client, withToaster: true });
    fireEvent.contextMenu(await screen.findByLabelText("one.jpg"));
    fireEvent.click(screen.getByLabelText("two.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));

    // The 409 is one photo's block, not the end of the batch.
    await waitFor(() => expect(deleted).toEqual(["one.jpg", "two.jpg"]));
    expect(await screen.findByText("Moved to Trash.")).toBeInTheDocument();
    expect(screen.getByText("Luna couldn't check that move.")).toBeInTheDocument();
    expect(
      screen.getByText("Refresh Photos, then select the photo again to try. It may already be in Trash."),
    ).toBeInTheDocument();

    // The stale row stays blocked until a refresh supplies a new identity.
    fireEvent.click((await screen.findAllByLabelText("one.jpg"))[0]);
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Move selected to trash?" })).not.toBeInTheDocument(),
    );
    expect(deleted).toEqual(["one.jpg", "two.jpg"]);
  });

  it("a cancelled bulk confirmation leaves no id to expire before the next try", async () => {
    window.history.replaceState(null, "", "/photos#library");
    stubPhotosFetch({
      photosItems: [
        { drive_id: "a", path: "one.jpg", name: "one.jpg", size: 1200, taken_at: 1_700_000_000, thumb: "/t1", kind: "image" , generation: "gen-one"},
        { drive_id: "a", path: "two.jpg", name: "two.jpg", size: 2300, taken_at: 1_700_000_100, thumb: "/t2", kind: "image" , generation: "gen-two"},
      ],
    });
    const baseFetch = globalThis.fetch;
    /** @type {string[]} */
    const deletes = [];
    let now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      if ((init?.method || "GET").toUpperCase() === "DELETE" && String(url).includes("?path=")) {
        deletes.push(new URL(String(url), "http://luna.local").searchParams.get("op"));
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return baseFetch(url, init);
    }));

    renderPhotos({ client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) });
    fireEvent.contextMenu(await screen.findByLabelText("one.jpg"));
    fireEvent.click(screen.getByLabelText("two.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    const dialog = screen.getByRole("dialog", { name: "Move selected to trash?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Move selected to trash?" })).not.toBeInTheDocument(),
    );
    expect(deletes).toHaveLength(0);

    // A day passes with both photos still in the library. Ids are allocated on
    // confirmation, so this batch must use fresh ones and send its DELETEs.
    now += 24 * 60 * 60 * 1000 + 1;
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(deletes).toHaveLength(2));
    expect(deletes.every((op) => op.startsWith(String(now)))).toBe(true);
    nowSpy.mockRestore();
  });

  it("a cancelled lightbox confirmation leaves no id to expire before the next try", async () => {
    window.history.replaceState(null, "", "/photos#library");
    stubPhotosFetch({
      photosItems: [
        { drive_id: "a", path: "one.jpg", name: "one.jpg", size: 1200, taken_at: 1_700_000_000, thumb: "/t1", kind: "image" },
      ],
    });
    const baseFetch = globalThis.fetch;
    /** @type {string[]} */
    const deletes = [];
    let now = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      if ((init?.method || "GET").toUpperCase() === "DELETE" && String(url).includes("?path=")) {
        deletes.push(new URL(String(url), "http://luna.local").searchParams.get("op"));
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return baseFetch(url, init);
    }));

    renderPhotos({ client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) });
    fireEvent.click(await screen.findByLabelText("one.jpg"));
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Move to trash?" })).not.toBeInTheDocument(),
    );
    expect(deletes).toHaveLength(0);

    now += 24 * 60 * 60 * 1000 + 1;
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    fireEvent.click(
      within(await screen.findByRole("dialog", { name: "Move to trash?" })).getByRole("button", {
        name: "Move to trash",
      }),
    );
    await waitFor(() => expect(deletes).toHaveLength(1));
    expect(deletes[0].startsWith(String(now))).toBe(true);
    nowSpy.mockRestore();
  });

  it("does not reopen a bulk trash dialog dismissed while a delete is pending", async () => {
    window.history.replaceState(null, "", "/photos#library");
    stubPhotosFetch();
    const baseFetch = globalThis.fetch;
    let releasePending;
    const pendingHold = new Promise((resolve) => { releasePending = resolve; });
    let pendingStarted = false;
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      if ((init?.method || "GET").toUpperCase() === "DELETE" && u.includes("?path=")) {
        const path = new URL(u, "http://luna.local").searchParams.get("path");
        if (path === "two.jpg") {
          pendingStarted = true;
          await pendingHold;
          return new Response(JSON.stringify({ error: "Couldn't move it" }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client, withToaster: true });

    fireEvent.contextMenu(await screen.findByLabelText("one.jpg"));
    fireEvent.click(screen.getByLabelText("two.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    expect(screen.getByRole("dialog", { name: "Move selected to trash?" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));

    await waitFor(() => expect(pendingStarted).toBe(true));
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Move selected to trash?" })).not.toBeInTheDocument(),
    );

    await act(async () => { releasePending(); });
    expect(screen.queryByRole("dialog", { name: "Move selected to trash?" })).not.toBeInTheDocument();
    // The dismissed dialog cannot show the inline error, so the leftover item
    // is announced as a toast instead of disappearing silently.
    expect(await screen.findByText("Some photos could not be moved to Trash.")).toBeInTheDocument();
    expect(screen.getByText("Select the photos that are still in your library and try again.")).toBeInTheDocument();
  });

  it("refreshes the Library after a failed search is cleared", async () => {
    stubPhotosFetch();
    const baseFetch = globalThis.fetch;
    let libraryCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      if (u.includes("/photos?") && u.includes("q=missing")) {
        return new Response(JSON.stringify({ error: "Search failed" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.includes("/photos?") && !u.includes("month_day=")) libraryCalls += 1;
      return baseFetch(url, init);
    }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(client, "invalidateQueries");
    renderPhotos({ client });

    expect(await screen.findByLabelText("one.jpg")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/Search photos/i), { target: { value: "missing" } });
    expect(await screen.findByRole("button", { name: "Try again" })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/Search photos/i), { target: { value: "" } });
    expect(await screen.findByLabelText("one.jpg")).toBeInTheDocument();
    const before = libraryCalls;
    const beforeInvalidations = invalidate.mock.calls.length;

    await act(async () => {
      await client.invalidateQueries({ queryKey: ["photos-status"] });
    });
    // The failed search query is still cached, but it is no longer the active
    // timeline: its error must not block this tick's refreshes.
    const refreshKeys = invalidate.mock.calls
      .slice(beforeInvalidations + 1)
      .map(([filters]) => /** @type {any} */ (filters)?.queryKey?.[0]);
    expect(refreshKeys).toContain("photos");
    expect(refreshKeys).toContain("photos-places");
    expect(refreshKeys).toContain("photos-albums");
    await waitFor(() => expect(libraryCalls).toBeGreaterThan(before));
  });

  it("defers a scan completion reload until a date jump's next page settles", async () => {
    // The sentinel must not page on its own; the held look-ahead page is used
    // by the jump's fetchNextPage with page one already cached.
    vi.stubGlobal("IntersectionObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    let busy = true;
    let releaseNextPage;
    const nextPageHold = new Promise((resolve) => { releaseNextPage = resolve; });
    let firstPageCalls = 0;
    let laterPageCalls = 0;
    const jsonHeaders = { "Content-Type": "application/json" };
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const u = String(url);
      if (u.includes("/auth/me") || u.endsWith("/auth/status")) {
        return new Response(
          JSON.stringify({ id: "1", username: "max", role: "admin", has_admin: true }),
          { status: 200, headers: jsonHeaders },
        );
      }
      if (u.includes("/setup")) {
        return new Response(JSON.stringify({ name: "Luna", setup_completed: true }), {
          status: 200, headers: jsonHeaders,
        });
      }
      if (u.endsWith("/drives")) {
        return new Response(JSON.stringify([{ id: "a", label: "Family" }]), {
          status: 200, headers: jsonHeaders,
        });
      }
      if (u.includes("/photos/status")) {
        return new Response(JSON.stringify({
          scanning: busy,
          pending: busy ? 2 : 0,
          busy,
          phase: busy ? "scanning" : "idle",
          found_count: busy ? 1 : 2,
          drive_id: busy ? "a" : null,
          drive_label: busy ? "Family" : null,
          last_error: null,
        }), { status: 200, headers: jsonHeaders });
      }
      if (u.startsWith("/api/v1/photos?")) {
        const offset = Number(new URL(u, "http://luna.local").searchParams.get("offset"));
        if (offset === 0) {
          firstPageCalls += 1;
          return new Response(JSON.stringify({
            items: [{
              drive_id: "a", path: "one.jpg", name: "one.jpg",
              taken_at: 1_700_000_000, thumb: "/t1", kind: "image",
            }],
            next_offset: 1, has_more: true,
          }), { status: 200, headers: jsonHeaders });
        }
        laterPageCalls += 1;
        await nextPageHold;
        return new Response(JSON.stringify({
          items: [{
            drive_id: "a", path: "two.jpg", name: "two.jpg",
            taken_at: 1_699_000_000, thumb: "/t2", kind: "image",
          }],
          next_offset: 2, has_more: false,
        }), { status: 200, headers: jsonHeaders });
      }
      return new Response("[]", { status: 200, headers: jsonHeaders });
    }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const user = userEvent.setup();
    renderPhotos({ client });

    expect(await screen.findByText(/Found 1 photo on Family/i)).toBeInTheDocument();
    expect(await screen.findByLabelText("one.jpg")).toBeInTheDocument();
    await waitFor(() => expect(laterPageCalls).toBe(1));

    await user.click(screen.getByRole("button", { name: "More options" }));
    await user.click(await screen.findByRole("menuitem", { name: "Jump to a day" }));
    fireEvent.change(screen.getByLabelText("Day to jump to"), { target: { value: "2020-01-01" } });
    expect(await screen.findByText("Loading more…")).toBeInTheDocument();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const firstBeforeCompletion = firstPageCalls;

    // The scan finishes mid-page. Its completion must queue the full reload
    // instead of cancelling the date jump's request.
    busy = false;
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["photos-status"] });
    });

    await act(async () => { releaseNextPage(); });
    expect(await screen.findByLabelText("two.jpg")).toBeInTheDocument();
    await waitFor(() => expect(firstPageCalls).toBe(firstBeforeCompletion + 1));
  });

  it("holds a queued scan refresh while a next page pauses offline", async () => {
    vi.stubGlobal("IntersectionObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    let busy = true;
    let failNextPage = true;
    let releaseNextPage;
    const nextPageHold = new Promise((resolve) => { releaseNextPage = resolve; });
    let firstPageCalls = 0;
    let laterPageCalls = 0;
    const jsonHeaders = { "Content-Type": "application/json" };
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      if (u.includes("/auth/me") || u.endsWith("/auth/status")) {
        return new Response(
          JSON.stringify({ id: "1", username: "max", role: "admin", has_admin: true }),
          { status: 200, headers: jsonHeaders },
        );
      }
      if (u.includes("/setup")) {
        return new Response(JSON.stringify({ name: "Luna", setup_completed: true }), {
          status: 200, headers: jsonHeaders,
        });
      }
      if (u.endsWith("/drives")) {
        return new Response(JSON.stringify([{ id: "a", label: "Family" }]), {
          status: 200, headers: jsonHeaders,
        });
      }
      if (u.includes("/photos/status")) {
        return new Response(JSON.stringify({
          scanning: busy, pending: busy ? 2 : 0, busy,
          phase: busy ? "scanning" : "idle",
          found_count: busy ? 1 : 2,
          drive_id: busy ? "a" : null, drive_label: busy ? "Family" : null,
          last_error: null,
        }), { status: 200, headers: jsonHeaders });
      }
      if (u.startsWith("/api/v1/photos?")) {
        const offset = Number(new URL(u, "http://luna.local").searchParams.get("offset"));
        if (offset === 0) {
          firstPageCalls += 1;
          return new Response(JSON.stringify({
            items: [{
              drive_id: "a", path: "one.jpg", name: "one.jpg",
              taken_at: 1_700_000_000, thumb: "/t1", kind: "image",
            }],
            next_offset: 1, has_more: true,
          }), { status: 200, headers: jsonHeaders });
        }
        // The low-priority look-ahead is not the page the jump is waiting for.
        if (init?.priority === "low") {
          return new Response(JSON.stringify({ items: [], next_offset: offset, has_more: true }), {
            status: 200, headers: jsonHeaders,
          });
        }
        laterPageCalls += 1;
        await nextPageHold;
        if (failNextPage) throw new TypeError("Failed to fetch");
        return new Response(JSON.stringify({
          items: [{
            drive_id: "a", path: "two.jpg", name: "two.jpg",
            taken_at: 1_699_000_000, thumb: "/t2", kind: "image",
          }],
          next_offset: 2, has_more: false,
        }), { status: 200, headers: jsonHeaders });
      }
      return new Response("[]", { status: 200, headers: jsonHeaders });
    }));
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: 1, retryDelay: 0, refetchOnReconnect: false },
      },
    });
    const user = userEvent.setup();
    renderPhotos({ client });

    expect(await screen.findByLabelText("one.jpg")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "More options" }));
    await user.click(await screen.findByRole("menuitem", { name: "Jump to a day" }));
    fireEvent.change(screen.getByLabelText("Day to jump to"), { target: { value: "2020-01-01" } });
    await waitFor(() => expect(laterPageCalls).toBe(1));
    const beforeCompletion = firstPageCalls;

    // The scan completes while page two is in flight, so its refresh is queued.
    busy = false;
    await act(async () => { await client.invalidateQueries({ queryKey: ["photos-status"] }); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    // The connection drops and the page's one retry waits for the network.
    onlineManager.setOnline(false);
    try {
      await act(async () => {
        releaseNextPage();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(screen.queryByLabelText("two.jpg")).not.toBeInTheDocument();
      // Consuming the queue here would reuse the paused request on reconnect
      // and leave every earlier page unrefreshed.
      expect(firstPageCalls).toBe(beforeCompletion);

      failNextPage = false;
      await act(async () => { onlineManager.setOnline(true); });
      expect(await screen.findByLabelText("two.jpg")).toBeInTheDocument();
      // The queued refresh survives the pause and runs once paging settles.
      await waitFor(() => expect(firstPageCalls).toBeGreaterThan(beforeCompletion));
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("keeps a photo whose original path disappeared without a new Trash entry", async () => {
    window.history.replaceState(null, "", "/photos#library");
    stubPhotosFetch({
      photosItems: [
        { drive_id: "a", path: "one.jpg", name: "one.jpg", taken_at: 1_700_000_000, thumb: "/t1", kind: "image" },
        { drive_id: "a", path: "two.jpg", name: "two.jpg", taken_at: 1_700_000_100, thumb: "/t2", kind: "image" },
        { drive_id: "a", path: "three.jpg", name: "three.jpg", taken_at: 1_700_000_200, thumb: "/t3", kind: "image" },
      ],
    });
    const baseFetch = globalThis.fetch;
    /** @type {string[]} */
    const deleted = [];
    let failTwo = true;
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      if ((init?.method || "GET").toUpperCase() === "GET" && u.includes(".luna-trash")) {
        return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if ((init?.method || "GET").toUpperCase() === "GET" && u.includes("/files/stat?")) {
        return new Response(JSON.stringify({ error: "not found", code: "not_found" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }
      if ((init?.method || "GET").toUpperCase() === "DELETE" && u.includes("?path=")) {
        const path = new URL(u, "http://luna.local").searchParams.get("path");
        deleted.push(path);
        if (path === "two.jpg" && failTwo) throw new TypeError("Failed to fetch");
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client });
    fireEvent.contextMenu(await screen.findByLabelText("one.jpg"));
    fireEvent.click(screen.getByLabelText("two.jpg"));
    fireEvent.click(screen.getByLabelText("three.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));

    await waitFor(() => expect(deleted).toEqual(["one.jpg", "two.jpg"]));
    // A rename can make stat 404 without creating a Trash entry. With no new
    // entry, two.jpg must stay in the retry list.
    await waitFor(() =>
      expect(screen.getByText(/Luna will move 2 items to Trash/)).toBeInTheDocument(),
    );
    failTwo = false;
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(deleted).toEqual(["one.jpg", "two.jpg", "two.jpg", "three.jpg"]));
  });

  it("reconciles a lost delete for a Member from the receipt after the grant is revoked", async () => {
    window.history.replaceState(null, "", "/photos#library");
    stubPhotosFetch({
      photosItems: [
        { drive_id: "a", path: "one.jpg", name: "one.jpg", taken_at: 1_700_000_000, thumb: "/t1", kind: "image" },
        { drive_id: "a", path: "two.jpg", name: "two.jpg", taken_at: 1_700_000_100, thumb: "/t2", kind: "image" },
      ],
    });
    const baseFetch = globalThis.fetch;
    /** @type {string[]} */
    const deleted = [];
    /** @type {Set<string>} */
    const completedOps = new Set();
    let grantRevoked = false;
    const jsonHeaders = { "Content-Type": "application/json" };
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      const method = (init?.method || "GET").toUpperCase();
      if (method === "GET" && u.includes("/files/delete-receipt?")) {
        // The receipt is readable without any grant on the original path.
        const op = new URL(u, "http://luna.local").searchParams.get("op");
        if (op && completedOps.has(op)) {
          return new Response(JSON.stringify({
            completed: true, path: "two.jpg", trash_path: ".luna-trash/1710000000-two.jpg",
          }), { status: 200, headers: jsonHeaders });
        }
        return new Response("{}", { status: 404, headers: jsonHeaders });
      }
      if (method === "GET" && u.includes(".luna-trash")) {
        if (grantRevoked) {
          // A Member cannot see the trashed entry's origin after the delete
          // revoked the grant. Reconciliation must not depend on this listing.
          throw new TypeError("Failed to fetch");
        }
        return new Response("[]", { status: 200, headers: jsonHeaders });
      }
      if (method === "GET" && u.includes("/files/stat?")) {
        const path = new URL(u, "http://luna.local").searchParams.get("path");
        if (path === "two.jpg") {
          // The landed delete revoked this Member's grant on the file, so the
          // probe gets 403 instead of lunad's 404 `not_found`.
          return new Response(JSON.stringify({ error: "You can't open that file." }), {
            status: 403, headers: jsonHeaders,
          });
        }
      }
      if (method === "DELETE" && u.includes("?path=")) {
        const target = new URL(u, "http://luna.local");
        const path = target.searchParams.get("path");
        deleted.push(path);
        if (path === "two.jpg") {
          // The move landed and its receipt was recorded; only the answer was
          // lost. The Trash entry is no longer readable by this Member.
          const op = target.searchParams.get("op");
          if (op) completedOps.add(op);
          grantRevoked = true;
          throw new TypeError("Failed to fetch");
        }
        return new Response("{}", { status: 200, headers: jsonHeaders });
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client, withToaster: true });
    fireEvent.contextMenu(await screen.findByLabelText("one.jpg"));
    fireEvent.click(screen.getByLabelText("two.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));

    await waitFor(() => expect(deleted).toEqual(["one.jpg", "two.jpg"]));
    // The receipt proves the move even though stat is 403 and Trash is hidden:
    // the batch finishes as a success with no retry list to strand the Member.
    expect(await screen.findByText("Moved 2 items to Trash.")).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Move selected to trash?" })).not.toBeInTheDocument(),
    );
  });

  it("keeps a photo whose refused stat has no matching Trash entry in the retry list", async () => {
    window.history.replaceState(null, "", "/photos#library");
    stubPhotosFetch({
      photosItems: [
        { drive_id: "a", path: "one.jpg", name: "one.jpg", taken_at: 1_700_000_000, thumb: "/t1", kind: "image" },
        { drive_id: "a", path: "two.jpg", name: "two.jpg", taken_at: 1_700_000_100, thumb: "/t2", kind: "image" },
        { drive_id: "a", path: "three.jpg", name: "three.jpg", taken_at: 1_700_000_200, thumb: "/t3", kind: "image" },
      ],
    });
    const baseFetch = globalThis.fetch;
    /** @type {string[]} */
    const deleted = [];
    let failTwo = true;
    const jsonHeaders = { "Content-Type": "application/json" };
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      const method = (init?.method || "GET").toUpperCase();
      if (method === "GET" && u.includes(".luna-trash")) {
        return new Response("[]", { status: 200, headers: jsonHeaders });
      }
      if (method === "GET" && u.includes("/files/stat?")) {
        const path = new URL(u, "http://luna.local").searchParams.get("path");
        if (path === "two.jpg") {
          // An unrelated refusal with no new Trash entry is not evidence of a
          // move, so the item must stay in the retry list.
          return new Response(JSON.stringify({ error: "You can't open that file." }), {
            status: 403, headers: jsonHeaders,
          });
        }
      }
      if (method === "DELETE" && u.includes("?path=")) {
        const path = new URL(u, "http://luna.local").searchParams.get("path");
        deleted.push(path);
        if (path === "two.jpg" && failTwo) throw new TypeError("Failed to fetch");
        return new Response("{}", { status: 200, headers: jsonHeaders });
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client });
    fireEvent.contextMenu(await screen.findByLabelText("one.jpg"));
    fireEvent.click(screen.getByLabelText("two.jpg"));
    fireEvent.click(screen.getByLabelText("three.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));

    await waitFor(() => expect(deleted).toEqual(["one.jpg", "two.jpg"]));
    await waitFor(() =>
      expect(screen.getByText(/Luna will move 2 items to Trash/)).toBeInTheDocument(),
    );
    failTwo = false;
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(deleted).toEqual(["one.jpg", "two.jpg", "two.jpg", "three.jpg"]));
  });

  it("shows no stranded error toast after a successful retry", async () => {
    window.history.replaceState(null, "", "/photos#library");
    stubPhotosFetch();
    const baseFetch = globalThis.fetch;
    let failTwo = true;
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      if ((init?.method || "GET").toUpperCase() === "GET" && u.includes(".luna-trash")) {
        return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if ((init?.method || "GET").toUpperCase() === "GET" && u.includes("/files/stat?")) {
        return new Response(JSON.stringify({ name: "two.jpg", kind: "file" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if ((init?.method || "GET").toUpperCase() === "DELETE" && u.includes("?path=")) {
        if (new URL(u, "http://luna.local").searchParams.get("path") === "two.jpg" && failTwo) {
          return new Response(JSON.stringify({ error: "Couldn't move it" }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client, withToaster: true });
    fireEvent.contextMenu(await screen.findByLabelText("one.jpg"));
    fireEvent.click(screen.getByLabelText("two.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));

    expect(await screen.findByText(/Couldn't move it/)).toBeInTheDocument();
    failTwo = false;
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    expect(await screen.findByText("Moved to Trash.")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText(/Couldn't move it/)).not.toBeInTheDocument());
  });

  it("preserves a distinct scan completion through a multi-page jump despite the throttle", async () => {
    vi.stubGlobal("IntersectionObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    let found = 1;
    /** @type {Map<number, () => void>} */
    const holds = new Map();
    /** @type {Promise<void>[]} */
    const pending = [];
    let firstPageCalls = 0;
    const jsonHeaders = { "Content-Type": "application/json" };
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const u = String(url);
      if (u.includes("/auth/me") || u.endsWith("/auth/status")) {
        return new Response(JSON.stringify({ id: "1", username: "max", role: "admin", has_admin: true }), { status: 200, headers: jsonHeaders });
      }
      if (u.includes("/setup")) {
        return new Response(JSON.stringify({ name: "Luna", setup_completed: true }), { status: 200, headers: jsonHeaders });
      }
      if (u.endsWith("/drives")) {
        return new Response(JSON.stringify([{ id: "a", label: "Family" }]), { status: 200, headers: jsonHeaders });
      }
      if (u.includes("/photos/status")) {
        return new Response(JSON.stringify({
          scanning: false, pending: 0, busy: false, phase: "idle",
          found_count: found, drive_id: null, drive_label: null, last_error: null,
        }), { status: 200, headers: jsonHeaders });
      }
      if (u.startsWith("/api/v1/photos?")) {
        const offset = Number(new URL(u, "http://luna.local").searchParams.get("offset"));
        if (offset === 0) {
          firstPageCalls += 1;
          return new Response(JSON.stringify({
            items: [{ drive_id: "a", path: "one.jpg", name: "one.jpg", taken_at: 1_700_000_000, thumb: "/t1", kind: "image" }],
            next_offset: 1, has_more: true,
          }), { status: 200, headers: jsonHeaders });
        }
        if (!holds.has(offset)) {
          holds.set(offset, () => {});
          pending.push(new Promise((resolve) => { holds.set(offset, resolve); }));
        }
        await pending[offset - 1];
        const day = offset === 1 ? 946_684_800 : 833_030_400;
        const path = offset === 1 ? "two.jpg" : "three.jpg";
        return new Response(JSON.stringify({
          items: [{ drive_id: "a", path, name: path, taken_at: day, thumb: `/t${offset}`, kind: "image" }],
          next_offset: offset + 1, has_more: offset < 2,
        }), { status: 200, headers: jsonHeaders });
      }
      return new Response("[]", { status: 200, headers: jsonHeaders });
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const user = userEvent.setup();
    renderPhotos({ client });
    expect(await screen.findByLabelText("one.jpg")).toBeInTheDocument();

    // Arm the idle throttle with a first completion refresh while idle.
    found = 2;
    await act(async () => { await client.invalidateQueries({ queryKey: ["photos-status"] }); });
    await waitFor(() => expect(firstPageCalls).toBeGreaterThanOrEqual(2));

    await user.click(screen.getByRole("button", { name: "More options" }));
    await user.click(await screen.findByRole("menuitem", { name: "Jump to a day" }));
    fireEvent.change(screen.getByLabelText("Day to jump to"), { target: { value: "1990-01-01" } });
    expect(await screen.findByText("Loading more…")).toBeInTheDocument();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    // A second, distinct completion lands while the jump is paging. An
    // identical tick must not replace it, and a settled-page gap must not let
    // the queue drain before the jump requests its next page.
    found = 3;
    await act(async () => { await client.invalidateQueries({ queryKey: ["photos-status"] }); });
    await act(async () => { await client.invalidateQueries({ queryKey: ["photos-status"] }); });
    const beforeCompletion = firstPageCalls;
    await act(async () => { holds.get(1)?.(); });
    await waitFor(() => expect(holds.has(2)).toBe(true));
    expect(firstPageCalls).toBe(beforeCompletion);

    await act(async () => { holds.get(2)?.(); });
    expect(await screen.findByLabelText("three.jpg")).toBeInTheDocument();
    // The distinct completion runs even though the throttle window from the
    // first refresh has not elapsed.
    await waitFor(() => expect(firstPageCalls).toBeGreaterThan(beforeCompletion));
  });

  it("keeps a newer selection when a dismissed batch finishes later", async () => {
    window.history.replaceState(null, "", "/photos#library");
    stubPhotosFetch({
      photosItems: [
        { drive_id: "a", path: "one.jpg", name: "one.jpg", taken_at: 1_700_000_000, thumb: "/t1", kind: "image" },
        { drive_id: "a", path: "two.jpg", name: "two.jpg", taken_at: 1_700_000_100, thumb: "/t2", kind: "image" },
        { drive_id: "a", path: "three.jpg", name: "three.jpg", taken_at: 1_700_000_200, thumb: "/t3", kind: "image" },
      ],
    });
    const baseFetch = globalThis.fetch;
    let releasePending;
    const pendingHold = new Promise((resolve) => { releasePending = resolve; });
    let heldStarted = false;
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      if ((init?.method || "GET").toUpperCase() === "DELETE" && new URL(u, "http://luna.local").searchParams.get("path") === "two.jpg") {
        heldStarted = true;
        await pendingHold;
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client, withToaster: true });
    fireEvent.contextMenu(await screen.findByLabelText("one.jpg"));
    fireEvent.click(screen.getByLabelText("two.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(heldStarted).toBe(true));
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Move selected to trash?" })).not.toBeInTheDocument(),
    );

    // A different selection belongs to a new task, not to the old batch.
    fireEvent.contextMenu(screen.getByLabelText("three.jpg"));
    fireEvent.click(screen.getByLabelText("one.jpg"));
    fireEvent.click(screen.getByLabelText("two.jpg"));
    expect(await screen.findByText("1 selected")).toBeInTheDocument();
    await act(async () => { releasePending(); });
    expect(await screen.findByText("Moved 2 items to Trash.")).toBeInTheDocument();
    expect(screen.getByText("1 selected")).toBeInTheDocument();
  });

  it("does not page from the sentinel while a completion refetch is running", async () => {
    /** @type {IntersectionObserverCallback | null} */
    let observerCallback = null;
    vi.stubGlobal("IntersectionObserver", class {
      /** @param {IntersectionObserverCallback} cb */
      constructor(cb) { observerCallback = cb; }
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    let found = 1;
    let releaseFirst;
    const firstHold = new Promise((resolve) => { releaseFirst = resolve; });
    let firstCalls = 0;
    let laterCalls = 0;
    const jsonHeaders = { "Content-Type": "application/json" };
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const u = String(url);
      if (u.includes("/auth/me") || u.endsWith("/auth/status")) {
        return new Response(JSON.stringify({ id: "1", username: "max", role: "admin", has_admin: true }), { status: 200, headers: jsonHeaders });
      }
      if (u.includes("/setup")) {
        return new Response(JSON.stringify({ name: "Luna", setup_completed: true }), { status: 200, headers: jsonHeaders });
      }
      if (u.endsWith("/drives")) {
        return new Response(JSON.stringify([{ id: "a", label: "Family" }]), { status: 200, headers: jsonHeaders });
      }
      if (u.includes("/photos/status")) {
        return new Response(JSON.stringify({
          scanning: false, pending: 0, busy: false, phase: "idle",
          found_count: found, drive_id: null, drive_label: null, last_error: null,
        }), { status: 200, headers: jsonHeaders });
      }
      if (u.startsWith("/api/v1/photos?")) {
        const offset = Number(new URL(u, "http://luna.local").searchParams.get("offset"));
        if (offset === 0) {
          firstCalls += 1;
          if (firstCalls > 1) await firstHold;
          return new Response(JSON.stringify({
            items: [{ drive_id: "a", path: "one.jpg", name: "one.jpg", taken_at: 1_700_000_000, thumb: "/t1", kind: "image" }],
            next_offset: 1, has_more: true,
          }), { status: 200, headers: jsonHeaders });
        }
        laterCalls += 1;
        return new Response(JSON.stringify({
          items: [{ drive_id: "a", path: "two.jpg", name: "two.jpg", taken_at: 946_684_800, thumb: "/t2", kind: "image" }],
          next_offset: 2, has_more: false,
        }), { status: 200, headers: jsonHeaders });
      }
      return new Response("[]", { status: 200, headers: jsonHeaders });
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client });
    expect(await screen.findByLabelText("one.jpg")).toBeInTheDocument();
    const before = laterCalls;

    found = 2;
    await act(async () => { await client.invalidateQueries({ queryKey: ["photos-status"] }); });
    await waitFor(() => expect(firstCalls).toBeGreaterThan(1));
    // The sentinel fires while the completion refetch is held open.
    await act(async () => {
      observerCallback?.([/** @type {any} */ ({ isIntersecting: true })], /** @type {any} */ ({}));
      // PhotoTimeline defers the sentinel callback by two animation frames.
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    expect(laterCalls).toBe(before);
    await act(async () => { releaseFirst(); });
    await waitFor(() => expect(firstCalls).toBeGreaterThan(1));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    await act(async () => {
      observerCallback?.([/** @type {any} */ ({ isIntersecting: true })], /** @type {any} */ ({}));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    await waitFor(() => expect(laterCalls).toBeGreaterThan(before));
  });

  it("clears the whole selection after a partial trash batch is retried", async () => {
    window.history.replaceState(null, "", "/photos#library");
    stubPhotosFetch({
      photosItems: [
        { drive_id: "a", path: "one.jpg", name: "one.jpg", taken_at: 1_700_000_000, thumb: "/t1", kind: "image" , generation: "gen-one"},
        { drive_id: "a", path: "two.jpg", name: "two.jpg", taken_at: 1_700_000_100, thumb: "/t2", kind: "image" , generation: "gen-two"},
        { drive_id: "a", path: "three.jpg", name: "three.jpg", taken_at: 1_700_000_200, thumb: "/t3", kind: "image" , generation: "gen-three"},
      ],
    });
    const baseFetch = globalThis.fetch;
    const items = [
      { drive_id: "a", path: "one.jpg", name: "one.jpg", taken_at: 1_700_000_000, thumb: "/t1", kind: "image" , generation: "gen-one"},
      { drive_id: "a", path: "two.jpg", name: "two.jpg", taken_at: 1_700_000_100, thumb: "/t2", kind: "image" , generation: "gen-two"},
      { drive_id: "a", path: "three.jpg", name: "three.jpg", taken_at: 1_700_000_200, thumb: "/t3", kind: "image" , generation: "gen-three"},
    ];
    const deleted = new Set();
    let failTwo = true;
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      if ((init?.method || "GET").toUpperCase() === "GET" && u.startsWith("/api/v1/photos?")) {
        return new Response(JSON.stringify({
          items: items.filter((p) => !deleted.has(p.path)), next_offset: 0, has_more: false,
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if ((init?.method || "GET").toUpperCase() === "GET" && u.includes(".luna-trash")) {
        return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if ((init?.method || "GET").toUpperCase() === "GET" && u.includes("/files/stat?")) {
        return new Response(JSON.stringify({ name: "two.jpg", kind: "file" }), {
          status: 200, headers: { "Content-Type": "application/json" },
        });
      }
      if ((init?.method || "GET").toUpperCase() === "DELETE" && u.includes("?path=")) {
        const path = new URL(u, "http://luna.local").searchParams.get("path");
        if (path === "two.jpg" && failTwo) {
          return new Response(JSON.stringify({ error: "Couldn't move it" }), {
            status: 500, headers: { "Content-Type": "application/json" },
          });
        }
        deleted.add(path);
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client, withToaster: true });
    fireEvent.contextMenu(await screen.findByLabelText("one.jpg"));
    fireEvent.click(screen.getByLabelText("two.jpg"));
    fireEvent.click(screen.getByLabelText("three.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    expect(await screen.findByText(/Luna will move 2 items to Trash/)).toBeInTheDocument();
    failTwo = false;
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    expect(await screen.findByText("Moved 2 items to Trash.")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("3 selected")).not.toBeInTheDocument());
  });

  it("moves eligible photos when another drive's Trash listing is refused", async () => {
    window.history.replaceState(null, "", "/photos#library");
    stubPhotosFetch({
      drives: [{ id: "a", label: "Family" }, { id: "b", label: "Travel" }],
      photosItems: [
        { drive_id: "a", path: "one.jpg", name: "one.jpg", taken_at: 1_700_000_000, thumb: "/t1", kind: "image" , generation: "gen-one"},
        { drive_id: "b", path: "two.jpg", name: "two.jpg", taken_at: 1_700_000_100, thumb: "/t2", kind: "image" , generation: "gen-two"},
      ],
    });
    const baseFetch = globalThis.fetch;
    /** @type {string[]} */
    const deleted = [];
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      if ((init?.method || "GET").toUpperCase() === "GET"
          && u.includes("drives/b/files?path=.luna-trash")) {
        return new Response(JSON.stringify({ error: "Only an Admin can change this drive." }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        });
      }
      if ((init?.method || "GET").toUpperCase() === "DELETE" && u.includes("?path=")) {
        deleted.push(new URL(u, "http://luna.local").searchParams.get("path"));
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client, withToaster: true });
    fireEvent.contextMenu(await screen.findByLabelText("one.jpg"));
    fireEvent.click(screen.getByLabelText("two.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));

    expect(await screen.findByText("Moved to Trash.")).toBeInTheDocument();
    expect(deleted).toEqual(["one.jpg"]);
    expect(screen.getByText("Some photos weren't moved.")).toBeInTheDocument();
    // The photo on the unreadable drive was never deleted, so it stays selected.
    expect(screen.getByText("1 selected")).toBeInTheDocument();
  });

  it("reports a mixed-drive batch only after its delete settles", async () => {
    window.history.replaceState(null, "", "/photos#library");
    stubPhotosFetch({
      drives: [{ id: "a", label: "Family" }, { id: "b", label: "Travel" }],
      photosItems: [
        { drive_id: "a", path: "one.jpg", name: "one.jpg", taken_at: 1_700_000_000, thumb: "/t1", kind: "image" , generation: "gen-one"},
        { drive_id: "b", path: "two.jpg", name: "two.jpg", taken_at: 1_700_000_100, thumb: "/t2", kind: "image" , generation: "gen-two"},
      ],
    });
    const baseFetch = globalThis.fetch;
    let releaseDelete;
    const deleteHold = new Promise((resolve) => { releaseDelete = resolve; });
    let deleteStarted = false;
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      if ((init?.method || "GET").toUpperCase() === "GET"
          && u.includes("drives/b/files?path=.luna-trash")) {
        return new Response(JSON.stringify({ error: "Only an Admin can change this drive." }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        });
      }
      if ((init?.method || "GET").toUpperCase() === "DELETE" && u.includes("?path=")) {
        deleteStarted = true;
        await deleteHold;
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client, withToaster: true });
    fireEvent.contextMenu(await screen.findByLabelText("one.jpg"));
    fireEvent.click(screen.getByLabelText("two.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));

    await waitFor(() => expect(deleteStarted).toBe(true));
    // The snapshot already knows drive b is unreadable, but nothing has moved
    // yet: neither outcome may be announced while the delete is still running.
    expect(screen.queryByText("Moved to Trash.")).not.toBeInTheDocument();
    expect(screen.queryByText("Some photos weren't moved.")).not.toBeInTheDocument();

    await act(async () => { releaseDelete(); });
    expect(await screen.findByText("Moved to Trash.")).toBeInTheDocument();
    expect(screen.getByText("Some photos weren't moved.")).toBeInTheDocument();
    expect(screen.getByText("1 selected")).toBeInTheDocument();
  });

  it("reconciles a confirmed move when a dismissed partial batch is reopened", async () => {
    window.history.replaceState(null, "", "/photos#library");
    stubPhotosFetch();
    const baseFetch = globalThis.fetch;
    const items = [
      { drive_id: "a", path: "one.jpg", name: "one.jpg", taken_at: 1_700_000_000, thumb: "/t1", kind: "image" , generation: "gen-one"},
      { drive_id: "b", path: "two.jpg", name: "two.jpg", taken_at: 1_700_000_100, thumb: "/t2", kind: "image" , generation: "gen-two"},
      { drive_id: "b", path: "three.jpg", name: "three.jpg", taken_at: 1_700_000_200, thumb: "/t3", kind: "image" , generation: "gen-three"},
    ];
    const deleted = new Set();
    let failTwo = true;
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      if ((init?.method || "GET").toUpperCase() === "GET" && u.startsWith("/api/v1/photos?")) {
        return new Response(JSON.stringify({
          items: items.filter((p) => !deleted.has(p.path)), next_offset: 0, has_more: false,
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if ((init?.method || "GET").toUpperCase() === "GET" && u.includes(".luna-trash")) {
        return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if ((init?.method || "GET").toUpperCase() === "GET" && u.includes("/files/stat?")) {
        return new Response(JSON.stringify({ name: "two.jpg", kind: "file" }), {
          status: 200, headers: { "Content-Type": "application/json" },
        });
      }
      if ((init?.method || "GET").toUpperCase() === "DELETE" && u.includes("?path=")) {
        const path = new URL(u, "http://luna.local").searchParams.get("path");
        if (path === "two.jpg" && failTwo) {
          return new Response(JSON.stringify({ error: "Couldn't move it" }), {
            status: 500, headers: { "Content-Type": "application/json" },
          });
        }
        deleted.add(path);
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client, withToaster: true });
    fireEvent.contextMenu(await screen.findByLabelText("one.jpg"));
    fireEvent.click(screen.getByLabelText("two.jpg"));
    fireEvent.click(screen.getByLabelText("three.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));

    // one.jpg landed. Its key must leave the live selection even though the
    // dialog is still open with two.jpg and three.jpg to retry.
    expect(await screen.findByText("2 selected")).toBeInTheDocument();
    expect(screen.queryByText("3 selected")).not.toBeInTheDocument();
    await waitFor(() => expect(screen.queryByLabelText("one.jpg")).not.toBeInTheDocument());

    // Dismiss and reopen: the new batch holds only the photos still in the
    // grid, so it must agree with the selection on every remaining delete.
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Move selected to trash?" })).not.toBeInTheDocument(),
    );
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    expect(screen.getByText(/Luna will move 2 items to Trash/)).toBeInTheDocument();
    failTwo = false;
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    expect(await screen.findByText("Moved 2 items to Trash.")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("2 selected")).not.toBeInTheDocument());
  });

  it("holds a queued scan refresh until a deep-linked restore finishes paging", async () => {
    // The sentinel must not page on its own; the restore owns the next page.
    vi.stubGlobal("IntersectionObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    const p = `${encodeURIComponent("a")}|${encodeURIComponent("two.jpg")}`;
    window.history.replaceState(null, "", `/photos#library?p=${p}`);
    const baseFetch = globalThis.fetch;
    let busy = true;
    let releaseFirst;
    const firstHold = new Promise((resolve) => { releaseFirst = resolve; });
    let holdFirst = true;
    let firstCalls = 0;
    const jsonHeaders = { "Content-Type": "application/json" };
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      if (u.includes("/auth/me") || u.endsWith("/auth/status")) {
        return new Response(
          JSON.stringify({ id: "1", username: "max", role: "admin", has_admin: true }),
          { status: 200, headers: jsonHeaders },
        );
      }
      if (u.includes("/setup")) {
        return new Response(JSON.stringify({ name: "Luna", setup_completed: true }), {
          status: 200, headers: jsonHeaders,
        });
      }
      if (u.endsWith("/drives")) {
        return new Response(JSON.stringify([{ id: "a", label: "Family" }]), {
          status: 200, headers: jsonHeaders,
        });
      }
      if (u.includes("/photos/status")) {
        return new Response(JSON.stringify({
          scanning: busy,
          pending: busy ? 1 : 0,
          busy,
          phase: busy ? "scanning" : "idle",
          found_count: 1,
          drive_id: busy ? "a" : null,
          drive_label: busy ? "Family" : null,
          last_error: null,
        }), { status: 200, headers: jsonHeaders });
      }
      if (u.startsWith("/api/v1/photos?") && !u.includes("month_day=")) {
        const offset = Number(new URL(u, "http://luna.local").searchParams.get("offset"));
        if (offset === 0) {
          firstCalls += 1;
          if (firstCalls === 1 && holdFirst) await firstHold;
          return new Response(JSON.stringify({
            items: firstCalls === 1
              ? [{ drive_id: "a", path: "one.jpg", name: "one.jpg", taken_at: 1_700_000_000, thumb: "/t1", kind: "image", generation: "gen-one" }]
              : [
                { drive_id: "a", path: "one.jpg", name: "one.jpg", taken_at: 1_700_000_000, thumb: "/t1", kind: "image" , generation: "gen-one"},
                { drive_id: "a", path: "new.jpg", name: "new.jpg", taken_at: 1_699_500_000, thumb: "/tn", kind: "image" },
              ],
            next_offset: 1,
            has_more: true,
          }), { status: 200, headers: jsonHeaders });
        }
        return new Response(JSON.stringify({
          items: [{ drive_id: "a", path: "two.jpg", name: "two.jpg", taken_at: 1_699_000_000, thumb: "/t2", kind: "image", generation: "gen-two" }],
          next_offset: 2, has_more: false,
        }), { status: 200, headers: jsonHeaders });
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client });

    await waitFor(() => expect(firstCalls).toBe(1));
    // The scan finishes while page one is still in flight, so its completion
    // is queued instead of refetching the page the restore still needs.
    busy = false;
    await act(async () => { await client.invalidateQueries({ queryKey: ["photos-status"] }); });
    holdFirst = false;
    await act(async () => { releaseFirst(); });

    expect(await screen.findByRole("dialog", { name: "two.jpg" })).toBeInTheDocument();
    // The queued completion's refetch ran after the restore and was not
    // cancelled by its next-page fetch, so its new photo is on screen.
    expect(await screen.findByLabelText("new.jpg")).toBeInTheDocument();
  });

  it("reconciles a lost delete when a skipped photo makes the groups equal", async () => {
    window.history.replaceState(null, "", "/photos#library");
    stubPhotosFetch({
      drives: [{ id: "a", label: "Family" }, { id: "b", label: "Travel" }],
      photosItems: [
        { drive_id: "a", path: "one.jpg", name: "one.jpg", taken_at: 1_700_000_000, thumb: "/t1", kind: "image" },
        { drive_id: "b", path: "two.jpg", name: "two.jpg", taken_at: 1_700_000_100, thumb: "/t2", kind: "image" },
      ],
    });
    const baseFetch = globalThis.fetch;
    /** @type {string[]} */
    const deleted = [];
    /** @type {{name: string, original_path: string, kind: string}[]} */
    const trashEntries = [];
    const jsonHeaders = { "Content-Type": "application/json" };
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      const method = (init?.method || "GET").toUpperCase();
      if (method === "GET" && u.includes("drives/b/files?path=.luna-trash")) {
        return new Response(JSON.stringify({ error: "Only an Admin can change this drive." }), {
          status: 403, headers: jsonHeaders,
        });
      }
      if (method === "GET" && u.includes(".luna-trash")) {
        return new Response(JSON.stringify(trashEntries), { status: 200, headers: jsonHeaders });
      }
      if (method === "GET" && u.includes("/files/stat?")) {
        return new Response(JSON.stringify({
          error: "Luna can't find that file or folder.", code: "not_found",
        }), { status: 404, headers: jsonHeaders });
      }
      if (method === "DELETE" && u.includes("?path=")) {
        const path = new URL(u, "http://luna.local").searchParams.get("path");
        deleted.push(path);
        // The delete lands, but its answer never arrives.
        trashEntries.push({ name: "1710000000-one.jpg", original_path: "one.jpg", kind: "file" });
        throw new TypeError("Failed to fetch");
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client, withToaster: true });
    fireEvent.contextMenu(await screen.findByLabelText("one.jpg"));
    fireEvent.click(screen.getByLabelText("two.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));

    // One photo was skipped and one was eligible, so the narrowed groups are
    // the same size. The lost delete must still be probed and confirmed.
    expect(await screen.findByText("Moved to Trash.")).toBeInTheDocument();
    expect(screen.getByText("Some photos weren't moved.")).toBeInTheDocument();
    expect(deleted).toEqual(["one.jpg"]);
    expect(screen.getByText("1 selected")).toBeInTheDocument();
  });

  it("reuses the original Trash baseline after a dismissed batch is reopened", async () => {
    window.history.replaceState(null, "", "/photos#library");
    stubPhotosFetch({
      photosItems: [
        { drive_id: "a", path: "two.jpg", name: "two.jpg", taken_at: 1_700_000_100, thumb: "/t2", kind: "image" },
        { drive_id: "a", path: "three.jpg", name: "three.jpg", taken_at: 1_700_000_200, thumb: "/t3", kind: "image" },
      ],
    });
    const baseFetch = globalThis.fetch;
    /** @type {string[]} */
    const deleted = [];
    /** @type {{name: string, original_path: string, kind: string}[]} */
    const trashEntries = [];
    let probes = 0;
    const jsonHeaders = { "Content-Type": "application/json" };
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      const method = (init?.method || "GET").toUpperCase();
      if (method === "GET" && u.includes(".luna-trash")) {
        return new Response(JSON.stringify(trashEntries), { status: 200, headers: jsonHeaders });
      }
      if (method === "GET" && u.includes("/files/stat?")) {
        const path = new URL(u, "http://luna.local").searchParams.get("path");
        if (path === "two.jpg") {
          probes += 1;
          // The first reconciliation probe is lost too, so the landed delete
          // stays unresolved when this dialog is dismissed.
          if (probes === 1) throw new TypeError("Failed to fetch");
          return new Response(JSON.stringify({
            error: "Luna can't find that file or folder.", code: "not_found",
          }), { status: 404, headers: jsonHeaders });
        }
        return new Response(JSON.stringify({ name: path, kind: "file" }), {
          status: 200, headers: jsonHeaders,
        });
      }
      if (method === "DELETE" && u.includes("?path=")) {
        const path = new URL(u, "http://luna.local").searchParams.get("path");
        deleted.push(path);
        if (path === "two.jpg") {
          if (!trashEntries.length) {
            trashEntries.push({ name: "1710000000-two.jpg", original_path: "two.jpg", kind: "file" });
            throw new TypeError("Failed to fetch");
          }
          // A stray retry DELETE would hit the already-emptied path; the
          // pre-delete probe's 404 is what reconciles against the first
          // batch's retained baseline.
          return new Response(JSON.stringify({
            error: "Luna can't find that file or folder.", code: "not_found",
          }), { status: 404, headers: jsonHeaders });
        }
        return new Response("{}", { status: 200, headers: jsonHeaders });
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client, withToaster: true });
    fireEvent.contextMenu(await screen.findByLabelText("two.jpg"));
    fireEvent.click(screen.getByLabelText("three.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));

    await waitFor(() => expect(deleted).toEqual(["two.jpg"]));
    expect(await screen.findByText(/Luna will move 2 items to Trash/)).toBeInTheDocument();

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Move selected to trash?" })).not.toBeInTheDocument(),
    );
    // Reopening must not list Trash again: the new snapshot would already hold
    // the entry the first delete created, and two.jpg would block three.jpg.
    // The retry's pre-delete probe reconciles two.jpg from its retained
    // baseline, so no second DELETE touches that path and three.jpg is the
    // only new move.
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));

    await waitFor(() => expect(deleted).toEqual(["two.jpg", "three.jpg"]));
    expect(await screen.findByText("Moved 2 items to Trash.")).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Move selected to trash?" })).not.toBeInTheDocument(),
    );
  });

  it("reports a skipped drive separately once a mixed batch's retry settles", async () => {
    window.history.replaceState(null, "", "/photos#library");
    stubPhotosFetch({
      drives: [{ id: "a", label: "Family" }, { id: "b", label: "Travel" }],
      photosItems: [
        { drive_id: "a", path: "one.jpg", name: "one.jpg", taken_at: 1_700_000_000, thumb: "/t1", kind: "image" },
        { drive_id: "b", path: "two.jpg", name: "two.jpg", taken_at: 1_700_000_100, thumb: "/t2", kind: "image" },
        { drive_id: "a", path: "three.jpg", name: "three.jpg", taken_at: 1_700_000_200, thumb: "/t3", kind: "image" },
      ],
    });
    const baseFetch = globalThis.fetch;
    /** @type {string[]} */
    const deleted = [];
    let failThree = true;
    const jsonHeaders = { "Content-Type": "application/json" };
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      const method = (init?.method || "GET").toUpperCase();
      if (method === "GET" && u.includes("drives/b/files?path=.luna-trash")) {
        return new Response(JSON.stringify({ error: "Only an Admin can change this drive." }), {
          status: 403, headers: jsonHeaders,
        });
      }
      if (method === "GET" && u.includes(".luna-trash")) {
        return new Response("[]", { status: 200, headers: jsonHeaders });
      }
      if (method === "GET" && u.includes("/files/stat?")) {
        return new Response(JSON.stringify({ name: "three.jpg", kind: "file" }), {
          status: 200, headers: jsonHeaders,
        });
      }
      if (method === "DELETE" && u.includes("?path=")) {
        const path = new URL(u, "http://luna.local").searchParams.get("path");
        deleted.push(path);
        if (path === "three.jpg" && failThree) {
          return new Response(JSON.stringify({ error: "Couldn't move it" }), {
            status: 500, headers: jsonHeaders,
          });
        }
        return new Response("{}", { status: 200, headers: jsonHeaders });
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client, withToaster: true });
    fireEvent.contextMenu(await screen.findByLabelText("one.jpg"));
    fireEvent.click(screen.getByLabelText("two.jpg"));
    fireEvent.click(screen.getByLabelText("three.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));

    await waitFor(() => expect(deleted).toEqual(["one.jpg", "three.jpg"]));
    expect(await screen.findByText(/Luna will move 1 items to Trash/)).toBeInTheDocument();
    // Eligible photos are still waiting in the retry list: neither outcome is
    // announced yet, and the skipped drive must not claim the rest moved.
    expect(screen.queryByText("Some photos weren't moved.")).not.toBeInTheDocument();
    expect(screen.queryByText("Moved to Trash.")).not.toBeInTheDocument();

    failThree = false;
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    expect(await screen.findByText("Moved to Trash.")).toBeInTheDocument();
    expect(screen.getByText("Some photos weren't moved.")).toBeInTheDocument();
    expect(screen.getByText(
      "Luna couldn't check Trash on that drive. They're still in your library.",
    )).toBeInTheDocument();
  });

  it("queues a scan completion while a deep-link restore is still pending", async () => {
    vi.stubGlobal("IntersectionObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    let releaseAlbums;
    const albumsHold = new Promise((resolve) => { releaseAlbums = resolve; });
    const baseFetch = globalThis.fetch;
    let busy = true;
    let photoCalls = 0;
    const jsonHeaders = { "Content-Type": "application/json" };
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      if (u.includes("/auth/me") || u.endsWith("/auth/status")) {
        return new Response(
          JSON.stringify({ id: "1", username: "max", role: "admin", has_admin: true }),
          { status: 200, headers: jsonHeaders },
        );
      }
      if (u.includes("/setup")) {
        return new Response(JSON.stringify({ name: "Luna", setup_completed: true }), {
          status: 200, headers: jsonHeaders,
        });
      }
      if (u.endsWith("/drives")) {
        return new Response(JSON.stringify([{ id: "a", label: "Family" }]), {
          status: 200, headers: jsonHeaders,
        });
      }
      if (u.includes("/members") || u.includes("/invites")) {
        return new Response("[]", { status: 200, headers: jsonHeaders });
      }
      if (u.includes("/photos/status")) {
        return new Response(JSON.stringify({
          scanning: busy, pending: busy ? 1 : 0, busy,
          phase: busy ? "scanning" : "idle", found_count: 1,
          drive_id: busy ? "a" : null, drive_label: busy ? "Family" : null,
          last_error: null,
        }), { status: 200, headers: jsonHeaders });
      }
      if (u.includes("/photos/places")) {
        return new Response("[]", { status: 200, headers: jsonHeaders });
      }
      if (u.includes("/photos/albums")) {
        await albumsHold;
        return new Response(JSON.stringify([
          { id: "al1", home_drive_id: "a", name: "Trip", item_count: 1 },
        ]), { status: 200, headers: jsonHeaders });
      }
      if (u.startsWith("/api/v1/photos?")) {
        photoCalls += 1;
        return new Response(JSON.stringify({
          items: [{ drive_id: "a", path: "beach.jpg", name: "beach.jpg", taken_at: 1_700_000_000, thumb: "/t0", kind: "image" }],
          next_offset: 1, has_more: false,
        }), { status: 200, headers: jsonHeaders });
      }
      return baseFetch(url, init);
    }));

    const p = `${encodeURIComponent("a")}|${encodeURIComponent("beach.jpg")}`;
    window.history.replaceState(null, "", `/photos#albums/a/al1?p=${p}`);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client });

    await waitFor(() => expect(photoCalls).toBe(1));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    // The album listing is still held, so the restore is pending with the
    // first page settled and no listing request in flight.
    const before = photoCalls;
    busy = false;
    await act(async () => { await client.invalidateQueries({ queryKey: ["photos-status"] }); });
    expect(photoCalls).toBe(before);

    await act(async () => {
      releaseAlbums();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(await screen.findByRole("dialog", { name: "beach.jpg" })).toBeInTheDocument();
  });

  it("keeps each photo's own Trash baseline when two on one drive fail in separate batches", async () => {
    window.history.replaceState(null, "", "/photos#library");
    stubPhotosFetch({
      photosItems: [
        { drive_id: "a", path: "two.jpg", name: "two.jpg", taken_at: 1_700_000_100, thumb: "/t2", kind: "image" },
        { drive_id: "a", path: "three.jpg", name: "three.jpg", taken_at: 1_700_000_200, thumb: "/t3", kind: "image" },
      ],
    });
    const baseFetch = globalThis.fetch;
    /** @type {string[]} */
    const deleted = [];
    /** @type {{name: string, original_path: string, kind: string}[]} */
    const trashEntries = [];
    let failedProbes = 0;
    const jsonHeaders = { "Content-Type": "application/json" };
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      const method = (init?.method || "GET").toUpperCase();
      if (method === "GET" && u.includes(".luna-trash")) {
        return new Response(JSON.stringify(trashEntries), { status: 200, headers: jsonHeaders });
      }
      if (method === "GET" && u.includes("/files/stat?")) {
        // The first probe of each landed delete is lost too, so both deletes
        // stay unresolved when their dialogs are dismissed.
        if (failedProbes < 2) {
          failedProbes += 1;
          throw new TypeError("Failed to fetch");
        }
        const path = new URL(u, "http://luna.local").searchParams.get("path");
        if (trashEntries.some((entry) => entry.original_path === path)) {
          return new Response(JSON.stringify({
            error: "Luna can't find that file or folder.", code: "not_found",
          }), { status: 404, headers: jsonHeaders });
        }
        return new Response(JSON.stringify({ name: path, kind: "file" }), {
          status: 200, headers: jsonHeaders,
        });
      }
      if (method === "DELETE" && u.includes("?path=")) {
        const path = new URL(u, "http://luna.local").searchParams.get("path");
        deleted.push(path);
        if (!trashEntries.some((entry) => entry.original_path === path)) {
          trashEntries.push({
            name: `171000000${trashEntries.length}-${path}`,
            original_path: path,
            kind: "file",
          });
          throw new TypeError("Failed to fetch");
        }
        // Already in Trash on a retry: only the baseline taken before this
        // photo's own delete can reconcile its lost response.
        return new Response(JSON.stringify({
          error: "Luna can't find that file or folder.", code: "not_found",
        }), { status: 404, headers: jsonHeaders });
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client, withToaster: true });

    // First batch: two.jpg lands in Trash but both the delete response and
    // its reconciliation probe are lost.
    fireEvent.contextMenu(await screen.findByLabelText("two.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(deleted).toEqual(["two.jpg"]));
    expect(await screen.findByText(/Luna will move 1 items to Trash/)).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Move selected to trash?" })).not.toBeInTheDocument(),
    );

    // Second batch on the same drive: its Trash snapshot already holds
    // two.jpg's entry, so only three.jpg's own baseline proves its delete.
    fireEvent.click(screen.getByLabelText("two.jpg"));
    fireEvent.contextMenu(screen.getByLabelText("three.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(deleted).toEqual(["two.jpg", "three.jpg"]));
    expect(await screen.findByText(/Luna will move 1 items to Trash/)).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Move selected to trash?" })).not.toBeInTheDocument(),
    );

    // Reopen both together: neither photo's baseline may replace the other's.
    // Both pre-delete probes reconcile against their own baselines, so neither
    // path gets a second DELETE and the batch finishes in one attempt.
    fireEvent.contextMenu(screen.getByLabelText("two.jpg"));
    fireEvent.click(screen.getByLabelText("three.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    // One of the two is reconciled by its own baseline on this attempt; the
    // other stays for one more confirm. Neither path is DELETEd twice.
    expect(await screen.findByText(/Luna will move 1 items to Trash/)).toBeInTheDocument();
    expect(deleted).toEqual(["two.jpg", "three.jpg"]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Move selected to trash?" })).not.toBeInTheDocument(),
    );
    expect(screen.queryByText("2 selected")).not.toBeInTheDocument();
  });

  it("keeps a deep-linked photo through a queued refresh that adds it to a cached page", async () => {
    // The sentinel must not page on its own; the restore owns the next page.
    vi.stubGlobal("IntersectionObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    const p = `${encodeURIComponent("a")}|${encodeURIComponent("two.jpg")}`;
    window.history.replaceState(null, "", `/photos#library?p=${p}`);
    const baseFetch = globalThis.fetch;
    let busy = true;
    let releaseNext;
    const nextHold = new Promise((resolve) => { releaseNext = resolve; });
    let holdNext = true;
    let firstCalls = 0;
    let nextCalls = 0;
    const jsonHeaders = { "Content-Type": "application/json" };
    const one = {
      drive_id: "a", path: "one.jpg", name: "one.jpg", taken_at: 1_700_000_000, thumb: "/t1", kind: "image",
    };
    const two = {
      drive_id: "a", path: "two.jpg", name: "two.jpg", taken_at: 1_699_500_000, thumb: "/t2", kind: "image",
    };
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      if (u.includes("/auth/me") || u.endsWith("/auth/status")) {
        return new Response(
          JSON.stringify({ id: "1", username: "max", role: "admin", has_admin: true }),
          { status: 200, headers: jsonHeaders },
        );
      }
      if (u.includes("/setup")) {
        return new Response(JSON.stringify({ name: "Luna", setup_completed: true }), {
          status: 200, headers: jsonHeaders,
        });
      }
      if (u.endsWith("/drives")) {
        return new Response(JSON.stringify([{ id: "a", label: "Family" }]), {
          status: 200, headers: jsonHeaders,
        });
      }
      if (u.includes("/photos/status")) {
        return new Response(JSON.stringify({
          scanning: busy, pending: busy ? 1 : 0, busy,
          phase: busy ? "scanning" : "idle", found_count: 1,
          drive_id: busy ? "a" : null, drive_label: busy ? "Family" : null,
          last_error: null,
        }), { status: 200, headers: jsonHeaders });
      }
      if (u.startsWith("/api/v1/photos?")) {
        const offset = Number(new URL(u, "http://luna.local").searchParams.get("offset"));
        if (offset === 0) {
          firstCalls += 1;
          // The queued refresh re-reads this cached page with the newly
          // indexed target in it.
          return new Response(JSON.stringify({
            items: firstCalls === 1 ? [one] : [one, two],
            next_offset: 1, has_more: true,
          }), { status: 200, headers: jsonHeaders });
        }
        nextCalls += 1;
        if (holdNext && nextCalls === 1) await nextHold;
        // The listing the restore pages through predates the scan and ends
        // without the linked photo.
        return new Response(JSON.stringify({
          items: [], next_offset: 1, has_more: false,
        }), { status: 200, headers: jsonHeaders });
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client });

    await waitFor(() => expect(nextCalls).toBe(1));
    // The scan finishes while the restore's next page is in flight, so its
    // reload is queued rather than refetching the page the restore needs.
    busy = false;
    await act(async () => { await client.invalidateQueries({ queryKey: ["photos-status"] }); });
    // Let the stale listing settle: this is where the old code stripped `p=`
    // before the queued refresh could reveal the photo.
    holdNext = false;
    await act(async () => { releaseNext(); });

    expect(await screen.findByRole("dialog", { name: "two.jpg" })).toBeInTheDocument();
    expect((await screen.findAllByLabelText("two.jpg")).length).toBeGreaterThan(0);
    expect(window.location.hash).toBe(`#library?p=${p}`);
  });

  it("queues an indexing reload until a deep-link restore finishes", async () => {
    vi.stubGlobal("IntersectionObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    let releaseAlbums;
    const albumsHold = new Promise((resolve) => { releaseAlbums = resolve; });
    const baseFetch = globalThis.fetch;
    let found = 1;
    let photoCalls = 0;
    const jsonHeaders = { "Content-Type": "application/json" };
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      if (u.includes("/auth/me") || u.endsWith("/auth/status")) {
        return new Response(
          JSON.stringify({ id: "1", username: "max", role: "admin", has_admin: true }),
          { status: 200, headers: jsonHeaders },
        );
      }
      if (u.includes("/setup")) {
        return new Response(JSON.stringify({ name: "Luna", setup_completed: true }), {
          status: 200, headers: jsonHeaders,
        });
      }
      if (u.endsWith("/drives")) {
        return new Response(JSON.stringify([{ id: "a", label: "Family" }]), {
          status: 200, headers: jsonHeaders,
        });
      }
      if (u.includes("/members") || u.includes("/invites")) {
        return new Response("[]", { status: 200, headers: jsonHeaders });
      }
      if (u.includes("/photos/status")) {
        return new Response(JSON.stringify({
          scanning: true, pending: 1, busy: true, phase: "scanning",
          found_count: found,
          drive_id: "a", drive_label: "Family", last_error: null,
        }), { status: 200, headers: jsonHeaders });
      }
      if (u.includes("/photos/places")) {
        return new Response("[]", { status: 200, headers: jsonHeaders });
      }
      if (u.includes("/photos/albums")) {
        await albumsHold;
        return new Response(JSON.stringify([
          { id: "al1", home_drive_id: "a", name: "Trip", item_count: 1 },
        ]), { status: 200, headers: jsonHeaders });
      }
      if (u.startsWith("/api/v1/photos?")) {
        photoCalls += 1;
        return new Response(JSON.stringify({
          items: [{
            drive_id: "a", path: "beach.jpg", name: "beach.jpg",
            taken_at: 1_700_000_000, thumb: "/t0", kind: "image",
          }],
          next_offset: 1, has_more: false,
        }), { status: 200, headers: jsonHeaders });
      }
      return baseFetch(url, init);
    }));

    // Fire the four-second indexing tick directly instead of waiting for it.
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    let indexingTick;
    const intervalSpy = vi.spyOn(globalThis, "setInterval").mockImplementation((fn, ms, ...rest) => {
      if (ms === 4000) {
        indexingTick = /** @type {() => void} */ (fn);
        return /** @type {any} */ (-1);
      }
      return realSetInterval(fn, ms, ...rest);
    });
    const clearSpy = vi.spyOn(globalThis, "clearInterval").mockImplementation((id) => {
      if (id === -1) return;
      realClearInterval(id);
    });

    try {
      const p = `${encodeURIComponent("a")}|${encodeURIComponent("beach.jpg")}`;
      window.history.replaceState(null, "", `/photos#albums/a/al1?p=${p}`);
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      renderPhotos({ client });

      await waitFor(() => expect(photoCalls).toBe(1));
      await waitFor(() => expect(indexingTick).toBeDefined());
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      // The album listing is still held, so the restore is pending with the
      // first page settled and no listing request in flight.
      const before = photoCalls;
      found = 2;
      await act(async () => { await client.invalidateQueries({ queryKey: ["photos-status"] }); });
      await act(async () => { indexingTick?.(); });
      // The active timer must queue, not reload every cached page while the
      // restore still needs the next one.
      expect(photoCalls).toBe(before);

      await act(async () => {
        releaseAlbums();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(await screen.findByRole("dialog", { name: "beach.jpg" })).toBeInTheDocument();
      // The restore-done tick drains the queued completion once paging is over.
      await waitFor(() => expect(photoCalls).toBeGreaterThan(before));
    } finally {
      intervalSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });

  it("keeps an indexing completion queued through a later busy status poll", async () => {
    vi.stubGlobal("IntersectionObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    let releaseAlbums;
    const albumsHold = new Promise((resolve) => { releaseAlbums = resolve; });
    const baseFetch = globalThis.fetch;
    let found = 1;
    let photoCalls = 0;
    const jsonHeaders = { "Content-Type": "application/json" };
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      if (u.includes("/auth/me") || u.endsWith("/auth/status")) {
        return new Response(
          JSON.stringify({ id: "1", username: "max", role: "admin", has_admin: true }),
          { status: 200, headers: jsonHeaders },
        );
      }
      if (u.includes("/setup")) {
        return new Response(JSON.stringify({ name: "Luna", setup_completed: true }), {
          status: 200, headers: jsonHeaders,
        });
      }
      if (u.endsWith("/drives")) {
        return new Response(JSON.stringify([{ id: "a", label: "Family" }]), {
          status: 200, headers: jsonHeaders,
        });
      }
      if (u.includes("/members") || u.includes("/invites")) {
        return new Response("[]", { status: 200, headers: jsonHeaders });
      }
      if (u.includes("/photos/status")) {
        return new Response(JSON.stringify({
          scanning: true, pending: 1, busy: true, phase: "scanning",
          found_count: found,
          drive_id: "a", drive_label: "Family", last_error: null,
        }), { status: 200, headers: jsonHeaders });
      }
      if (u.includes("/photos/places")) {
        return new Response("[]", { status: 200, headers: jsonHeaders });
      }
      if (u.includes("/photos/albums")) {
        await albumsHold;
        return new Response(JSON.stringify([
          { id: "al1", home_drive_id: "a", name: "Trip", item_count: 1 },
        ]), { status: 200, headers: jsonHeaders });
      }
      if (u.startsWith("/api/v1/photos?")) {
        photoCalls += 1;
        return new Response(JSON.stringify({
          items: [{
            drive_id: "a", path: "beach.jpg", name: "beach.jpg",
            taken_at: 1_700_000_000, thumb: "/t0", kind: "image",
          }],
          next_offset: 1, has_more: false,
        }), { status: 200, headers: jsonHeaders });
      }
      return baseFetch(url, init);
    }));

    // Fire the four-second indexing tick directly instead of waiting for it.
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    let indexingTick;
    const intervalSpy = vi.spyOn(globalThis, "setInterval").mockImplementation((fn, ms, ...rest) => {
      if (ms === 4000) {
        indexingTick = /** @type {() => void} */ (fn);
        return /** @type {any} */ (-1);
      }
      return realSetInterval(fn, ms, ...rest);
    });
    const clearSpy = vi.spyOn(globalThis, "clearInterval").mockImplementation((id) => {
      if (id === -1) return;
      realClearInterval(id);
    });

    try {
      const p = `${encodeURIComponent("a")}|${encodeURIComponent("beach.jpg")}`;
      window.history.replaceState(null, "", `/photos#albums/a/al1?p=${p}`);
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      renderPhotos({ client });

      await waitFor(() => expect(photoCalls).toBe(1));
      await waitFor(() => expect(indexingTick).toBeDefined());
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      // The album listing is held, so the restore is pending with the first
      // page settled and no listing request in flight.
      const before = photoCalls;
      found = 2;
      await act(async () => { await client.invalidateQueries({ queryKey: ["photos-status"] }); });
      await act(async () => { indexingTick?.(); });
      // The active timer queued a genuine completion; no reload yet.
      expect(photoCalls).toBe(before);

      // Another busy poll arrives while the scan is still running. It must not
      // drop the queued completion: otherwise the restore can exhaust the
      // cached list before the scan ends and strip `p=` from the URL.
      await act(async () => { await client.invalidateQueries({ queryKey: ["photos-status"] }); });
      expect(photoCalls).toBe(before);

      await act(async () => {
        releaseAlbums();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(await screen.findByRole("dialog", { name: "beach.jpg" })).toBeInTheDocument();
      // The queued completion survived the busy poll and ran once paging ended.
      await waitFor(() => expect(photoCalls).toBeGreaterThan(before));
      expect(window.location.hash).toBe(`#albums/a/al1?p=${p}`);
    } finally {
      intervalSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });

  it("sends the listed photo's identity token with a delete", async () => {
    window.history.replaceState(null, "", "/photos#library");
    const photo = {
      drive_id: "a",
      path: "one.jpg",
      name: "one.jpg",
      size: 1200,
      taken_at: 1_700_000_000,
      width: 4000,
      height: 3000,
      thumb: "/t1",
      kind: "image",
      camera_make: "Acme",
      camera_model: "X1",
      lens: "35mm",
      iso: 100,
      flash: 0,
      duration_secs: 0,
    };
    stubPhotosFetch({ photosItems: [photo] });
    const baseFetch = globalThis.fetch;
    /** @type {{ ident: string|null, size: string|null }[]} */
    const deletes = [];
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      if ((init?.method || "GET").toUpperCase() === "DELETE") {
        const params = new URL(String(url), "http://luna.local").searchParams;
        deletes.push({ ident: params.get("ident"), size: params.get("size") });
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client });
    fireEvent.contextMenu(await screen.findByLabelText("one.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));

    await waitFor(() => expect(deletes).toHaveLength(1));
    expect(deletes[0].size).toBe("1200");
    expect(deletes[0].ident).toBe(
      ["one.jpg", 1200, 1_700_000_000, "image", 4000, 3000, "Acme", "X1", "35mm", 100, 0, 0]
        .map((value) => String(value))
        .join("\0"),
    );
  });

  it("keeps the receipt id when a fallback proves the move but the receipt probe fails", async () => {
    window.history.replaceState(null, "", "/photos#library");
    stubPhotosFetch({
      photosItems: [
        {
          drive_id: "a",
          path: "one.jpg",
          name: "one.jpg",
          size: 1200,
          taken_at: 1_700_000_000,
          thumb: "/t1",
          kind: "image",
        },
      ],
    });
    const baseFetch = globalThis.fetch;
    const jsonHeaders = { "Content-Type": "application/json" };
    /** @type {(string|null)[]} */
    const deleteOps = [];
    /** @type {(string|null)[]} */
    const receiptOps = [];
    /** @type {string[]} */
    const order = [];
    /** @type {{name: string, original_path: string, kind: string}[]} */
    const trashEntries = [];
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      const method = (init?.method || "GET").toUpperCase();
      if (method === "DELETE" && u.includes("?path=")) {
        deleteOps.push(new URL(u, "http://luna.local").searchParams.get("op"));
        order.push("delete");
        // The move lands but its answer is lost; no receipt can be read yet.
        trashEntries.push({ name: "1710000000-one.jpg", original_path: "one.jpg", kind: "file" });
        throw new TypeError("Failed to fetch");
      }
      if (method === "GET" && u.includes("/files/delete-receipt?")) {
        receiptOps.push(new URL(u, "http://luna.local").searchParams.get("op"));
        order.push("probe");
        // Receipt repair is unavailable, so the fallback must decide this move.
        return new Response("{}", { status: 500, headers: jsonHeaders });
      }
      if (method === "GET" && u.includes("/files/stat?")) {
        return new Response(
          JSON.stringify({ error: "missing", code: "not_found" }),
          { status: 404, headers: jsonHeaders },
        );
      }
      if (method === "GET" && u.includes(".luna-trash")) {
        return new Response(JSON.stringify(trashEntries), { status: 200, headers: jsonHeaders });
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client, withToaster: true });

    fireEvent.click(await screen.findByLabelText("one.jpg"));
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    fireEvent.click(
      within(screen.getByRole("dialog", { name: "Move to trash?" })).getByRole("button", {
        name: "Move to trash",
      }),
    );
    await waitFor(() => expect(deleteOps).toHaveLength(1));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Move to trash?" }),
      ).not.toBeInTheDocument(),
    );

    // A fallback success with an unsettled receipt must leave the id in place:
    // reopening the photo probes the same receipt rather than minting a fresh
    // one that cannot repair the original move.
    fireEvent.click(screen.getByLabelText("one.jpg"));
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    fireEvent.click(
      within(screen.getByRole("dialog", { name: "Move to trash?" })).getByRole("button", {
        name: "Move to trash",
      }),
    );
    await waitFor(() => expect(receiptOps.length).toBeGreaterThanOrEqual(2));
    expect(new Set(receiptOps)).toEqual(new Set([deleteOps[0]]));
    expect(deleteOps.every((op) => op === deleteOps[0])).toBe(true);
    // The second confirmation probes before any DELETE. A dropped baseline
    // would skip that probe and send another DELETE at the reused path.
    expect(deleteOps).toHaveLength(1);
    expect(order).toEqual(["delete", "probe", "probe"]);
  });

  it("keeps a reconciled photo's receipt id when a later batch photo fails", async () => {
    window.history.replaceState(null, "", "/photos#library");
    const first = {
      drive_id: "a", path: "one.jpg", name: "one.jpg", size: 1200,
      taken_at: 1_700_000_000, thumb: "/t1", kind: "image",
    };
    const second = {
      drive_id: "a", path: "two.jpg", name: "two.jpg", size: 1200,
      taken_at: 1_700_000_100, thumb: "/t2", kind: "image",
    };
    stubPhotosFetch({ photosItems: [first, second] });
    const baseFetch = globalThis.fetch;
    const jsonHeaders = { "Content-Type": "application/json" };
    /** @type {{path: string|null, op: string|null}[]} */
    const deletes = [];
    /** @type {(string|null)[]} */
    const probes = [];
    /** @type {{name: string, original_path: string, kind: string}[]} */
    const trashEntries = [];
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      const method = (init?.method || "GET").toUpperCase();
      if (method === "GET" && u.includes("/files/delete-receipt?")) {
        probes.push(new URL(u, "http://luna.local").searchParams.get("op"));
        // The receipt is never repaired, so every fallback keeps the id.
        return new Response("{}", { status: 500, headers: jsonHeaders });
      }
      if (method === "GET" && u.includes(".luna-trash")) {
        return new Response(JSON.stringify(trashEntries), { status: 200, headers: jsonHeaders });
      }
      if (method === "GET" && u.includes("/files/stat?")) {
        const path = new URL(u, "http://luna.local").searchParams.get("path");
        if (trashEntries.some((e) => e.original_path === path)) {
          return new Response(
            JSON.stringify({ error: "missing", code: "not_found" }),
            { status: 404, headers: jsonHeaders },
          );
        }
        return new Response(JSON.stringify({ name: path, kind: "file" }), {
          status: 200, headers: jsonHeaders,
        });
      }
      if (method === "DELETE" && u.includes("?path=")) {
        const params = new URL(u, "http://luna.local").searchParams;
        const path = params.get("path");
        deletes.push({ path, op: params.get("op") });
        if (path === "one.jpg" && !trashEntries.length) {
          trashEntries.push({ name: "1710000000-one.jpg", original_path: "one.jpg", kind: "file" });
        }
        // Both answers are lost. one.jpg is nevertheless already in Trash.
        throw new TypeError("Failed to fetch");
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client, withToaster: true });

    // A single lost answer settles from the fallback and keeps the id.
    fireEvent.click(await screen.findByLabelText("one.jpg"));
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    fireEvent.click(
      within(screen.getByRole("dialog", { name: "Move to trash?" })).getByRole("button", {
        name: "Move to trash",
      }),
    );
    await waitFor(() => expect(deletes).toHaveLength(1));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Move to trash?" })).not.toBeInTheDocument(),
    );
    const originalOp = deletes[0].op;

    // A later batch reconciles one.jpg first, then two.jpg fails. The failure
    // must not forget the id kept by that first reconciliation.
    fireEvent.contextMenu(screen.getByLabelText("one.jpg"));
    fireEvent.click(screen.getByLabelText("two.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(
      within(screen.getByRole("dialog", { name: "Move selected to trash?" })).getByRole("button", {
        name: "Move to trash",
      }),
    );
    await waitFor(() => expect(deletes).toHaveLength(2));
    await waitFor(() =>
      expect(screen.getByRole("dialog", { name: "Move selected to trash?" })).toBeInTheDocument(),
    );
    fireEvent.keyDown(document, { key: "Escape" });

    // Reopening one.jpg probes its original receipt instead of sending a
    // second DELETE at a path that may now hold another file.
    fireEvent.contextMenu(screen.getByLabelText("one.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(
      within(screen.getByRole("dialog", { name: "Move selected to trash?" })).getByRole("button", {
        name: "Move to trash",
      }),
    );
    await waitFor(() => expect(probes.length).toBeGreaterThanOrEqual(2));
    expect(deletes.filter((d) => d.path === "one.jpg")).toHaveLength(1);
    expect(deletes[0].op).toBe(originalOp);
    expect(probes).toContain(originalOp);
  });

  it("sends the generation supplied by the listing on delete", async () => {
    window.history.replaceState(null, "", "/photos#library");
    stubPhotosFetch({
      photosItems: [
        {
          drive_id: "a",
          path: "one.jpg",
          name: "one.jpg",
          size: 1200,
          taken_at: 1_700_000_000,
          thumb: "/t1",
          kind: "image",
          camera_make: "Acme",
          camera_model: "X1",
          lens: "35mm",
          iso: 100,
          flash: 0,
          duration_secs: 0,
          generation: "gen-one",
        },
      ],
    });
    const baseFetch = globalThis.fetch;
    const jsonHeaders = { "Content-Type": "application/json" };
    /** @type {{path: string|null, ident: string|null}[]} */
    const captures = [];
    /** @type {{ident: string|null, generation: string|null}[]} */
    const deletes = [];
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      const method = (init?.method || "GET").toUpperCase();
      if (method === "GET" && u.includes("/files/photo-identity?")) {
        const params = new URL(u, "http://luna.local").searchParams;
        captures.push({ path: params.get("path"), ident: params.get("ident") });
        return new Response(JSON.stringify({ ok: true, generation: "gen-one" }), {
          status: 200, headers: jsonHeaders,
        });
      }
      if (method === "DELETE") {
        const params = new URL(u, "http://luna.local").searchParams;
        deletes.push({ ident: params.get("ident"), generation: params.get("generation") });
        return new Response("{}", { status: 200, headers: jsonHeaders });
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client });
    await screen.findByLabelText("one.jpg");
    // The generation is indexed server-side and arrives with the listing; no
    // capture request is needed before a row can be selected.
    expect(captures).toHaveLength(0);

    fireEvent.contextMenu(await screen.findByLabelText("one.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(deletes).toHaveLength(1));
    expect(deletes[0].generation).toBe("gen-one");
    expect(deletes[0].ident).toBe(
      ["one.jpg", 1200, 1_700_000_000, "image", "", "", "Acme", "X1", "35mm", 100, 0, 0]
        .map((value) => String(value))
        .join("\0"),
    );
    expect(captures).toHaveLength(0);
  });

  it("clears a selection when a refresh replaces the file at its path", async () => {
    window.history.replaceState(null, "", "/photos#library");
    const items = [{
      drive_id: "a",
      path: "one.jpg",
      name: "one.jpg",
      size: 1200,
      taken_at: 1_700_000_000,
      thumb: "/t1",
      kind: "image",
      generation: "gen-old",
    }];
    stubPhotosFetch({ photosItems: items });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client });
    fireEvent.contextMenu(await screen.findByLabelText("one.jpg"));
    expect(await screen.findByText("1 selected")).toBeInTheDocument();

    items[0] = { ...items[0], generation: "gen-new" };
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["photos"] });
    });
    await waitFor(() => expect(screen.queryByText("1 selected")).not.toBeInTheDocument());
  });

  it("refuses to trash a listing row with no indexed generation", async () => {
    window.history.replaceState(null, "", "/photos#library");
    stubPhotosFetch({
      omitGenerations: true,
      photosItems: [
        {
          drive_id: "a",
          path: "one.jpg",
          name: "one.jpg",
          size: 1200,
          taken_at: 1_700_000_000,
          thumb: "/t1",
          kind: "image",
        },
      ],
    });
    const baseFetch = globalThis.fetch;
    const jsonHeaders = { "Content-Type": "application/json" };
    /** @type {{ident: string|null, generation: string|null}[]} */
    const deletes = [];
    /** @type {string[]} */
    const captures = [];
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const u = String(url);
      const method = (init?.method || "GET").toUpperCase();
      if (method === "GET" && u.includes("/files/photo-identity?")) {
        captures.push(u);
        return new Response(JSON.stringify({ ok: true, generation: "gen-late" }), {
          status: 200, headers: jsonHeaders,
        });
      }
      if (method === "DELETE") {
        const params = new URL(u, "http://luna.local").searchParams;
        deletes.push({ ident: params.get("ident"), generation: params.get("generation") });
        return new Response("{}", { status: 200, headers: jsonHeaders });
      }
      return baseFetch(url, init);
    }));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderPhotos({ client, withToaster: true });
    fireEvent.contextMenu(await screen.findByLabelText("one.jpg"));
    fireEvent.click(screen.getAllByRole("button", { name: "Trash" })[0]);
    expect(screen.queryByRole("dialog", { name: "Move to trash?" })).not.toBeInTheDocument();
    expect(screen.getByText("Luna couldn't check that move.")).toBeInTheDocument();
    expect(deletes).toHaveLength(0);
    expect(captures).toHaveLength(0);

    // Opening a generationless row directly must not offer a Trash action either.
    fireEvent.click(await screen.findByLabelText("one.jpg"));
    expect(screen.queryByRole("button", { name: "Trash" })).not.toBeInTheDocument();
    expect(deletes).toHaveLength(0);
  });

});
