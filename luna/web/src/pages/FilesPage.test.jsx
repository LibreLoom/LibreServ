import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, within, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { AuthProvider } from "../context/AuthContext";
import { FileOpsProvider } from "../context/FileOpsContext.jsx";
import FilesPage, { describePeek, inspectCountLine } from "./FilesPage";
import FileSearch from "../components/files/FileSearch";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";

afterEach(() => {
  window.history.replaceState({}, "", "/");
  window.localStorage.removeItem("luna.mockUnknownDrive");
  vi.unstubAllGlobals();
});

describe("inspectCountLine", () => {
  it("uses singular folder and file when the count is 1", () => {
    expect(inspectCountLine(1, 38)).toBe("We found 1 folder and 38 files on this drive.");
    expect(inspectCountLine(1, 1)).toBe("We found 1 folder and 1 file on this drive.");
    expect(inspectCountLine(0, 0)).toBe("We found 0 folders and 0 files on this drive.");
  });

  it("mentions unreadable items when present", () => {
    expect(inspectCountLine(2, 3, 1)).toBe(
      "We found 2 folders and 3 files on this drive (1 item could not be read).",
    );
  });
});

function stubDrivesApi(extra = {}) {
  vi.stubGlobal("fetch", vi.fn(async (url, init) => {
    const u = String(url);
    if (extra.fetch) {
      const hit = extra.fetch(u, init);
      if (hit) return hit;
    }
    if (u.endsWith("/auth/me") || u.endsWith("/api/v1/auth/me")) {
      return new Response(JSON.stringify({ id: "1", role: "admin", username: "admin" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (u.endsWith("/setup") || u.endsWith("/api/v1/setup")) {
      return new Response(JSON.stringify({ setup_completed: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (u.endsWith("/drives")) {
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.includes("/api/v1/search")) {
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.endsWith("/drives/detected")) {
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.endsWith("/peek")) {
      return new Response(JSON.stringify({
        readable: true, fs_type: "exfat", has_marker: false, needs_setup: false,
        folders: 1, files: 1, sample: [{ name: "Photos", kind: "folder" }, { name: "a.txt", kind: "file" }],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.includes("/api/v1/connect/status")) {
      return new Response(JSON.stringify({
        connect_active: Boolean(extra.backupUnlocked),
        enabled: Boolean(extra.backupUnlocked),
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.includes("/summary")) {
      return new Response(JSON.stringify({
        id: "d1",
        mounted: true,
        total_bytes: 64_000_000_000,
        free_bytes: 50_000_000_000,
        used_bytes: 14_000_000_000,
        folders: 2,
        files: 10,
        shortcuts: [],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("{}", { status: 500 });
  }));
}

const OK_HEALTH = {
  available: true, reason: null, verdict: "ok", overall: "passed", temperature_c: 34,
  temperature_max_c: 60, temperature_max_source: "typical", reallocated_sectors: 0,
  pending_sectors: 0, uncorrectable_sectors: 0, status_bits: 0, signals: [],
};

const FAILING_HEALTH = {
  ...OK_HEALTH, verdict: "failing", overall: "failed", status_bits: 8,
  reallocated_sectors: 120, temperature_c: 55,
  signals: [
    { kind: "self_check_failed", level: "failing", value: null, limit: null },
    { kind: "reallocated_sectors", level: "failing", value: 120, limit: 100 },
    { kind: "temperature", level: "note", value: 55, limit: 60 },
  ],
};

function driveFetch(drive, health) {
  return (u) => {
    if (u.endsWith("/drives")) {
      return new Response(JSON.stringify([drive]), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.includes("/health")) {
      return new Response(JSON.stringify(health), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return null;
  };
}

const D1 = { id: "d1", label: "Photos Drive", state: "as_is", fs_type: "ext4", device: "sdz", mounted: true };

/**
 * Open a drive card's actions (the three-dot button beside the status pill in
 * the card's header) and return the sheet. Only Open sits on the card's shelf.
 */
async function openDriveActions() {
  fireEvent.click((await screen.findAllByRole("button", { name: /^Actions for / }))[0]);
  return screen.findByRole("dialog");
}

/** Click one of a drive card's actions; returns once the sheet has closed. */
async function clickDriveAction(user, name) {
  const sheet = await openDriveActions();
  await user.click(within(sheet).getByRole("button", { name }));
  await waitFor(() => expect(sheet).not.toBeInTheDocument());
}

function renderPage(initialEntry = "/files") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <ToastProvider>
    <MemoryRouter initialEntries={[initialEntry]}>
      <QueryClientProvider client={client}>
        {/* App mounts FileOpsProvider above the routes; FileSearch reads it. */}
        <FileOpsProvider>
          <AuthProvider>
            <FilesPage />
            {/* The overlay lives in AppShell; the page only holds its button. */}
            <FileSearch />
          </AuthProvider>
        </FileOpsProvider>
      </QueryClientProvider>
    </MemoryRouter>
    </ToastProvider>
  );
}

describe("FilesPage", () => {
  it("shows how to start when no drives are added", async () => {
    stubDrivesApi();
    renderPage();
    expect(await screen.findByText(/Plug a USB drive/i)).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "Files" })).toBeInTheDocument();
  });

  it("shows a header search button that opens the universal search overlay", async () => {
    stubDrivesApi();
    renderPage();
    const trigger = await screen.findByRole("button", { name: "Search" });
    expect(trigger).toBeInTheDocument();
    // Lives in the page header right slot, not the body drive list.
    expect(trigger.closest("header")).toBeTruthy();
    fireEvent.click(trigger);
    const input = await screen.findByRole("textbox", { name: "Search for a file" });
    expect(input).toHaveAttribute("placeholder", "Search your files");
    expect(screen.getByRole("dialog", { name: "Search for a file" })).toBeInTheDocument();
  });

  it("shows a mock 64GB PSSD when opted in for review", async () => {
    window.history.replaceState({}, "", "/files?mockUnknownDrive=1");
    stubDrivesApi();
    renderPage();
    expect(await screen.findByText("64GB PSSD")).toBeInTheDocument();
    expect(screen.getByText("64 GB")).toBeInTheDocument();
    expect(screen.getByText("USB drive")).toBeInTheDocument();
    expect(screen.getByText("exFAT")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Add drive$/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Ignore for now/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/found on/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Nothing new plugged in/i)).not.toBeInTheDocument();
  });

  it("previews folder and file names when adding the mock PSSD", async () => {
    const { default: userEvent } = await import("@testing-library/user-event");
    window.history.replaceState({}, "", "/files?mockUnknownDrive=1");
    stubDrivesApi();
    renderPage();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /^Add drive$/i }));
    expect(await screen.findByText(/3 folders and 12 files/i)).toBeInTheDocument();
    expect(screen.getByText("Documents")).toBeInTheDocument();
    expect(screen.getByText("Photos")).toBeInTheDocument();
    expect(screen.getByText("readme.txt")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Add this drive/i })).toBeInTheDocument();
  });

  it("keeps Add-drive loading copy short while inspect is pending", async () => {
    const { default: userEvent } = await import("@testing-library/user-event");
    /** @type {() => void} */
    let finishInspect = () => {};
    const inspectGate = new Promise((resolve) => {
      finishInspect = () => {
        resolve(undefined);
      };
    });
    stubDrivesApi({
      fetch: (u) => {
        if (u.endsWith("/drives/detected")) {
          return new Response(JSON.stringify([{
            name: "sdb", model: "64GB PSSD", size_bytes: 64000000000,
            removable: true, usb: true, mount_point: null, fs_type: "exfat",
          }]), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (u.includes("/drives/sdb/inspect")) {
          return inspectGate.then(() => new Response(JSON.stringify({
            device: "sdb", model: "64GB PSSD", fs_type: "exfat",
            mount_point: "/mnt", mounted_by_luna: true, has_marker: false,
            folders: 1, files: 1, unreadable: 0, needs_setup: false,
            readable: true, writable: true,
            entries: [{ name: "Photos", kind: "folder" }, { name: "notes.txt", kind: "file" }],
          }), { status: 200, headers: { "Content-Type": "application/json" } }));
        }
        return null;
      },
    });
    renderPage();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /^Add drive$/i }));
    expect(await screen.findByRole("status")).toHaveTextContent(/^Checking the drive…$/);
    expect(screen.queryByText(/read-only mode/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/changes nothing until you add it/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /What happens when you add a drive/i })).toBeInTheDocument();
    finishInspect();
    expect(await screen.findByText(/1 folder and 1 file/i)).toBeInTheDocument();
  });

  it("uses an info icon for the hidden Luna file note and softens the name-field focus ring", async () => {
    const { default: userEvent } = await import("@testing-library/user-event");
    window.history.replaceState({}, "", "/files?mockUnknownDrive=1");
    stubDrivesApi();
    renderPage();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /^Add drive$/i }));
    // The root hint splits the sentence across elements.
    const note = await screen.findByText((_content, el) => {
      if (el?.tagName !== "P") return false;
      const text = el.textContent || "";
      return /writes one hidden Luna file/.test(text) && /Your files stay as they are/.test(text);
    });
    const row = note.closest("div");
    expect(row?.querySelector("svg")).toBeTruthy();
    expect(row?.querySelector(".text-warning")).toBeNull();
    const input = screen.getByDisplayValue("64GB PSSD");
    expect(input.className).toMatch(/no-focus-outline/);
    expect(input.className).not.toMatch(/focus:ring/);
  });

  it("animates Add-drive modal out when Add this drive succeeds", async () => {
    const { default: userEvent } = await import("@testing-library/user-event");
    const { waitFor } = await import("@testing-library/react");
    window.history.replaceState({}, "", "/files?mockUnknownDrive=1");
    stubDrivesApi({
      fetch: (u) => {
        if (u.includes("/adopt")) {
          return new Response(JSON.stringify({ id: "d-new", label: "64GB PSSD" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return null;
      },
    });
    renderPage();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /^Add drive$/i }));
    await user.click(await screen.findByRole("button", { name: /Add this drive/i }));
    await waitFor(() => {
      expect(screen.getByRole("dialog").closest("[data-slot=dialog-overlay]").querySelector("[data-slot=dialog-scrim]"))
        .toHaveAttribute("data-state", "closed");
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
  });

  it("uses a page heading for unrecognized drives, not a stacked title card", async () => {
    stubDrivesApi({
      fetch: (u) => {
        if (u.endsWith("/drives/detected")) {
          return new Response(JSON.stringify([{
            name: "sdb", model: "Lexar USB Flash Drive", size_bytes: 8000000000,
            removable: true, usb: true, mount_point: null, fs_type: "vfat",
          }]), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return null;
      },
    });
    renderPage();
    const heading = await screen.findByRole("heading", { name: /Unrecognized Drives/i, level: 2 });
    expect(heading.tagName).toBe("H2");
    expect(heading.closest("[data-slot=card]")).toBeNull();
  });

  describe("opening at #unrecognized-drives", () => {
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    afterEach(() => {
      Element.prototype.scrollIntoView = originalScrollIntoView;
    });

    const waiting = (u) =>
      u.endsWith("/drives/detected")
        ? new Response(JSON.stringify([{ name: "sdb", model: "SanDisk", size_bytes: 32_000_000_000, usb: true }]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        : null;

    it("scrolls to the unrecognized drives once they have loaded", async () => {
      const scrollIntoView = vi.fn();
      Element.prototype.scrollIntoView = scrollIntoView;
      stubDrivesApi({ fetch: waiting });
      renderPage("/files#unrecognized-drives");
      await screen.findByRole("heading", { name: /Unrecognized drives/i });
      await waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(1));
      expect(/** @type {HTMLElement} */ (scrollIntoView.mock.contexts[0]).id).toBe("unrecognized-drives");
    });

    it("does not scroll when no drive is waiting", async () => {
      const scrollIntoView = vi.fn();
      Element.prototype.scrollIntoView = scrollIntoView;
      stubDrivesApi();
      renderPage("/files#unrecognized-drives");
      expect(await screen.findByText("No drives yet")).toBeInTheDocument();
      expect(scrollIntoView).not.toHaveBeenCalled();
    });

    it("does not scroll when opened without the hash", async () => {
      const scrollIntoView = vi.fn();
      Element.prototype.scrollIntoView = scrollIntoView;
      stubDrivesApi({ fetch: waiting });
      renderPage("/files");
      await screen.findByRole("heading", { name: /Unrecognized drives/i });
      expect(scrollIntoView).not.toHaveBeenCalled();
    });
  });

  it("shows no unrecognized drives section at all when no drives are waiting", async () => {
    stubDrivesApi();
    renderPage();
    expect(await screen.findByText("No drives yet")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /Unrecognized Drives/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/Nothing new plugged in/i)).not.toBeInTheDocument();
  });

  it("shows physical closed LUKS sticks under Locked drives above Unrecognized drives, with hardware-only labels", async () => {
    stubDrivesApi({
      fetch: (u) => {
        if (u.endsWith("/drives")) {
          return new Response(JSON.stringify([D1]), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (u.endsWith("/drives/detected")) {
          return new Response(JSON.stringify([
            {
              name: "sdd", model: "SanDisk Extreme", size_bytes: 8000000000, removable: true, usb: true,
              mount_point: null, fs_type: "crypto_LUKS", encrypted: true, locked: true,
            },
            {
              name: "sde", model: "Lexar USB Flash Drive", size_bytes: 4000000000, removable: true, usb: true,
              mount_point: null, fs_type: "vfat", encrypted: false, locked: false,
            },
          ]), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (u.includes("/health")) {
          return new Response(JSON.stringify(OK_HEALTH), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return null;
      },
    });
    renderPage();
    const locked = await screen.findByRole("region", { name: "Locked drives" });
    const unrecognized = await screen.findByRole("region", { name: "Unrecognized drives" });
    expect(locked.compareDocumentPosition(unrecognized) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(locked).getByText("SanDisk Extreme")).toBeInTheDocument();
    expect(within(locked).getByText("8.0 GB")).toBeInTheDocument();
    expect(within(locked).getByText("Locked")).toBeInTheDocument();
    expect(within(locked).getByLabelText("Drive password")).toBeInTheDocument();
    expect(within(locked).queryByRole("link", { name: "Open" })).not.toBeInTheDocument();
    expect(within(locked).queryByRole("button", { name: /^Actions for/ })).not.toBeInTheDocument();
    expect(within(locked).queryByText("Lexar USB Flash Drive")).not.toBeInTheDocument();
    expect(within(unrecognized).getByText("Lexar USB Flash Drive")).toBeInTheDocument();
    expect(within(unrecognized).queryByText("SanDisk Extreme")).not.toBeInTheDocument();
  });

  it("unlocks a locked physical drive by its device name from the Locked drives card", async () => {
    const { default: userEvent } = await import("@testing-library/user-event");
    const calls = [];
    stubDrivesApi({
      fetch: (u, init) => {
        if (u.includes("/drives/sdd/unlock") && init?.method === "POST") {
          calls.push({ url: u, body: JSON.parse(String(init.body)) });
          return new Response(JSON.stringify({ ok: true, drive_id: "d9", label: "Vault", added: true }), {
            status: 200, headers: { "Content-Type": "application/json" },
          });
        }
        if (u.endsWith("/drives/detected")) {
          return new Response(JSON.stringify([{
            name: "sdd", model: "SanDisk Extreme", size_bytes: 8000000000, removable: true, usb: true,
            mount_point: null, fs_type: "crypto_LUKS", encrypted: true, locked: true,
          }]), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return null;
      },
    });
    renderPage();
    const locked = await screen.findByRole("region", { name: "Locked drives" });
    const user = userEvent.setup();
    await user.type(within(locked).getByLabelText("Drive password"), "secret");
    await user.click(within(locked).getByRole("button", { name: "Unlock" }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({ url: "/api/v1/drives/sdd/unlock", body: { password: "secret" } });
    expect(await screen.findByText("Drive unlocked and added.")).toBeInTheDocument();
  });

  it("opens the Add-drive window from a locked drive card, with unlock and erase-and-start-over", async () => {
    const { default: userEvent } = await import("@testing-library/user-event");
    stubDrivesApi({
      fetch: (u) => {
        if (u.endsWith("/drives/detected")) {
          return new Response(JSON.stringify([{
            name: "sdq", model: "Samsung portable SSD", size_bytes: 500000000000, removable: true, usb: true,
            mount_point: null, fs_type: "crypto_LUKS", encrypted: true, locked: true,
          }]), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (u.includes("/drives/sdq/inspect")) {
          return new Response(JSON.stringify({
            device: "sdq", model: "Samsung portable SSD", fs_type: "crypto_LUKS",
            mount_point: "/mnt", mounted_by_luna: true, has_marker: false,
            folders: 0, files: 0, unreadable: 0, entries: [],
            needs_setup: false, encrypted: true, readable: false, writable: false,
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return null;
      },
    });
    renderPage();
    const locked = await screen.findByRole("region", { name: "Locked drives" });
    expect(screen.queryByRole("region", { name: "Unrecognized drives" })).not.toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(within(locked).getByRole("button", { name: "Details and erase" }));
    const dialog = await screen.findByRole("dialog", { name: /Add Samsung portable SSD/i });
    expect(await within(dialog).findByText(/protected with a password/i)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Unlock" })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Erase and start over" })).toBeInTheDocument();
  });

  it("keeps a registered closed encrypted drive in the main drive list as disconnected and puts its closed hardware under Locked drives", async () => {
    stubDrivesApi({
      fetch: (u) => {
        if (u.endsWith("/drives")) {
          return new Response(JSON.stringify([
            D1,
            {
              id: "d2", label: "SanDisk Cruzer", state: "missing", fs_type: "crypto_LUKS",
              device: "sdd", mounted: false, encrypted: true, mount_point: "",
            },
          ]), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (u.endsWith("/drives/detected")) {
          return new Response(JSON.stringify([{
            name: "sdd", model: "SanDisk Extreme", size_bytes: 8000000000, removable: true, usb: true,
            mount_point: null, fs_type: "crypto_LUKS", encrypted: true, locked: true,
          }]), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (u.includes("/health")) {
          return new Response(JSON.stringify(OK_HEALTH), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return null;
      },
    });
    renderPage();
    expect(await screen.findByRole("heading", { name: "SanDisk Cruzer" })).toBeInTheDocument();
    expect(screen.getByText(/Not connected\. Plug it in and unlock it from Locked drives on the Files page\./)).toBeInTheDocument();
    const locked = await screen.findByRole("region", { name: "Locked drives" });
    expect(within(locked).getByText("SanDisk Extreme")).toBeInTheDocument();
    // Only the physical locked card asks for the password; the registered
    // disconnected row never does.
    expect(screen.getAllByLabelText("Drive password")).toHaveLength(1);
    expect(within(locked).getByLabelText("Drive password")).toBeInTheDocument();
  });

  it("treats an added encrypted drive that is unlocked as an added drive", async () => {
    stubDrivesApi({
      fetch: driveFetch({
        id: "d2", label: "Vault", state: "as_is", fs_type: "crypto_LUKS",
        device: "sdq", mounted: true, encrypted: true,
      }, OK_HEALTH),
    });
    renderPage();
    expect(await screen.findByText("Vault")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open" })).toHaveAttribute("href", "/files/d2");
    expect(screen.queryByRole("region", { name: "Locked drives" })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Unrecognized drives" })).not.toBeInTheDocument();
  });

  it("never offers an added drive a second time as a new detected drive", async () => {
    stubDrivesApi({
      fetch: (u) => {
        if (u.endsWith("/drives")) {
          return new Response(JSON.stringify([{
            id: "d1", label: "Vault", state: "ejected", fs_type: "exfat",
            device: "sdq", mounted: false, encrypted: false,
          }]), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (u.endsWith("/drives/detected")) {
          return new Response(JSON.stringify([{
            name: "sdq", model: "Vault stick", size_bytes: 500000000000,
            removable: true, usb: true, mount_point: null, fs_type: "exfat",
            encrypted: false, locked: false,
          }]), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (u.includes("/health")) {
          return new Response(JSON.stringify(OK_HEALTH), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return null;
      },
    });
    renderPage();
    expect(await screen.findByText("Vault")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Unrecognized drives" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add drive" })).not.toBeInTheDocument();
  });

  it("shows a new drive that takes the device name of an unplugged drive", async () => {
    stubDrivesApi({
      fetch: (u) => {
        if (u.endsWith("/drives")) {
          return new Response(JSON.stringify([{
            id: "d1", label: "Old stick", state: "missing", fs_type: "exfat",
            device: "sdq", mounted: false,
          }]), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (u.endsWith("/drives/detected")) {
          return new Response(JSON.stringify([{
            name: "sdq", model: "New stick", size_bytes: 500000000000,
            removable: true, usb: true, mount_point: null, fs_type: "exfat",
          }]), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (u.includes("/health")) {
          return new Response(JSON.stringify(OK_HEALTH), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return null;
      },
    });
    renderPage();
    const unknown = await screen.findByRole("region", { name: "Unrecognized drives" });
    expect(within(unknown).getByText("New stick")).toBeInTheDocument();
  });

  it("tells a member when a shared drive is not connected, hiding open links until it is", async () => {
    const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    stubDrivesApi({
      fetch: (u) => {
        if (u.endsWith("/auth/me") || u.endsWith("/api/v1/auth/me")) return json({ id: "2", role: "user", username: "sam" });
        if (u.endsWith("/me/access")) return json([
          { id: "g1", kind: "path", drive_id: "d1", drive_label: "Vault", path: "", caps: "view" },
          { id: "g2", kind: "path", drive_id: "d2", drive_label: "Photos", path: "", caps: "view" },
        ]);
        if (u.endsWith("/drives")) return json([
          { id: "d1", label: "Vault", state: "missing", encrypted: true, mounted: false },
          { id: "d2", label: "Photos", state: "as_is", encrypted: false, mounted: true },
        ]);
        return null;
      },
    });
    renderPage();
    expect(await screen.findByText("This drive is not connected. Ask an Admin to plug it in or unlock it.")).toBeInTheDocument();
    expect(screen.queryByLabelText("Drive password")).not.toBeInTheDocument();
    const opens = screen.getAllByRole("link", { name: "Browse files" });
    expect(opens).toHaveLength(1);
    expect(opens[0]).toHaveAttribute("href", "/files/d2");
  });

  it("opens the encryption sheet from a disconnected encrypted drive's actions", async () => {
    const { default: userEvent } = await import("@testing-library/user-event");
    const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    stubDrivesApi({
      fetch: (u) => {
        if (u.endsWith("/drives")) return json([{
          id: "d2", label: "SanDisk Cruzer", state: "missing", fs_type: "crypto_LUKS",
          device: "sdc", mounted: false, encrypted: true, mount_point: "",
        }]);
        if (u.endsWith("/drives/d2/encryption")) return json({
          drive_id: "d2", label: "SanDisk Cruzer", encrypted: true,
          unlocked: false, present: false, status: "disconnected", can_protect: false,
        });
        return null;
      },
    });
    renderPage();
    const user = userEvent.setup();
    await clickDriveAction(user, "Encryption");
    const dialog = await screen.findByRole("dialog", { name: "Encryption" });
    expect(within(dialog).getByText("Protected · Not connected")).toBeInTheDocument();
    expect(within(dialog).getByText(/Unlock it from Locked drives on the Files page/)).toBeInTheDocument();
    expect(within(dialog).queryByLabelText("Drive password")).not.toBeInTheDocument();
  });

  it("shows useful drive details and Add drive without an Ignore action", async () => {
    stubDrivesApi({
      fetch: (u) => {
        if (u.endsWith("/drives/detected")) {
          return new Response(JSON.stringify([{
            name: "sdb", model: "Lexar USB Flash Drive", size_bytes: 8000000000,
            removable: true, usb: true, mount_point: null, fs_type: "vfat",
          }]), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return null;
      },
    });
    renderPage();
    expect(await screen.findByText("8.0 GB")).toBeInTheDocument();
    const details = screen.getByRole("button", { name: "Drive details" });
    fireEvent.click(details);
    const values = within(screen.getByRole("list", { name: "Drive detail values" }));
    expect(values.getByText("Kind")).toBeInTheDocument();
    expect(values.getByText("USB drive")).toBeInTheDocument();
    expect(values.getByText("FAT")).toBeInTheDocument();
    expect(screen.queryByText("sdb")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Add drive$/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Ignore for now/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/found on/i)).not.toBeInTheDocument();
  });

  it("tells the admin what is on each unrecognized drive before they add it", async () => {
    const peeks = {
      sdb: { readable: true, fs_type: "exfat", has_marker: false, needs_setup: false,
        folders: 2, files: 10, sample: [
          { name: "Holiday", kind: "folder" }, { name: "Taxes", kind: "folder" }, { name: "notes.txt", kind: "file" },
        ] },
      sdc: { readable: true, fs_type: "exfat", has_marker: false, needs_setup: false,
        folders: 0, files: 0, sample: [] },
      sdd: { readable: false, fs_type: null, has_marker: false, needs_setup: false,
        folders: 0, files: 0, sample: [] },
    };
    stubDrivesApi({
      fetch: (u) => {
        if (u.endsWith("/drives/detected")) {
          return new Response(JSON.stringify(["sdb", "sdc", "sdd"].map((name, i) => ({
            name, model: `Stick ${i + 1}`, size_bytes: 16000000000,
            removable: true, usb: true, mount_point: null, fs_type: null,
          }))), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        const m = u.match(/\/drives\/(sd[bcd])\/peek$/);
        if (m) return new Response(JSON.stringify(peeks[m[1]]), { status: 200, headers: { "Content-Type": "application/json" } });
        return null;
      },
    });
    renderPage();
    expect(await screen.findByText("2 folders, 10 files")).toBeInTheDocument();
    expect(screen.queryByText("Includes")).not.toBeInTheDocument();
    expect(screen.queryByText("Holiday, Taxes, notes.txt and 9 more")).not.toBeInTheDocument();
    expect(await screen.findByText("Empty")).toBeInTheDocument();
    expect(await screen.findByText("Can't read it")).toBeInTheDocument();
    expect(screen.getByText(/may be blank or damaged/i)).toBeInTheDocument();
  });

  it("says nothing about contents when the look inside fails, and keeps Add drive", async () => {
    stubDrivesApi({
      fetch: (u) => {
        if (u.endsWith("/drives/detected")) {
          return new Response(JSON.stringify([{
            name: "sdb", model: "Lexar USB Flash Drive", size_bytes: 8000000000,
            removable: true, usb: true, mount_point: null, fs_type: "vfat",
          }]), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (u.endsWith("/peek")) return new Response("{}", { status: 500 });
        return null;
      },
    });
    renderPage();
    expect(await screen.findByText("8.0 GB")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("Looking inside…")).not.toBeInTheDocument(), { timeout: 4000 });
    expect(screen.queryByText(/couldn't/i)).not.toBeInTheDocument();
    expect(screen.queryByText("On the drive")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Add drive$/i })).toBeEnabled();
  });

  it("marks an empty card reader as nothing inserted", async () => {
    stubDrivesApi({
      fetch: (u) => {
        if (u.endsWith("/drives/detected")) {
          return new Response(JSON.stringify([
            { name: "sdc", model: "Generic STORAGE DEVICE", size_bytes: 0,
              removable: true, usb: true, mount_point: null, fs_type: null },
            { name: "sdd", model: "Generic STORAGE DEVICE", size_bytes: 32000000000,
              removable: true, usb: true, mount_point: null, fs_type: null },
          ]), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return null;
      },
    });
    renderPage();
    expect(await screen.findByText("Nothing inserted")).toBeInTheDocument();
    const adds = screen.getAllByRole("button", { name: /^Add drive$/i });
    expect(adds[0]).toBeDisabled();
    expect(adds[1]).toBeEnabled();
  });

  it("shows a member the highest shared folder plus a write exception", async () => {
    stubDrivesApi({
      fetch: (u) => {
        if (u.endsWith("/auth/me") || u.endsWith("/api/v1/auth/me")) {
          return new Response(JSON.stringify({ id: "2", role: "user", username: "sam" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (u.endsWith("/me/access")) {
          return new Response(JSON.stringify([
            { id: "g-drive", kind: "path", drive_id: "d1", drive_label: "Photos Drive", path: "", caps: "view" },
            { id: "g-dcim", kind: "path", drive_id: "d1", drive_label: "Photos Drive", path: "DCIM", caps: "full" },
            { id: "g-print", kind: "path", drive_id: "d1", drive_label: "Photos Drive", path: "DCIM/print", caps: "view" },
          ]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return null;
      },
    });
    renderPage();
    expect(await screen.findByText(/^Whole drive$/)).toBeInTheDocument();
    expect(screen.getByText(/^Photos Drive · DCIM$/)).toBeInTheDocument();
    expect(screen.queryByText(/DCIM\/print/)).not.toBeInTheDocument();
    const opens = screen.getAllByRole("link", { name: "Browse files" });
    expect(opens).toHaveLength(2);
    expect(opens[0]).toHaveAttribute("href", "/files/d1");
    expect(opens[1]).toHaveAttribute("href", "/files/d1?path=DCIM");
    expect(screen.queryByText(/Unrecognized Drives/i)).not.toBeInTheDocument();
  });

  it("never offers a member the drive add or unlock flow", async () => {
    stubDrivesApi({
      fetch: (u) => {
        if (u.endsWith("/auth/me") || u.endsWith("/api/v1/auth/me")) {
          return new Response(JSON.stringify({ id: "2", role: "user", username: "sam" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (u.endsWith("/me/access")) {
          return new Response("[]", {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (u.endsWith("/drives/detected")) {
          return new Response(JSON.stringify([{
            name: "sdq", model: "Samsung portable SSD", fs_type: "crypto_LUKS", encrypted: true,
            locked: true, size_bytes: 500000000000,
          }]), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return null;
      },
    });
    renderPage();
    expect(await screen.findByText(/Nothing shared with you yet/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add drive" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Locked drives" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Drive password")).not.toBeInTheDocument();
  });

  it("opens a single-file share at the file, not its folder", async () => {
    stubDrivesApi({
      fetch: (u) => {
        if (u.endsWith("/auth/me") || u.endsWith("/api/v1/auth/me")) {
          return new Response(JSON.stringify({ id: "2", role: "user", username: "sam" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (u.endsWith("/me/access")) {
          return new Response(JSON.stringify([
            { id: "g-file", kind: "path", drive_id: "d1", drive_label: "Photos Drive",
              path: "docs/report.pdf", name: "report.pdf", is_file: true, caps: "view" },
          ]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return null;
      },
    });
    renderPage();
    expect(await screen.findByText("report.pdf")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open" }))
      .toHaveAttribute("href", "/files/d1?path=docs%2Freport.pdf");
  });

  it("shows granted folders for a household member", async () => {
    stubDrivesApi({
      fetch: (u) => {
        if (u.endsWith("/auth/me") || u.endsWith("/api/v1/auth/me")) {
          return new Response(JSON.stringify({ id: "2", role: "user", username: "sam" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (u.endsWith("/me/access")) {
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return null;
      },
    });
    renderPage();
    expect(await screen.findByText(/Nothing shared with you yet/i)).toBeInTheDocument();
    expect(screen.getByText(/Ask an Admin to share a folder, drive, or file with you/i)).toBeInTheDocument();
    expect(screen.queryByText(/Unrecognized Drives/i)).not.toBeInTheDocument();
  });

  it("shows plain-language drive health for an admin", async () => {
    stubDrivesApi({
      fetch: (u) => {
        if (u.endsWith("/drives")) {
          return new Response(JSON.stringify([{
            id: "d1", label: "Photos Drive", state: "as_is", fs_type: "ext4", device: "sdz",
          }]), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (u.includes("/health")) {
          return new Response(JSON.stringify(OK_HEALTH), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return null;
      },
    });
    renderPage();
    // Healthy drives keep the verdict inside the collapsed Drive health section.
    const toggle = await screen.findByRole("button", { name: /Drive health/i });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    // The readings are built when the section is opened, not on arrival.
    expect(screen.queryByText(/^Healthy$/i)).not.toBeInTheDocument();
    const { default: userEvent } = await import("@testing-library/user-event");
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(/^Healthy$/i)).toBeInTheDocument();
    expect(screen.getByText(/34°C/)).toBeInTheDocument();
    expect(screen.queryByText(/smartctl/i)).not.toBeInTheDocument();
    // Device connection lives inside collapsed Drive details, not as a status line.
    expect(screen.getByRole("button", { name: /Drive details/i })).toHaveAttribute("aria-expanded", "false");
  });

  it("hides device connection behind collapsible Drive details", async () => {
    const { default: userEvent } = await import("@testing-library/user-event");
    stubDrivesApi({
      fetch: (u) => {
        if (u.endsWith("/drives")) {
          return new Response(JSON.stringify([{
            id: "d1", label: "64GB PSSD!", state: "as_is", fs_type: "exfat", device: "sdmock",
          }]), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (u.includes("/health")) {
          return new Response(JSON.stringify({
            available: false, overall: "unknown",
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (u.includes("/summary")) {
          return new Response(JSON.stringify({
            id: "d1",
            mounted: true,
            total_bytes: 64_000_000_000,
            free_bytes: 50_000_000_000,
            used_bytes: 14_000_000_000,
            folders: 1,
            files: 2,
            shortcuts: [],
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return null;
      },
    });
    renderPage();
    // Storage bar is always visible (dashboard-style), outside Drive details.
    expect(await screen.findByText(/50 GB free/i)).toBeInTheDocument();
    expect(screen.getByText("14 GB of 64 GB used (22%)")).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: /22% used/i })).toBeInTheDocument();
    expect(document.querySelector("[data-slot=drive-storage-bar]")).toBeTruthy();

    const toggle = await screen.findByRole("button", { name: /Drive details/i });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    const panel = document.getElementById(toggle.getAttribute("aria-controls"));
    expect(panel).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByText(/No health report/i)).not.toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(panel).toHaveAttribute("aria-hidden", "false");
    expect(screen.getByText(/^exFAT$/i)).toBeInTheDocument();
    expect(screen.getByText(/^sdmock$/i)).toBeInTheDocument();
    expect(screen.getByText(/sdmock · exFAT/i)).toBeInTheDocument();
    // Card-style collapsible + ValueDisplay rows (storage is outside)
    expect(toggle.closest("[data-slot=collapsible]")?.className).toMatch(/rounded-large-element/);
    // The drive's health section above adds its own ValueDisplay row, so
    // count the rows of this panel, not the whole document.
    expect(within(panel).getByText("Encryption")).toBeInTheDocument();
    expect(within(panel).getByText("Off")).toBeInTheDocument();
    expect(panel.querySelectorAll("[data-slot=value-display]")).toHaveLength(4);
  });

  it("shows ejected drives as Ejected without Open files or Eject safely", async () => {
    stubDrivesApi({
      fetch: (u) => {
        if (u.endsWith("/drives")) {
          return new Response(JSON.stringify([{
            id: "d1", label: "General UDisk", state: "ejected", fs_type: "vfat", device: "sda",
            mount_point: "",
          }]), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return null;
      },
    });
    renderPage();
    expect(await screen.findByText(/^Ejected$/i)).toBeInTheDocument();
    expect(screen.getByText(/To use its files again, unplug it and plug it back in/i)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Open files/i })).not.toBeInTheDocument();
    const sheet = await openDriveActions();
    expect(within(sheet).queryByRole("button", { name: /Eject safely/i })).not.toBeInTheDocument();
    expect(within(sheet).queryByRole("button", { name: /^Rescan$/i })).not.toBeInTheDocument();
    expect(within(sheet).getByRole("button", { name: /^Remove$/i })).toBeInTheDocument();
  });

  it("offers to erase an installer USB instead of writing a marker", async () => {
    const { default: userEvent } = await import("@testing-library/user-event");
    stubDrivesApi({
      fetch: (u) => {
        if (u.endsWith("/drives/detected")) {
          return new Response(JSON.stringify([{
            name: "sdb", model: "Lexar USB Flash Drive", size_bytes: 8000000000,
            removable: true, usb: true, mount_point: null, fs_type: "iso9660",
          }]), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (u.includes("/drives/sdb/inspect")) {
          return new Response(JSON.stringify({
            device: "sdb", model: "Lexar USB Flash Drive", fs_type: "iso9660",
            mount_point: "/mnt", mounted_by_luna: true, has_marker: false,
            folders: 12, files: 7, unreadable: 0, needs_setup: true,
            readable: true, writable: false,
            entries: [
              { name: "EFI", kind: "folder" },
              { name: "boot", kind: "folder" },
              { name: "luna.iso", kind: "file" },
            ],
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return null;
      },
    });
    renderPage();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /^Add drive$/i }));
    expect(await screen.findByText(/It has to be erased first/, { selector: "p" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Erase" })).toBeInTheDocument();
    expect(screen.getByText("EFI")).toBeInTheDocument();
    expect(screen.getByText("boot")).toBeInTheDocument();
    expect(screen.getByText("luna.iso")).toBeInTheDocument();
    expect(screen.queryByText(/Luna installer/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/tiny/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Add this drive/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Format/i })).not.toBeInTheDocument();
  });

  it("refuses Add when the drive is not writable", async () => {
    const { default: userEvent } = await import("@testing-library/user-event");
    stubDrivesApi({
      fetch: (u) => {
        if (u.endsWith("/drives/detected")) {
          return new Response(JSON.stringify([{
            name: "sdc", model: "Locked Stick", size_bytes: 4000000000,
            removable: true, usb: true, mount_point: "/mnt", fs_type: "vfat",
          }]), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (u.includes("/drives/sdc/inspect")) {
          return new Response(JSON.stringify({
            device: "sdc", model: "Locked Stick", fs_type: "vfat",
            mount_point: "/mnt", mounted_by_luna: false, has_marker: false,
            folders: 1, files: 2, unreadable: 0, needs_setup: false,
            readable: true, writable: false,
            entries: [
              { name: "Photos", kind: "folder" },
              { name: "notes.txt", kind: "file" },
              { name: "todo.txt", kind: "file" },
            ],
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return null;
      },
    });
    renderPage();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /^Add drive$/i }));
    expect(await screen.findByText(/1 folder and 2 files/i)).toBeInTheDocument();
    expect(screen.queryByText(/1 folders/i)).not.toBeInTheDocument();
    expect(screen.getByText("Photos")).toBeInTheDocument();
    expect(screen.getByText("notes.txt")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Add this drive/i })).not.toBeInTheDocument();
    expect(screen.getByText(/can't save files to this drive/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Format/i })).not.toBeInTheDocument();
  });

  it("labels Open on adopted drives", async () => {
    stubDrivesApi({
      fetch: (u) => {
        if (u.endsWith("/drives")) {
          return new Response(JSON.stringify([{
            id: "d1", label: "Photos Drive", state: "as_is", fs_type: "ext4", device: "sdz",
          }]), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (u.includes("/health")) {
          return new Response(JSON.stringify({
            available: false, overall: "unknown",
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return null;
      },
    });
    renderPage();
    const browse = await screen.findByRole("link", { name: "Open" });
    expect(browse).toHaveAttribute("href", "/files/d1");
    expect(screen.queryByRole("link", { name: /Open files/i })).not.toBeInTheDocument();
  });

  it("shows a confirm dialog before removing a drive", async () => {
    const { default: userEvent } = await import("@testing-library/user-event");
    stubDrivesApi({
      fetch: (u) => {
        if (u.endsWith("/drives")) {
          return new Response(JSON.stringify([{
            id: "d1", label: "Photos Drive", state: "as_is", fs_type: "ext4", device: "sdz",
          }]), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (u.includes("/health")) {
          return new Response(JSON.stringify({
            available: false, overall: "unknown",
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return null;
      },
    });
    renderPage();
    expect((await screen.findAllByRole("button", { name: /^Actions for / })).length).toBeGreaterThan(0);
    expect(screen.queryByText(/No health report/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/doesn't mean anything is wrong/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/doesn't tell Luna its temperature/i)).not.toBeInTheDocument();
    const user = userEvent.setup();
    await clickDriveAction(user, /^Remove$/i);
    expect(await screen.findByRole("heading", { name: /Remove this drive/i })).toBeInTheDocument();
    expect(screen.getByText(/drive database/i)).toBeInTheDocument();
  });

  it("shows a confirm dialog before ejecting a drive", async () => {
    const { default: userEvent } = await import("@testing-library/user-event");
    stubDrivesApi({
      fetch: (u, init) => {
        if (u.endsWith("/drives")) {
          return new Response(JSON.stringify([{
            id: "d1", label: "Photos Drive", state: "as_is", fs_type: "ext4", device: "sdz",
          }]), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (u.includes("/health")) {
          return new Response(JSON.stringify({
            available: false, overall: "unknown",
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (u.includes("/drives/d1/eject") && init?.method === "POST") {
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return null;
      },
    });
    renderPage();
    const user = userEvent.setup();
    await clickDriveAction(user, /Eject safely/i);
    expect(await screen.findByRole("heading", { name: /Eject this drive safely/i })).toBeInTheDocument();
    expect(
      screen.getByText((_, node) =>
        node?.tagName === "P"
          && Boolean(
            node.textContent?.includes("finishes saving files to")
              && node.textContent?.includes("unplug it and plug it back in"),
          ),
      ),
    ).toBeInTheDocument();
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/eject"))).toBe(false);

    const dialog = screen.getByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: /Eject safely/i }));
    const { waitFor } = await import("@testing-library/react");
    await waitFor(() => {
      expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/drives/d1/eject"))).toBe(true);
    });
  });

  it("offers Rescan on a ready drive and posts to the drive endpoint", async () => {
    const { default: userEvent } = await import("@testing-library/user-event");
    /** @type {string[]} */
    const rescans = [];
    stubDrivesApi({
      fetch: (u, init = {}) => {
        if (u.endsWith("/drives")) {
          return new Response(JSON.stringify([D1]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (u.includes("/health")) {
          return new Response(JSON.stringify(OK_HEALTH), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (u.endsWith("/drives/d1/rescan") && (init.method || "GET") === "POST") {
          rescans.push(u);
          return new Response(JSON.stringify({ ok: true, queued: 1, busy: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (u.includes("/photos/status")) {
          return new Response(JSON.stringify({ busy: true, scanning: true, phase: "scanning" }), {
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
        return null;
      },
    });
    renderPage();
    const user = userEvent.setup();
    const sheet = await openDriveActions();
    await user.click(within(sheet).getByRole("button", { name: /^Rescan$/i }));
    await waitFor(() => expect(rescans).toHaveLength(1));
  });

  it("hides Rescan on a read-only drive", async () => {
    stubDrivesApi({ fetch: driveFetch({ ...D1, state: "readonly" }, OK_HEALTH) });
    renderPage();
    expect(await screen.findByText(/^Read only$/i)).toBeInTheDocument();
    const sheet = await openDriveActions();
    expect(within(sheet).queryByRole("button", { name: /^Rescan$/i })).not.toBeInTheDocument();
  });

  it("explains that an unplugged remove leaves the marker on the drive", async () => {
    const { default: userEvent } = await import("@testing-library/user-event");
    stubDrivesApi({
      fetch: (u) => {
        if (u.endsWith("/drives")) {
          return new Response(JSON.stringify([{
            id: "d1", label: "General UDisk", state: "missing", fs_type: "exfat", device: "sda",
          }]), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return null;
      },
    });
    renderPage();
    const user = userEvent.setup();
    await clickDriveAction(user, /^Remove$/i);
    expect(await screen.findByRole("heading", { name: /Remove this drive/i })).toBeInTheDocument();
    expect(
      screen.getByText((_, node) =>
        node?.tagName === "P"
          && Boolean(
            node.textContent?.includes("drive database stays on the drive")
              && node.textContent?.includes("the drive is unplugged"),
          ),
      ),
    ).toBeInTheDocument();
  });

  it("reuses unplugged remove copy for an ejected drive", async () => {
    const { default: userEvent } = await import("@testing-library/user-event");
    stubDrivesApi({
      fetch: (u) => {
        if (u.endsWith("/drives")) {
          return new Response(JSON.stringify([{
            id: "d1", label: "General UDisk", state: "ejected", fs_type: "exfat", device: "sda",
          }]), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return null;
      },
    });
    renderPage();
    const user = userEvent.setup();
    await clickDriveAction(user, /^Remove$/i);
    expect(await screen.findByRole("heading", { name: /Remove this drive/i })).toBeInTheDocument();
    expect(
      screen.getByText((_, node) =>
        node?.tagName === "P"
          && Boolean(
            node.textContent?.includes("drive database stays on the drive")
              && node.textContent?.includes("the drive is ejected"),
          ),
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/only removes its tiny/i)).not.toBeInTheDocument();
  });

  it("removes an ejected drive without showing an error when the API succeeds", async () => {
    const { default: userEvent } = await import("@testing-library/user-event");
    const { waitFor } = await import("@testing-library/react");
    stubDrivesApi({
      fetch: (u, init) => {
        if (u.endsWith("/drives")) {
          return new Response(JSON.stringify([{
            id: "d1", label: "Travel Stick", state: "ejected", fs_type: "exfat", device: "sda",
          }]), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (u.includes("/drives/d1/remove") && init?.method === "POST") {
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return null;
      },
    });
    renderPage();
    const user = userEvent.setup();
    await clickDriveAction(user, /^Remove$/i);
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: /^Remove$/i }));
    await waitFor(() => {
      expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/drives/d1/remove"))).toBe(true);
    });
    expect(screen.queryByText(/couldn't remove/i)).not.toBeInTheDocument();
  });

  it("removes a missing drive without showing an error when the API succeeds", async () => {
    const { default: userEvent } = await import("@testing-library/user-event");
    const { waitFor } = await import("@testing-library/react");
    stubDrivesApi({
      fetch: (u, init) => {
        if (u.endsWith("/drives")) {
          return new Response(JSON.stringify([{
            id: "d1", label: "Travel Stick", state: "missing", fs_type: "exfat", device: "sda",
          }]), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (u.includes("/drives/d1/remove") && init?.method === "POST") {
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return null;
      },
    });
    renderPage();
    const user = userEvent.setup();
    await clickDriveAction(user, /^Remove$/i);
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: /^Remove$/i }));
    await waitFor(() => {
      expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/drives/d1/remove"))).toBe(true);
    });
    expect(screen.queryByText(/couldn't remove/i)).not.toBeInTheDocument();
  });

  it("offers Open linking to the full files page", async () => {
    stubDrivesApi({
      fetch: (u) => {
        if (u.endsWith("/drives")) {
          return new Response(JSON.stringify([{
            id: "d1", label: "Photos Drive", state: "as_is", fs_type: "ext4", device: "sdz",
          }]), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (u.includes("/health")) {
          return new Response(JSON.stringify({
            available: false, overall: "unknown",
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return null;
      },
    });
    renderPage();
    expect(await screen.findByRole("link", { name: "Open" })).toHaveAttribute("href", "/files/d1");
    expect(screen.queryByRole("heading", { name: /Browse Photos Drive/i })).not.toBeInTheDocument();
  });

  it("shows singular grammar and named entries when adding a drive", async () => {
    const { default: userEvent } = await import("@testing-library/user-event");
    stubDrivesApi({
      fetch: (u) => {
        if (u.endsWith("/drives/detected")) {
          return new Response(JSON.stringify([{
            name: "sde", model: "Tiny Stick", size_bytes: 1000000000,
            removable: true, usb: true, mount_point: null, fs_type: "vfat",
          }]), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (u.includes("/drives/sde/inspect")) {
          return new Response(JSON.stringify({
            device: "sde", model: "Tiny Stick", fs_type: "vfat",
            mount_point: "/mnt", mounted_by_luna: true, has_marker: false,
            folders: 1, files: 1, unreadable: 0, needs_setup: false,
            readable: true, writable: true,
            entries: [
              { name: "Photos", kind: "dir" },
              { name: "readme.txt", kind: "file" },
            ],
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return null;
      },
    });
    renderPage();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /^Add drive$/i }));
    expect(await screen.findByText(/We found 1 folder and 1 file on this drive/i)).toBeInTheDocument();
    expect(screen.getByText("On this drive")).toBeInTheDocument();
    expect(screen.getByText("Photos")).toBeInTheDocument();
    expect(screen.getByText("readme.txt")).toBeInTheDocument();
  });

  it("shows a visible truncated-list hint on the primary inspect panel", async () => {
    const { default: userEvent } = await import("@testing-library/user-event");
    stubDrivesApi({
      fetch: (u) => {
        if (u.endsWith("/drives/detected")) {
          return new Response(JSON.stringify([{
            name: "sde", model: "Tiny Stick", size_bytes: 1000000000,
            removable: true, usb: true, mount_point: null, fs_type: "vfat",
          }]), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (u.includes("/drives/sde/inspect")) {
          return new Response(JSON.stringify({
            device: "sde", model: "Tiny Stick", fs_type: "vfat",
            mount_point: "/mnt", mounted_by_luna: true, has_marker: false,
            folders: 3, files: 12, unreadable: 0, needs_setup: false,
            readable: true, writable: true,
            entries: [
              { name: "Videos", kind: "folder" },
              { name: "readme.txt", kind: "file" },
            ],
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return null;
      },
    });
    renderPage();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /^Add drive$/i }));
    const hint = await screen.findByText((_content, el) =>
      el?.tagName === "P" &&
      /Showing items at the root of the drive/i.test(el.textContent || ""),
    );
    expect(hint).toHaveClass("text-secondary");
    expect(hint).not.toHaveClass("text-primary");
    expect(within(hint).getByRole("button", { name: /^root$/i })).toBeInTheDocument();
    expect(screen.queryByText(/at the top of the drive/i)).not.toBeInTheDocument();
  });

  it("says a blank or unreadable drive has to be erased to be used", () => {
    const info = describePeek({
      readable: false, needs_setup: true, has_marker: false, folders: 0, files: 0, sample: [],
    });
    expect(info.value).toBe("Blank, or a format Luna can't read");
    expect(info.note).toBe("Using it with Luna erases what's on it.");
  });

  it("never offers to erase from a card, and shows progress on a drive being erased", async () => {
    stubDrivesApi({
      fetch: (u) => {
        if (u.endsWith("/drives/detected")) {
          return new Response(JSON.stringify([
            { name: "sdb", model: "Blank stick", size_bytes: 8000000000, removable: true, usb: true, mount_point: null, fs_type: null },
            { name: "sdc", model: "Busy stick", size_bytes: 8000000000, removable: true, usb: true, mount_point: null, fs_type: null, formatting: true, format_id: "fr1" },
          ]), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (u.includes("/drives/sdb/peek")) {
          return new Response(JSON.stringify({ readable: false, needs_setup: true, has_marker: false, folders: 0, files: 0, sample: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return null;
      },
    });
    renderPage();
    // A blank drive is added like any other: the Add-drive window hands off to the erase.
    expect(await screen.findByRole("button", { name: "Add drive" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: /Erase/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show progress" })).toBeInTheDocument();
    expect(screen.getByText(/Being erased and set up/)).toBeInTheDocument();
  });

  it("says a protected drive needs its password, not that Luna can't open it", () => {
    const info = describePeek({
      readable: false, encrypted: true, has_marker: false, folders: 0, files: 0, sample: [],
    });
    expect(info.value).toBe("Protected with a password");
    expect(info.note).toBe("Add drive asks for the password.");
  });


  it("has no Erase drive button, and shows progress while a drive is being erased", async () => {
    stubDrivesApi({ fetch: driveFetch(D1, OK_HEALTH) });
    const first = renderPage();
    expect(await screen.findByRole("link", { name: "Open" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Erase/ })).not.toBeInTheDocument();
    first.unmount();
    stubDrivesApi({ fetch: driveFetch({ ...D1, formatting: true, format_id: "fr1" }, OK_HEALTH) });
    renderPage();
    expect(await screen.findByRole("button", { name: "Show progress" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Erase drive" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Open" })).not.toBeInTheDocument();
    expect(screen.getByText(/Being erased and set up/)).toBeInTheDocument();
  });

  it("shows a failing drive with a Failing pill and no Ready", async () => {
    stubDrivesApi({ fetch: driveFetch(D1, FAILING_HEALTH) });
    renderPage();
    // The failing drive says it in the card's status pill, and again in the
    // health section's own pill once that section is opened.
    expect(await screen.findAllByText(/^Failing$/)).toHaveLength(1);
    expect(screen.queryByText(/^Ready$/)).not.toBeInTheDocument();
    expect(screen.getByText(/This drive is failing\. Copy your files to another drive now\./)).toBeInTheDocument();
    expect(screen.queryByText(/needs attention/i)).not.toBeInTheDocument();
    expect(document.getElementById("drive-d1")).not.toBeNull();
    const { default: userEvent } = await import("@testing-library/user-event");
    await userEvent.click(screen.getByRole("button", { name: /Drive health/i }));
    expect(screen.getAllByText(/^Failing$/)).toHaveLength(2);
  });

  it("opens the drive health section for #drive-d1", async () => {
    stubDrivesApi({ fetch: driveFetch(D1, FAILING_HEALTH) });
    renderPage("/files#drive-d1");
    const toggle = await screen.findByRole("button", { name: /Drive health/i });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("What to do")).toBeInTheDocument();
  });

  it("keeps the drive health section closed without the hash", async () => {
    stubDrivesApi({ fetch: driveFetch(D1, FAILING_HEALTH) });
    renderPage("/files");
    const toggle = await screen.findByRole("button", { name: /Drive health/i });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
  });

  it("shows a drive Luna can't open without Open or storage", async () => {
    stubDrivesApi({ fetch: driveFetch({ ...D1, mounted: false }, OK_HEALTH) });
    renderPage();
    expect(await screen.findByText(/Luna can't open this drive right now, so its files and free space aren't available\./)).toBeInTheDocument();
    expect(screen.getByText(/^Can't open$/)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Open" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Storage will show/i)).not.toBeInTheDocument();
    const sheet = await openDriveActions();
    expect(within(sheet).queryByRole("button", { name: /Eject safely/i })).not.toBeInTheDocument();
    expect(within(sheet).getByRole("button", { name: /^Remove$/i })).toBeInTheDocument();
  });

});
