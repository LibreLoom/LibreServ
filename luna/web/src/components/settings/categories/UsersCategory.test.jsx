import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

const { toCanvas } = vi.hoisted(() => ({ toCanvas: vi.fn() }));
vi.mock("qrcode", () => ({ toCanvas: (...args) => toCanvas(...args) }));

import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { AuthProvider } from "../../../context/AuthContext";
import { ThemeProvider } from"@libreloom/ui/context/ThemeContext.jsx";
import UsersCategory from "./UsersCategory";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import Toaster from "@libreloom/ui/components/common/Toaster.jsx";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function stubFetch({
  role = "admin",
  privateCount = 0,
  ownerless = 0,
  adopted = [],
  orphans = { owners: [], offline_drives: [] },
  cleaned = [],
  given = [],
  cleanupResult = { ok: true, skipped_readonly: [], failed_drives: [], offline_drives: [] },
  createResponse = /** @type {{ id: string, username: string, display_name: string, role: string, warning?: string }} */ ({ id: "3", username: "new", display_name: "New", role: "user" }),
  invites = [],
  createInviteResponse = /** @type {any} */ ({ id: "inv1", role: "user", token: "abc123", path: "/invite/abc123", created_at: 1, expires_at: 86401 }),
  createInviteStatus = 201,
  addresses = { remote: null, local: [{ host: "luna.local", url: "http://luna.local" }], lan_blocked: false },
  canceledInvites = [],
  users = [
    { id: "1", username: "demouser", display_name: "Demo", role: "admin" },
    { id: "2", username: "alex", display_name: "Alex", role: "user" },
  ],
} = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url, init) => {
      const u = String(url);
      if (u.includes("/auth/me") || u.endsWith("/api/v1/auth/me")) {
        return jsonResponse({ id: "1", username: "demouser", role, display_name: "Demo" });
      }
      if (u.endsWith("/api/v1/users") && (!init || !init.method || init.method === "GET")) {
        return jsonResponse(users);
      }
      if (u.endsWith("/api/v1/network/addresses")) {
        return jsonResponse(addresses);
      }
      if (u.endsWith("/api/v1/users/invites")) {
        if (init?.method === "POST") return jsonResponse(createInviteResponse, createInviteStatus);
        return jsonResponse({ invites });
      }
      if (u.includes("/api/v1/users/invites/") && init?.method === "DELETE") {
        const id = u.split("/").pop();
        canceledInvites.push(id);
        const index = invites.findIndex((item) => item.id === id);
        if (index >= 0) invites.splice(index, 1);
        return jsonResponse({ ok: true });
      }
      if (u.endsWith("/private-count")) {
        return jsonResponse({ count: privateCount });
      }
      if (u.endsWith("/api/v1/private/ownerless")) {
        return jsonResponse({
          count: ownerless,
          items: Array.from({ length: ownerless }, (_, i) => ({
            drive_id: "d1",
            drive_label: "Photos",
            path: `Imported ${i + 1}`,
            name: `Imported ${i + 1}`,
          })),
        });
      }
      if (u.endsWith("/api/v1/private/orphans")) {
        return jsonResponse(orphans);
      }
      if (u.includes("/api/v1/private/orphans/") && init?.method === "POST" && u.endsWith("/give")) {
        given.push({ url: u, body: JSON.parse(init.body || "{}") });
        return jsonResponse({ ok: true, moved: 1, skipped_readonly: [], failed_drives: [], offline_drives: [] });
      }
      if (u.includes("/api/v1/private/orphans/") && init?.method === "DELETE") {
        cleaned.push(u);
        return jsonResponse(cleanupResult);
      }
      if (u.endsWith("/adopt-private") && init?.method === "POST") {
        adopted.push({ url: u, body: JSON.parse(init.body || "{}") });
        return jsonResponse({ count: ownerless });
      }
      if (u.includes("/api/v1/users/") && init?.method === "DELETE") {
        return jsonResponse({ ok: true });
      }
      if (u.endsWith("/api/v1/users") && init?.method === "POST") {
        return jsonResponse(createResponse);
      }
      return jsonResponse({}, 404);
    }),
  );
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <ToastProvider>
    <Toaster />
    <MemoryRouter>
      <ThemeProvider>
        <QueryClientProvider client={client}>
          <AuthProvider>
            <UsersCategory />
          </AuthProvider>
        </QueryClientProvider>
      </ThemeProvider>
    </MemoryRouter>
    </ToastProvider>,
  );
}

async function openPasswordForm(user) {
  await user.click(await screen.findByRole("button", { name: /^Add user$/i }));
  const dialog = await screen.findByRole("dialog");
  await user.click(within(dialog).getByRole("radio", { name: "Set a password" }));
  return dialog;
}

describe("UsersCategory", () => {
  beforeEach(() => {
    window.matchMedia = (query) => ({
      matches: String(query).includes("min-width: 768px"),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders users in a table list on desktop, not a card grid", async () => {
    stubFetch();
    const { container } = renderPage();

    expect(await screen.findByRole("table")).toBeTruthy();
    expect(screen.queryByRole("list", { name: /Rows/i })).toBeNull();
    expect(container.querySelector(".md\\:grid-cols-2")).toBeNull();

    const list = await screen.findByRole("region", { name: /User list/i });
    expect(within(list).getByText("Demo")).toBeTruthy();
    expect(within(list).getByText("demouser")).toBeTruthy();
    expect(within(list).getByText("Admin")).toBeTruthy();
    expect(within(list).getByText("Member")).toBeTruthy();
    expect(within(list).getByText("Alex")).toBeTruthy();
  });

  it("renders each user as a vertical card on mobile", async () => {
    window.matchMedia = (query) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    });
    stubFetch();
    renderPage();

    expect(screen.queryByRole("table")).toBeNull();
    const cards = await screen.findByRole("list", { name: /Rows/i });
    const articles = within(cards).getAllByRole("article");
    expect(articles).toHaveLength(2);

    // The phone card drops the column headings and shows the values only.
    expect(within(articles[0]).getByText("Demo")).toBeTruthy();
    expect(within(articles[0]).getByText("demouser")).toBeTruthy();
    expect(within(articles[0]).getByText("Admin")).toBeTruthy();
    expect(within(articles[0]).getByLabelText(/What Admin means/i)).toBeTruthy();

    expect(within(articles[1]).getByText("Alex")).toBeTruthy();
    expect(within(articles[1]).getByText("Member")).toBeTruthy();
    expect(within(articles[1]).getByLabelText(/What Member means/i)).toBeTruthy();
    expect(within(articles[1]).getByRole("button", { name: /Remove Alex/i })).toBeTruthy();

    // The list lives on a secondary settings card, so the phone cards invert
    // to the primary surface — and their chrome follows the card they're on.
    expect(articles[0].className).toMatch(/surface-primary/);
    expect(within(articles[1]).getByRole("button", { name: /Remove Alex/i })).toHaveAttribute(
      "data-surface",
      "primary",
    );
  });

  it("keeps Admin InfoHint plain-language copy", async () => {
    stubFetch();
    renderPage();

    expect(await screen.findByLabelText(/What Admin means/i)).toBeTruthy();
  });

  it("asks before removing a user", async () => {
    stubFetch();
    const user = userEvent.setup();
    renderPage();

    const remove = await screen.findByRole("button", { name: /Remove Alex/i });
    await user.click(remove);

    expect(await screen.findByRole("heading", { name: /Remove user/i })).toBeTruthy();
    expect(screen.getByText(/Remove "Alex" from this Luna/i)).toBeTruthy();

    await user.click(screen.getByRole("button", { name: /^Remove$/i }));
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining("/api/v1/users/2"),
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("says a removed user's private folders stay behind, hidden", async () => {
    stubFetch({ privateCount: 3 });
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: /Remove Alex/i }));
    expect(await screen.findByText(/Their 3 private folders stay on the drives, hidden from everyone/)).toBeTruthy();
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining("/api/v1/users/2/private-count"), expect.anything());
  });

  it("says nothing about private folders when the user has none", async () => {
    stubFetch({ privateCount: 0 });
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: /Remove Alex/i }));
    expect(await screen.findByText(/Remove "Alex" from this Luna/i)).toBeTruthy();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledWith(expect.stringContaining("/private-count"), expect.anything()));
    expect(screen.queryByText(/private folder/i)).toBeNull();
  });

  it("offers to give each ownerless private folder to someone", async () => {
    const adopted = [];
    stubFetch({ ownerless: 2, adopted });
    const user = userEvent.setup();
    renderPage();
    expect(await screen.findByText(/2 private folders came from another Luna/)).toBeTruthy();
    const row = /** @type {HTMLElement} */ (screen.getByText("Imported 1").closest("li"));
    await user.click(within(row).getByRole("button", { name: "Give…" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Who should get these private folders" }));
    await user.click(await screen.findByRole("option", { name: "Alex" }));
    await user.click(within(dialog).getByRole("button", { name: /^Give$/ }));
    await vi.waitFor(() => expect(adopted).toHaveLength(1));
    expect(adopted[0].url).toMatch(/\/api\/v1\/users\/2\/adopt-private$/);
    expect(adopted[0].body).toEqual({ drive_id: "d1", path: "Imported 1" });
  });

  it("lists private folders left by removed people and deletes them on confirm", async () => {
    const cleaned = [];
    stubFetch({
      cleaned,
      orphans: {
        owners: [{
          user_id: "gone1",
          username: "sam",
          display_name: "Sam",
          deleted_at: 1,
          total: 2,
          drives: [{ drive_id: "d1", drive_label: "Photos", count: 2, readonly: false }],
        }],
        offline_drives: [],
      },
    });
    const user = userEvent.setup();
    renderPage();
    expect(await screen.findByText("Private folders left behind")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /Manage private folders left by Sam/i }));
    const manage = await screen.findByRole("dialog");
    await user.click(within(manage).getByRole("button", { name: /Delete these folders/i }));
    await user.click(await screen.findByRole("button", { name: /^Delete permanently$/i }));
    await vi.waitFor(() => expect(cleaned).toHaveLength(1));
    expect(cleaned[0]).toMatch(/\/api\/v1\/private\/orphans\/gone1$/);
  });

  it("counts retained Trash items and reports incomplete cleanup", async () => {
    stubFetch({
      orphans: { owners: [{ user_id: "gone", display_name: "Sam", total: 1, drives: [{ count: 1, trash_count: 1, drive_label: "Photos", readonly: false }] }], offline_drives: [] },
      cleanupResult: { ok: false, skipped_readonly: [], failed_drives: ["Photos"], offline_drives: [] },
    });
    const user = userEvent.setup();
    renderPage();
    expect(await screen.findByText(/1 item in Trash on Photos/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Manage private folders left by Sam/ }));
    const manage = await screen.findByRole("dialog");
    await user.click(within(manage).getByRole("button", { name: /Delete these folders/i }));
    await user.click(await screen.findByRole("button", { name: /^Delete permanently$/ }));
    expect(await screen.findByText("Some private content remains.")).toBeInTheDocument();
    expect(screen.queryByText("Private content deleted.")).not.toBeInTheDocument();
  });

  it("shows the shared password checklist and blocks weak passwords on submit", async () => {
    stubFetch();
    const user = userEvent.setup();
    renderPage();

    await screen.findByRole("button", { name: /Edit Alex/i });
    const dialog = await openPasswordForm(user);
    expect(within(dialog).getByRole("heading", { name: /Add a user/i })).toBeTruthy();
    expect(within(dialog).getByLabelText(/^Name$/i)).toBeTruthy();
    expect(within(dialog).getByLabelText(/Username/i)).toBeTruthy();
    expect(within(dialog).getByLabelText("Role")).toBeTruthy();
    expect(within(dialog).getByLabelText(/Admin vs Member/i)).toBeTruthy();

    const password = within(dialog).getByLabelText(/^Password/i);
    const addBtn = within(dialog).getByRole("button", { name: /^Add user$/i });

    await user.type(within(dialog).getByLabelText(/Username/i), "jamie");
    await user.type(password, "short1");
    expect(within(dialog).getByText("12+ chars")).toBeTruthy();
    expect(within(dialog).getByText("Not strong enough yet")).toBeTruthy();
    expect(within(dialog).queryByText(/Passwords need at least 12 characters/i)).toBeNull();
    expect(addBtn).not.toBeDisabled();

    await user.click(addBtn);
    // Checklist covers policy; no duplicate error line under the field.
    expect(within(dialog).queryByText(/Passwords need at least 12 characters/i)).toBeNull();
    expect(within(dialog).getByText("12+ chars")).toBeTruthy();
    expect(fetch).not.toHaveBeenCalledWith(
      expect.stringMatching(/\/api\/v1\/users$/),
      expect.objectContaining({ method: "POST" }),
    );

    await user.clear(password);
    await user.type(password, "abcdefghijkl");
    await user.click(addBtn);
    expect(within(dialog).getByText("numbers")).toBeTruthy();
    expect(within(dialog).queryByText(/Passwords need at least one letter and one number/i)).toBeNull();

    await user.clear(password);
    await user.type(password, "hunter22hunter1");
    expect(within(dialog).getByText("✓ Acceptable")).toBeTruthy();
    expect(within(dialog).queryByText(/Passwords need at least/i)).toBeNull();
    await user.click(within(dialog).getByLabelText("Role"));
    await user.click(await screen.findByRole("option", { name: /^Admin$/i }));
    await user.click(addBtn);

    // The breach check runs first, so the create call follows a moment later.
    await vi.waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        expect.stringMatching(/\/api\/v1\/users$/),
        expect.objectContaining({
          method: "POST",
          body: expect.stringContaining('"password":"hunter22hunter1"'),
        }),
      ),
    );
    const createCall = vi.mocked(fetch).mock.calls.find(
      ([url, init]) => String(url).endsWith("/api/v1/users") && init?.method === "POST",
    );
    expect(JSON.parse(String(createCall?.[1]?.body))).toMatchObject({
      username: "jamie",
      password: "hunter22hunter1",
      role: "admin",
    });
  });

  // When Luna could not reach the breach service, the password went unchecked,
  // but no warning toast is raised for it.
  it("does not raise a toast when a new password could not be checked against known breaches", async () => {
    stubFetch({
      createResponse: {
        id: "3",
        username: "jamie",
        display_name: "Jamie",
        role: "user",
        warning:
          "Luna couldn't check this password against known data breaches, but saved it anyway. Choose a different password if you can.",
      },
    });
    const user = userEvent.setup();
    renderPage();

    await screen.findByRole("button", { name: /Edit Alex/i });
    const dialog = await openPasswordForm(user);
    await user.type(within(dialog).getByLabelText(/^Name$/i), "Jamie");
    await user.type(within(dialog).getByLabelText(/Username/i), "jamie");
    await user.type(within(dialog).getByLabelText(/^Password/i), "hunter22hunter1");
    await user.click(within(dialog).getByRole("button", { name: /^Add user$/i }));

    expect(await screen.findByText("User added.")).toBeInTheDocument();
    expect(
      screen.queryByText(/couldn't check this password against known data breaches/i),
    ).toBeNull();
  });

  it("opens the add user dialog from a full-width button below the table", async () => {
    stubFetch();
    const user = userEvent.setup();
    renderPage();

    const list = await screen.findByRole("region", { name: /User list/i });
    const table = await within(list).findByRole("table");
    const add = within(list).getByRole("button", { name: /^Add user$/i });
    expect(add).toHaveClass("w-full");
    expect(table.compareDocumentPosition(add)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);

    await user.click(add);
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });

  it("shows the full-width add user button below the cards on mobile", async () => {
    window.matchMedia = (query) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    });
    stubFetch();
    renderPage();

    const list = await screen.findByRole("region", { name: /User list/i });
    const cards = await within(list).findByRole("list", { name: "Rows" });
    const add = within(list).getByRole("button", { name: /^Add user$/i });
    expect(add).toHaveClass("w-full");
    expect(cards.compareDocumentPosition(add)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("opens Edit as a modal for others and links yourself to Settings", async () => {
    stubFetch();
    const user = userEvent.setup();
    renderPage();

    expect(await screen.findByRole("link", { name: /Edit Demo/i })).toHaveAttribute("href", "/settings#security");
    await user.click(await screen.findByRole("button", { name: /Edit Alex/i }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: /Edit Alex/i })).toBeTruthy();
  });

  it("links to settings security when editing yourself instead of opening modal", async () => {
    stubFetch();
    const user = userEvent.setup();
    renderPage();

    const selfEditLink = await screen.findByRole("link", { name: /Edit Demo/i });
    expect(selfEditLink).toHaveAttribute("href", "/settings#security");

    const selfNameLink = within(await screen.findByRole("region", { name: /User list/i })).getByRole("link", { name: /^Demo$/i });
    expect(selfNameLink).toHaveAttribute("href", "/settings#security");

    await user.click(selfEditLink);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("creates an Admin invitation link from the primary path and shows a copyable URL and QR", async () => {
    stubFetch({
      addresses: { remote: { host: "kitchen.luna.servers.libreloom.org", url: "https://kitchen.luna.servers.libreloom.org" }, local: [], lan_blocked: false },
      createInviteResponse: { id: "inv9", role: "admin", token: "tok123", path: "/invite/tok123", created_at: 1, expires_at: 86401 },
    });
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole("button", { name: /^Add user$/i }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("radio", { name: "Invitation link" })).toHaveAttribute("aria-checked", "true");
    expect(within(dialog).getByLabelText("Admin vs Member")).toBeTruthy();

    await user.click(within(dialog).getByRole("button", { name: "Role" }));
    await user.click(await screen.findByRole("option", { name: "Admin" }));
    await user.click(within(dialog).getByRole("button", { name: "Create link" }));

    await vi.waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        "/api/v1/users/invites",
        expect.objectContaining({ method: "POST", body: JSON.stringify({ role: "admin" }) }),
      ),
    );

    expect(await within(dialog).findByRole("heading", { name: "Link ready" })).toBeTruthy();
    expect(await within(dialog).findByText("This link works once, from anywhere, and stops working in 24 hours.")).toBeTruthy();
    expect(within(dialog).getByLabelText("Invitation link")).toHaveValue(
      "https://kitchen.luna.servers.libreloom.org/invite/tok123",
    );
    expect(within(dialog).getByLabelText("QR code for invitation link")).toBeTruthy();
    expect(toCanvas).toHaveBeenCalled();
  });

  it("hides the link and QR code until this Luna's addresses are known", async () => {
    stubFetch();
    const baseFetch = window.fetch;
    let releaseAddresses;
    const addressesPending = new Promise((resolve) => { releaseAddresses = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      if (String(url).endsWith("/api/v1/network/addresses")) {
        await addressesPending;
      }
      return baseFetch(url, init);
    }));
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole("button", { name: /^Add user$/i }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Create link" }));

    expect(await within(dialog).findByText("Checking this Luna's address...")).toBeTruthy();
    expect(within(dialog).queryByLabelText("Invitation link")).toBeNull();
    expect(within(dialog).queryByLabelText("QR code for invitation link")).toBeNull();

    releaseAddresses();
    expect(await within(dialog).findByLabelText("Invitation link")).toHaveValue(`${window.location.origin}/invite/abc123`);
    expect(within(dialog).getByLabelText("QR code for invitation link")).toBeTruthy();
  });

  it("says plainly when no address is ready for the invitation link", async () => {
    stubFetch({ addresses: { remote: null, local: [], lan_blocked: true } });
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole("button", { name: /^Add user$/i }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Create link" }));

    expect(await within(dialog).findByText("No address is ready yet, so this link can't be opened until Luna is reachable. Wait a moment and try again.")).toBeTruthy();
    expect(within(dialog).queryByLabelText("Invitation link")).toBeNull();
    expect(within(dialog).queryByLabelText("QR code for invitation link")).toBeNull();
  });

  it("says plainly when the invitation link only works on the home network", async () => {
    stubFetch({ createInviteResponse: { id: "inv9", role: "user", token: "tok456", path: "/invite/tok456", created_at: 1, expires_at: 86401 } });
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole("button", { name: /^Add user$/i }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Create link" }));

    expect(await within(dialog).findByText("This link works once on the home network, and stops working in 24 hours.")).toBeTruthy();
    expect(within(dialog).getByLabelText("Invitation link")).toHaveValue(`${window.location.origin}/invite/tok456`);
  });

  it("shows an inline error when creating an invitation link fails", async () => {
    stubFetch({ createInviteStatus: 500, createInviteResponse: { error: "Luna could not create that link." } });
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole("button", { name: /^Add user$/i }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Create link" }));

    expect(await within(dialog).findByText("Luna could not create that link.")).toBeTruthy();
    expect(within(dialog).queryByRole("heading", { name: "Link ready" })).toBeNull();
  });

  it("lists pending invitations with their role and expiry and cancels one", async () => {
    const now = Math.floor(Date.now() / 1000);
    const invites = [
      { id: "inv1", role: "user", created_at: now - 3600, expires_at: now + 24 * 3600 - 60, inviter_name: "Max" },
      { id: "inv2", role: "admin", created_at: now - 120, expires_at: now + 24 * 3600 - 60, inviter_name: "Max" },
    ];
    const canceledInvites = [];
    stubFetch({ invites, canceledInvites });
    const user = userEvent.setup();
    renderPage();

    const pending = await screen.findByRole("list", { name: "Pending invitations" });
    expect(within(pending).getAllByText("Expires in 24 hours")).toHaveLength(2);
    expect(within(pending).getByText("Member")).toBeTruthy();
    expect(within(pending).getByText("Admin")).toBeTruthy();
    expect(within(pending).getByText(/Invited by/)).toBeTruthy();

    await user.click(within(pending).getByRole("button", { name: "Cancel Member invitation" }));
    await vi.waitFor(() => expect(canceledInvites).toEqual(["inv1"]));
    expect(await screen.findByText("Invitation cancelled.")).toBeTruthy();
    await vi.waitFor(() => expect(screen.queryByRole("button", { name: "Cancel Member invitation" })).toBeNull());
    expect(within(screen.getByRole("list", { name: "Pending invitations" })).getByText("Admin")).toBeTruthy();
  });

  it("hides the pending invitations section when there are none", async () => {
    stubFetch();
    renderPage();

    await screen.findByRole("table");
    expect(screen.queryByText("Pending invitations")).toBeNull();
  });
});

