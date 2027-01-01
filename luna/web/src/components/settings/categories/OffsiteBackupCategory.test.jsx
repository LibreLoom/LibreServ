import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import OffsiteBackupCategory from "./OffsiteBackupCategory.jsx";

let mockRole = "admin";
vi.mock("../../../context/AuthContext", () => ({
  useOptionalAuth: () => ({ user: { id: "1", role: mockRole } }),
}));

const json = (body) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

/** Routes offsite API calls the card makes; anything else gets an empty object. */
function stubApi({
  connected = true,
  state = "bound",
  cardOnFile = true,
  backups = [],
  phrase = /** @type {any} */ ({ set: false }),
  connectExtra = /** @type {any} */ ({}),
} = {}) {
  const fetchMock = vi.fn(async (url, options = {}) => {
    const method = options.method || "GET";
    if (url === "/api/v1/auth/status") return json({ has_admin: true, connect_active: connected });
    if (url === "/api/v1/connect/status") {
      return json({
        state,
        connect_active: connected,
        offsite_backup: !connected ? "not_linked" : cardOnFile ? "ready" : "no_payment",
        ...connectExtra,
      });
    }
    if (url === "/api/v1/offsite/phrase" && method === "GET") return json(phrase);
    if (url === "/api/v1/offsite/backups" && method === "GET") return json(backups);
    return json({});
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function renderCard() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter>
          <OffsiteBackupCategory />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

const sampleBackup = {
  id: "b1",
  kind: "folder",
  source_drive: "drive-1",
  source_drive_name: "Family photos",
  source_path: "/Pictures",
  source_name: "Pictures",
  state: "ok",
  status: "active",
  stop_reason: "",
  last_ok_at: Math.floor(Date.now() / 1000) - 3600,
  last_error: "",
  size: 2147483648,
  can_delete: true,
  running: false,
};

describe("OffsiteBackupCategory", () => {
  afterEach(() => {
    mockRole = "admin";
    vi.unstubAllGlobals();
  });

  it("shows loading without claiming the backup collection is empty", async () => {
    const fetchMock = stubApi();
    const original = fetchMock.getMockImplementation();
    let finish = (_response) => {};
    const pending = new Promise((resolve) => { finish = resolve; });
    fetchMock.mockImplementation((url, options) => url === "/api/v1/offsite/backups" ? pending : original(url, options));
    renderCard();
    expect(await screen.findByText("Loading offsite backups…")).toBeInTheDocument();
    expect(screen.queryByText(/No offsite backups yet/)).not.toBeInTheDocument();
    finish(json([]));
    expect(await screen.findByText(/No offsite backups yet/)).toBeInTheDocument();
  });

  it("explains a failed listing and retries without claiming there are no backups", async () => {
    const fetchMock = stubApi();
    const original = fetchMock.getMockImplementation();
    let failed = true;
    fetchMock.mockImplementation((url, options) => url === "/api/v1/offsite/backups" && failed
      ? Promise.resolve(new Response(JSON.stringify({ error: "Unavailable" }), { status: 503 }))
      : original(url, options));
    renderCard();
    expect(await screen.findByText("Luna couldn't load your offsite backups.")).toBeInTheDocument();
    expect(screen.queryByText(/No offsite backups yet/)).not.toBeInTheDocument();
    failed = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(/No offsite backups yet/)).toBeInTheDocument();
  });

  it("shows the recovery phrase card first, then the offsite backup card", async () => {
    stubApi({ connected: true, backups: [sampleBackup] });
    renderCard();
    const phrase = await screen.findByText("Recovery phrase");
    const card = await screen.findByText("Offsite backup");
    expect(phrase.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("stacks its cards in one spaced wrapper, like the other settings categories", async () => {
    stubApi({ connected: true, backups: [sampleBackup] });
    renderCard();
    await screen.findByRole("heading", { name: "Offsite backup" });

    const wrapper = document.querySelector("[data-slot='offsite-backup-category']");
    expect(wrapper).toBeTruthy();
    // Same wrapper the sibling categories use (About, Devices, Appearance).
    expect(wrapper.className).toMatch(/\bspace-y-4\b/);

    // Both cards live inside it, in order, and nothing else does.
    const cards = Array.from(wrapper.children);
    expect(cards.length).toBe(2);
    for (const card of cards) expect(card.getAttribute("data-settings-item")).toBe("card");
    expect(wrapper.children[0].textContent).toMatch(/Recovery phrase/);
    expect(wrapper.children[1].textContent).toMatch(/Offsite backup/);
  });

  it("puts the lost-phrase section in the pill variant, like the other categories", async () => {
    stubApi({
      connected: true,
      backups: [sampleBackup],
      phrase: { set: true, set_at: 1_700_000_000, last_checked_at: 1_700_500_000, luna_id: "luna-1", phrase_words: 24 },
    });
    renderCard();

    const toggle = await screen.findByRole("button", { name: "Lost your recovery phrase?" });
    // Mono: the toggle label wears the heading face, as in Update source and Open source licenses.
    expect(toggle.className).toMatch(/\bfont-mono\b/);
    // Pill: only the pill variant puts an outline on the section wrapper.
    const section = toggle.closest("[data-slot='collapsible']");
    expect(section).toBeTruthy();
    expect(section.className).toMatch(/\brounded-large-element\b/);
    expect(section.className).toMatch(/\bborder\b/);
  });

  it("does not offer a Luna Connect link once this Luna is connected", async () => {
    stubApi({ connected: true });
    renderCard();
    await screen.findByText(/No offsite backups yet/);
    expect(screen.queryByText("Open Luna Connect")).toBeNull();
  });

  it("with Connect off, says pairing is needed without repeating the pairing controls", async () => {
    const fetchMock = stubApi({ connected: false, state: "unbound" });
    renderCard();
    expect(await screen.findByText("Offsite backups start once this Luna is paired with Luna Connect.")).toBeInTheDocument();
    expect(screen.getByText("Recovery phrase")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Back up now" })).toBeNull();
    expect(screen.queryByRole("link", { name: /Open Device token/ })).toBeNull();
    expect(screen.queryByRole("link", { name: /Open Luna Connect/ })).toBeNull();
    const asked = fetchMock.mock.calls.map(([url]) => String(url));
    expect(asked).not.toContain("/api/v1/offsite/backups");
    expect(asked).toContain("/api/v1/connect/status");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/connect/status",
      expect.objectContaining({ cache: "no-store" }),
    ));
  });

  it("with Connect off, leaves out the restore cards for a Member too", async () => {
    mockRole = "member";
    stubApi({ connected: false, state: "revoked" });
    renderCard();
    expect(await screen.findByText("Offsite backups start once this Luna is paired with Luna Connect.")).toBeInTheDocument();
    expect(screen.getByText("Recovery phrase")).toBeInTheDocument();
    expect(screen.queryByText(/Bring back/i)).toBeNull();
  });

  it("asks for a payment card when this Luna is linked but no card is on file", async () => {
    stubApi({ connected: true, cardOnFile: false, backups: [] });
    renderCard();
    expect(await screen.findByText(/Add a payment card for this Luna at Luna Connect/)).toBeInTheDocument();
    expect(screen.getByText("connect.luna.libreloom.org")).toBeInTheDocument();
    expect(screen.getByText(/No offsite backups yet/)).toBeInTheDocument();
  });

  it("points to Home for managing listed backups instead of repeating the list", async () => {
    stubApi({ connected: true, cardOnFile: false, backups: [sampleBackup] });
    renderCard();
    expect(await screen.findByText(/Backups wait until then/)).toBeInTheDocument();
    expect(screen.getByText("1 offsite backup. Run, check, or delete it from Home.")).toBeInTheDocument();
    const link = screen.getByRole("link", { name: "See all backups" });
    expect(link).toHaveAttribute("href", "/?backups=all");
    expect(screen.queryByText("Pictures")).toBeNull();
    expect(screen.queryByRole("button", { name: "Back up now" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Check" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
  });

  it("describes the 6-hour copy schedule and the kept versions", async () => {
    stubApi({ connected: true, backups: [sampleBackup] });
    renderCard();
    await screen.findByText("1 offsite backup. Run, check, or delete it from Home.");
    fireEvent.click(screen.getByRole("button", { name: "What offsite backup means" }));
    expect(await screen.findByText(/every 6 hours and keeps older copies from the last 7 days, 4 weeks, and 3 months/)).toBeInTheDocument();
  });

  it("says where to make an offsite backup when connected with none", async () => {
    stubApi({ connected: true, backups: [] });
    renderCard();
    expect(await screen.findByText(/No offsite backups yet\. To make one, open Files, choose a drive or folder/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open Files" })).toHaveAttribute("href", "/files");
    expect(screen.getByRole("heading", { name: "Offsite backup" })).toBeInTheDocument();
  });
});
