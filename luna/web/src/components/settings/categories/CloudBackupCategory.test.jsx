import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import CloudBackupCategory from "./CloudBackupCategory.jsx";

let mockRole = "admin";
vi.mock("../../../context/AuthContext", () => ({
  useOptionalAuth: () => ({ user: { id: "1", role: mockRole } }),
}));

const json = (body) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

/** Routes the cloud API calls the card makes; anything else gets an empty object. */
function stubApi({
  connected = true,
  state = "bound",
  cardOnFile = true,
  backups = [],
  runResponse = /** @type {any} */ ({ done: true }),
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
        cloud_backup: !connected ? "not_linked" : cardOnFile ? "ready" : "no_payment",
        ...connectExtra,
      });
    }
    if (url === "/api/v1/cloud/phrase" && method === "GET") return json(phrase);
    if (url === "/api/v1/cloud/backups" && method === "GET") return json(backups);
    if (/\/run(\?|$)/.test(url) && method === "POST") return json(runResponse);
    if (url.endsWith("/check") && method === "POST") return json({ done: true });
    if (url.startsWith("/api/v1/cloud/backups/") && method === "DELETE") return json({});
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
          <CloudBackupCategory />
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

describe("CloudBackupCategory", () => {
  afterEach(() => {
    mockRole = "admin";
    vi.unstubAllGlobals();
  });

  it("shows loading without claiming the backup collection is empty", async () => {
    const fetchMock = stubApi();
    const original = fetchMock.getMockImplementation();
    let finish = (_response) => {};
    const pending = new Promise((resolve) => { finish = resolve; });
    fetchMock.mockImplementation((url, options) => url === "/api/v1/cloud/backups" ? pending : original(url, options));
    renderCard();
    expect(await screen.findByText("Loading cloud backups…")).toBeInTheDocument();
    expect(screen.queryByText(/Nothing is backed up to the cloud yet/)).not.toBeInTheDocument();
    finish(json([]));
    expect(await screen.findByText(/Nothing is backed up to the cloud yet/)).toBeInTheDocument();
  });

  it("explains a failed listing and retries without claiming there are no backups", async () => {
    const fetchMock = stubApi();
    const original = fetchMock.getMockImplementation();
    let failed = true;
    fetchMock.mockImplementation((url, options) => url === "/api/v1/cloud/backups" && failed
      ? Promise.resolve(new Response(JSON.stringify({ error: "Unavailable" }), { status: 503 }))
      : original(url, options));
    renderCard();
    expect(await screen.findByText("Luna couldn't load your cloud backups.")).toBeInTheDocument();
    expect(screen.queryByText(/Nothing is backed up to the cloud yet/)).not.toBeInTheDocument();
    failed = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(/Nothing is backed up to the cloud yet/)).toBeInTheDocument();
  });

  it("shows the recovery phrase card first, then the backup list", async () => {
    stubApi({ connected: true, backups: [sampleBackup] });
    renderCard();
    const phrase = await screen.findByText("Recovery phrase");
    const list = await screen.findByText("Cloud backup");
    expect(phrase.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("stacks its cards in one spaced wrapper, like the other settings categories", async () => {
    stubApi({ connected: true, backups: [sampleBackup] });
    renderCard();
    await screen.findByRole("heading", { name: "Cloud backup" });

    const wrapper = document.querySelector("[data-slot='cloud-backup-category']");
    expect(wrapper).toBeTruthy();
    // Same wrapper the sibling categories use (About, Devices, Appearance).
    expect(wrapper.className).toMatch(/\bspace-y-4\b/);

    // Both cards live inside it, in order, and nothing else does.
    const cards = Array.from(wrapper.children);
    expect(cards.length).toBe(2);
    for (const card of cards) expect(card.getAttribute("data-settings-item")).toBe("card");
    expect(wrapper.children[0].textContent).toMatch(/Recovery phrase/);
    expect(wrapper.children[1].textContent).toMatch(/Cloud backup/);
  });

  it("keeps the delete confirmation out of the card layout wrapper", async () => {
    stubApi({ connected: true, backups: [sampleBackup] });
    renderCard();
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete cloud backup?" });
    expect(dialog).toBeInTheDocument();

    // The modal portals to body, so it must not land inside the spaced wrapper —
    // and the wrapper still holds only its cards, so the gap never wraps a modal.
    const wrapper = document.querySelector("[data-slot='cloud-backup-category']");
    expect(wrapper).toBeTruthy();
    expect(wrapper.contains(dialog)).toBe(false);
    expect(wrapper.children.length).toBe(2);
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
    await screen.findByText(/Nothing is backed up to the cloud yet/);
    expect(screen.queryByText("Open Luna Connect")).toBeNull();
  });

  it("with Connect off, an Admin sees the phrase card and pairing details, with no list", async () => {
    const fetchMock = stubApi({ connected: false, state: "unbound" });
    renderCard();
    expect(await screen.findByText(/Pair this Luna with its device token/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Open Device token/ })).toHaveAttribute("href", "/settings?focus=device-token#about");
    expect(screen.getByText("Recovery phrase")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Back up now" })).toBeNull();
    const asked = fetchMock.mock.calls.map(([url]) => String(url));
    expect(asked).not.toContain("/api/v1/cloud/backups");
    expect(asked).toContain("/api/v1/connect/status");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/connect/status",
      expect.objectContaining({ cache: "no-store" }),
    ));
  });

  it("sends an unbound Admin with a saved token to the Luna Connect website", async () => {
    stubApi({ connected: false, state: "unbound", connectExtra: { device_token_set: true } });
    renderCard();

    expect(
      await screen.findByText("Cloud backup needs Luna Connect. Pair this Luna on the Luna Connect website."),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Open Luna Connect/ })).toHaveAttribute(
      "href",
      "https://connect.luna.libreloom.org",
    );
    expect(screen.queryByRole("link", { name: /Open Device token/ })).toBeNull();
  });

  it("waits for the website when the link is gone but the device token is still saved", async () => {
    stubApi({
      connected: false,
      state: "unbound",
      connectExtra: { managed: true, device_token_set: true },
    });
    renderCard();

    expect(
      await screen.findByText("Waiting for this Luna to be linked again on the Luna Connect website."),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Open Luna Connect/ })).toHaveAttribute(
      "href",
      "https://connect.luna.libreloom.org",
    );
    expect(screen.queryByRole("link", { name: /Open Device token/ })).toBeNull();
  });

  it("says Luna Connect is waiting while a pairing window is open", async () => {
    stubApi({ connected: false, state: "pairing" });
    renderCard();

    expect(
      await screen.findByText("Luna Connect is waiting for Luna to finish pairing."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Open Device token/ })).toBeNull();
    expect(screen.getByText("Recovery phrase")).toBeInTheDocument();
  });

  it("explains revoked recovery instead of asking to pair again", async () => {
    stubApi({ connected: false, state: "revoked" });
    renderCard();

    expect(await screen.findByText("Reconnect this Luna on the Luna Connect website to turn on cloud backup.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Open Luna Connect/ })).toHaveAttribute(
      "href",
      "https://connect.luna.libreloom.org",
    );
    expect(screen.queryByRole("link", { name: /Open Device token/ })).toBeNull();
    expect(screen.queryByText(/Pair this Luna with its device token/)).toBeNull();
  });

  it("with Connect off, a Member is told an Admin can turn it on", async () => {
    mockRole = "member";
    stubApi({ connected: false, state: "unbound" });
    renderCard();
    expect(await screen.findByText("Cloud backup needs Luna Connect. An Admin can pair this Luna.")).toBeInTheDocument();
    expect(screen.getByText("Recovery phrase")).toBeInTheDocument();
  });

  it("with Connect off, leaves out the restore cards", async () => {
    stubApi({ connected: false, state: "unbound" });
    renderCard();
    await screen.findByText(/Cloud backup needs Luna Connect/);
    expect(screen.queryByText(/Bring back/i)).toBeNull();
  });

  it("asks for a payment card when this Luna is linked but no card is on file", async () => {
    stubApi({ connected: true, cardOnFile: false, backups: [] });
    renderCard();
    expect(await screen.findByText(/Add a payment card for this Luna at Luna Connect/)).toBeInTheDocument();
    expect(screen.getByText("connect.luna.libreloom.org")).toBeInTheDocument();
    expect(screen.getByText(/Nothing is backed up to the cloud yet/)).toBeInTheDocument();
  });

  it("keeps listed backups visible and asks for a card when none is on file", async () => {
    stubApi({ connected: true, cardOnFile: false, backups: [sampleBackup] });
    renderCard();
    expect(await screen.findByText("Pictures")).toBeInTheDocument();
    expect(screen.getByText(/Backups wait until then/)).toBeInTheDocument();
  });

  it("describes the 6-hour copy schedule and the kept versions", async () => {
    stubApi({ connected: true, backups: [sampleBackup] });
    renderCard();
    expect(await screen.findByText(/every 6 hours/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "What cloud backup means" }));
    expect(await screen.findByText(/older copies from the last 7 days, 4 weeks, and 3 months/)).toBeInTheDocument();
  });

  it("says nothing is backed up yet when connected with no backups", async () => {
    stubApi({ connected: true, backups: [] });
    renderCard();
    expect(await screen.findByText(/Nothing is backed up to the cloud yet/)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Cloud backup" })).toBeInTheDocument();
  });

  it("lists each cloud backup with its size and actions", async () => {
    stubApi({ connected: true, backups: [sampleBackup] });
    renderCard();
    expect(await screen.findByText("Pictures")).toBeInTheDocument();
    expect(screen.getByText(/Family photos/)).toBeInTheDocument();
    expect(screen.getByText(/2\.1 GB in the cloud/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back up now" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Check" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete" })).toBeInTheDocument();
  });

  it("says when a cloud backup has stopped finishing", async () => {
    stubApi({
      connected: true,
      backups: [{ ...sampleBackup, state: "stale", last_ok_at: 0 }],
    });
    renderCard();
    expect(await screen.findByText(/Luna tries again every 6 hours/)).toBeInTheDocument();
    // The status pill and the notice line both say when the last copy finished.
    expect(screen.getAllByText("Not backed up yet.").length).toBeGreaterThan(0);
  });

  it("says First backup in progress and labels the button Backing up while a run is in flight", async () => {
    stubApi({
      connected: true,
      backups: [{ ...sampleBackup, last_ok_at: 0, state: "ok", first_done: false, running: true }],
    });
    renderCard();
    expect(await screen.findByText("First backup in progress")).toBeInTheDocument();
    expect(screen.getByText("Backing up…")).toBeInTheDocument();
    expect(screen.queryByText("Not backed up yet.")).not.toBeInTheDocument();
    const button = screen.getByRole("button", { name: "Backing up" });
    expect(button).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Back up now" })).not.toBeInTheDocument();
  });

  it("runs a backup through the new run route", async () => {
    const fetchMock = stubApi({ connected: true, backups: [sampleBackup] });
    renderCard();
    fireEvent.click(await screen.findByRole("button", { name: "Back up now" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/v1/cloud/backups/b1/run",
        expect.objectContaining({ method: "POST" }),
      ),
    );
  });

  it("asks before deleting and then calls the delete route", async () => {
    const fetchMock = stubApi({ connected: true, backups: [sampleBackup] });
    renderCard();
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    expect(await screen.findByText("Delete cloud backup?")).toBeInTheDocument();
    expect(screen.getByText(/including all earlier versions/)).toBeInTheDocument();
    expect(screen.getByText(/Everyone with access to this backup loses it/)).toBeInTheDocument();
    expect(screen.getByText(/The original files stay/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Delete cloud backup" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/v1/cloud/backups/b1",
        expect.objectContaining({ method: "DELETE" }),
      ),
    );
  });
});
