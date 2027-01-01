import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Link, MemoryRouter, useLocation } from "react-router-dom";
import { AuthProvider } from "../context/AuthContext";
import { ThemeProvider } from"@libreloom/ui/context/ThemeContext.jsx";
import SettingsPage from "./SettingsPage";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import { ShortcutsProvider } from "@libreloom/ui/context/ShortcutsContext.jsx";
import { visibleCategories } from "../components/settings/settingsCategories";
import { settingsIndexCategories } from "../components/settings/categoryComponents.js";
import { settingsIndexWrapper } from "../components/settings/useSettingsSearch.jsx";
import * as settingsSearch from "@libreloom/ui/lib/settingsSearch.js";

function stubFetch(role = "admin", connectActive = false, deviceTokenSet = true) {
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const u = String(url);
    if (u.includes("/auth/me")) {
      return new Response(JSON.stringify({ id: "1", username: "max", role }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (u.includes("/auth/status")) {
      return new Response(JSON.stringify({ has_admin: role === "admin", connect_active: connectActive, device_token_set: deviceTokenSet }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (u.includes("/api/v1/setup")) {
      return new Response(JSON.stringify({ name: "Luna", setup_completed: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (u.includes("/system/updates")) {
      return new Response(JSON.stringify({
        current_version: "0.1.0",
        latest_version: "0.1.0",
        update_available: false,
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.includes("/device-tokens")) return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    if (u.includes("/connect/status")) {
      return new Response(JSON.stringify({ enabled: false, connect_active: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (u.endsWith("/api/v1/drives")) return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    if (u.includes("/network/addresses")) {
      return new Response(JSON.stringify({
        remote: null,
        local: [
          { host: "luna.local", url: "http://luna.local" },
          { host: "192.168.1.20", url: "http://192.168.1.20" },
        ],
        lan_blocked: false,
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.includes("/network/status")) {
      return new Response(JSON.stringify({
        ethernet_connected: true,
        wifi_connected: false,
        has_default_route: true,
        ipv4: ["192.168.1.20"],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("{}", { status: 404 });
  }));
}

/** Phone viewport: useIsDesktop reads matchMedia, so no min-width matches. */
function useMobileViewport() {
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
}

function HashProbe() {
  const location = useLocation();
  return <output data-testid="hash">{location.hash}</output>;
}

/** @param {string | { pathname: string, hash?: string, state?: any }} [initialPath] */
function renderPage(initialPath = "/settings", extra = null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const entry = typeof initialPath === "string" ? initialPath : { ...initialPath };
  return render(
    <ToastProvider>
    <ShortcutsProvider>
    <MemoryRouter initialEntries={[entry]}>
      <ThemeProvider>
        <QueryClientProvider client={client}>
          <AuthProvider>
            {extra}
            <SettingsPage />
          </AuthProvider>
        </QueryClientProvider>
      </ThemeProvider>
    </MemoryRouter>
    </ShortcutsProvider>
    </ToastProvider>,
  );
}

describe("SettingsPage", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/settings");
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
    if (typeof globalThis.localStorage === "undefined" || !globalThis.localStorage?.getItem) {
      const store = new Map();
      globalThis.localStorage = {
        getItem: (key) => (store.has(key) ? store.get(key) : null),
        setItem: (key, value) => { store.set(String(key), String(value)); },
        removeItem: (key) => { store.delete(String(key)); },
        clear: () => { store.clear(); },
        get length() { return store.size; },
        key: (index) => [...store.keys()][index] ?? null,
      };
    }
  });

  it("opens straight to the System checks card when a Home warning asks for it", async () => {
    stubFetch("admin");
    renderPage({ pathname: "/settings", hash: "#about", state: { openSystemChecks: true } });
    const heading = await screen.findByRole("heading", { name: "System checks" });
    await waitFor(() => {
      expect(heading.closest('[data-settings-item="card"]')).toHaveClass("ring-accent");
    });
  });

  it("uses a category sidebar and opens Appearance by default", async () => {
    stubFetch("admin");
    renderPage();

    expect(await screen.findByRole("navigation", { name: /Settings categories/i })).toBeTruthy();
    expect(await screen.findByText("max")).toBeTruthy();
    expect(await screen.findByRole("heading", { level: 1, name: "Appearance" })).toBeTruthy();
    expect(screen.getByRole("radio", { name: /System/i })).toBeTruthy();
    expect(screen.getByRole("radio", { name: /^Light$/i })).toBeTruthy();
    expect(screen.getByRole("radio", { name: /^Dark$/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /If you forget your password/i })).toBeNull();
    expect(screen.queryByText(/Plug a USB keyboard into Luna/i )).toBeNull();
    expect(screen.queryByText(/Keep this card somewhere safe/i)).toBeNull();
  });

  it("keeps security and about in their own categories", async () => {
    stubFetch("admin");
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("max");

    await user.click(screen.getByRole("button", { name: /^Security$/i }));
    expect(await screen.findByRole("button", { name: /Sign out of Luna in every browser/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Sign out all apps/i })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Apps and access tokens" })).toBeNull();
    expect(screen.queryByRole("button", { name: /New access token/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Revoke app access/i })).toBeNull();

    await user.click(screen.getByRole("button", { name: /^About$/i }));
    expect(await screen.findByRole("button", { name: /Check for updates/i })).toBeTruthy();
    expect(screen.getByText(/Luna only installs updates when you tell it to/i)).toBeTruthy();
  });

  it("shows one Devices category with downloads, Add a device, and the idle note", async () => {
    stubFetch("admin");
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("max");

    await user.click(screen.getByRole("button", { name: /^Devices$/i }));
    expect(await screen.findByRole("heading", { level: 1, name: "Devices" })).toBeTruthy();
    expect(await screen.findByText("Back up photos and contacts from your phone, and backup & sync files with your computer.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add a device" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign out all apps and devices" })).toBeTruthy();
    expect(screen.getByText("Stops every app and device from working. Each one then needs a new code.")).toBeTruthy();
    expect(screen.getByText("It stays active until you disconnect it, or until 90 days pass without it being used.")).toBeTruthy();
    expect(screen.getByRole("link", { name: /Download the Luna app for Android/i })).toBeTruthy();
    expect(screen.getByRole("link", { name: /Download Luna Desktop/i })).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 2, name: "Mobile app" })).toBeNull();
    expect(screen.queryByRole("heading", { level: 2, name: "Luna Desktop" })).toBeNull();
    expect(screen.queryByText(/Create an access token in Security/i)).toBeNull();
  });

  it("opens Add a device directly from a Devices link with intent", async () => {
    stubFetch("admin");
    renderPage({ pathname: "/settings", hash: "#devices", state: { openAddDevice: true } });
    expect(await screen.findByRole("dialog", { name: "Add a device" })).toBeTruthy();
  });

  it("opens Security from a /settings#security location", async () => {
    stubFetch("admin");
    renderPage("/settings#security");

    expect(await screen.findByRole("heading", { level: 1, name: "Security" })).toBeTruthy();
    expect(await screen.findByRole("button", { name: /Sign out of Luna in every browser/i })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Apps and access tokens" })).toBeNull();
    expect(screen.queryByRole("button", { name: /New access token/i })).toBeNull();
    expect(screen.queryByRole("heading", { level: 1, name: "Devices" })).toBeNull();
  });

  it("returns to the default category when navigation removes the hash", async () => {
    stubFetch("admin");
    renderPage("/settings#security", <Link to="/settings">Settings overview</Link>);
    expect(await screen.findByRole("heading", { level: 1, name: "Security" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("link", { name: "Settings overview" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Appearance" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { level: 1, name: "Security" })).toBeNull();
  });

  it("names the phone category list #home from a bare URL", async () => {
    stubFetch("admin");
    useMobileViewport();
    renderPage("/settings", <HashProbe />);

    expect(await screen.findByRole("heading", { level: 1, name: "Settings" })).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("hash")).toHaveTextContent("#home"));
    expect(screen.queryByRole("button", { name: /^Back$/i })).toBeNull();
  });

  it("returns to #home on Back from a phone category, keeping it selected", async () => {
    stubFetch("admin");
    useMobileViewport();
    const user = userEvent.setup();
    renderPage("/settings#security", <HashProbe />);

    expect(await screen.findByRole("heading", { level: 1, name: "Security" })).toBeTruthy();
    expect(screen.getByTestId("hash")).toHaveTextContent("#security");
    await user.click(screen.getByRole("button", { name: /^Back$/i }));

    await waitFor(() => expect(screen.getByTestId("hash")).toHaveTextContent("#home"));
    expect(screen.queryByRole("button", { name: /^Back$/i })).toBeNull();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Security$/i })).toHaveAttribute("aria-current", "page"));
  });

  it("hides admin-only categories from a member, with Luna Connect and offsite backup merged", async () => {
    stubFetch("user", true);
    renderPage();
    await screen.findByText("max");
    expect(screen.getByText(/You're signed in as a Member\. Some settings are only for an Admin/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Luna Connect$/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Offsite backup$/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /^About$/i })).toBeNull();
  });

  it("does not offer a Local Network category", async () => {
    stubFetch("admin");
    renderPage();
    await screen.findByText("max");
    expect(screen.queryByRole("button", { name: /Local Network/i })).toBeNull();
    expect(screen.getByRole("button", { name: /^About$/i })).toBeTruthy();
  });

  it("hides Luna Connect when no device token is set", async () => {
    stubFetch("admin", false, false);
    renderPage();
    await screen.findByText("max");
    expect(screen.queryByRole("button", { name: /^Luna Connect$/i })).toBeNull();
    expect(screen.getByRole("button", { name: /^About$/i })).toBeTruthy();
  });

  it("still shows Luna Connect when Connect is inactive but a token is set, with offsite backup inside", async () => {
    stubFetch("admin", false);
    renderPage();
    await screen.findByText("max");
    expect(screen.getByRole("button", { name: /^Luna Connect$/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Offsite backup$/i })).toBeNull();
    expect(screen.getByRole("button", { name: /^About$/i })).toBeTruthy();
  });

  describe("search", () => {
    it("keeps one index build running while the query changes", async () => {
      stubFetch("admin");
      const buildIndex = vi.spyOn(settingsSearch, "buildSettingsIndex");
      try {
        renderPage();
        await screen.findByText("max");
        const box = screen.getByRole("searchbox", { name: "Search settings" });
        fireEvent.focus(box);
        fireEvent.change(box, { target: { value: "hap" } });
        fireEvent.change(box, { target: { value: "haptics" } });
        expect(await screen.findByRole("button", { name: /Haptics/ })).toBeInTheDocument();
        expect(buildIndex).toHaveBeenCalledTimes(1);
      } finally {
        buildIndex.mockRestore();
      }
    });

    it("finds settings in categories that are not open, and jumps to them", async () => {
      stubFetch("admin");
      const user = userEvent.setup();
      renderPage();
      await screen.findByText("max");

      await user.click(screen.getByRole("searchbox", { name: "Search settings" }));
      await user.type(screen.getByRole("searchbox", { name: "Search settings" }), "haptics");
      const results = await screen.findByRole("heading", { level: 1, name: "Search results" });
      expect(results).toBeTruthy();
      const hit = await screen.findByRole("button", { name: /Haptics/ });
      expect(hit).toHaveTextContent("Haptics");
      expect(screen.getByRole("button", { name: "Open Appearance settings" })).toBeTruthy();

      // From another category, picking a hit opens its category.
      await user.clear(screen.getByRole("searchbox", { name: "Search settings" }));
      await user.click(screen.getByRole("button", { name: /^Devices$/i }));
      await user.type(screen.getByRole("searchbox", { name: "Search settings" }), "haptics");
      await user.click(await screen.findByRole("button", { name: /Haptics/ }));
      expect(await screen.findByRole("heading", { level: 1, name: "Appearance" })).toBeTruthy();
      expect(screen.queryByRole("heading", { name: "Search results" })).toBeNull();
      const card = await screen.findByRole("heading", { level: 2, name: "Haptics" });
      await waitFor(() => expect(card.closest("[data-settings-item]")).toHaveClass("ring-2"));
    });

    it("finds settings by everyday aliases and groups them by category", async () => {
      stubFetch("admin");
      const user = userEvent.setup();
      renderPage();
      await screen.findByText("max");

      const box = screen.getByRole("searchbox", { name: "Search settings" });
      await user.type(box, "night");
      expect(await screen.findByRole("heading", { level: 1, name: "Search results" })).toBeTruthy();
      expect(await screen.findByRole("button", { name: /Color scheme/ })).toHaveTextContent("Theme");
      expect(screen.getByRole("button", { name: "Open Appearance settings" })).toBeTruthy();
      expect(screen.getByRole("status")).toHaveTextContent(/settings? in 1 category|1 category/);

      // Clicking the category header opens the category without flashing a row.
      await user.click(screen.getByRole("button", { name: "Open Appearance settings" }));
      expect(await screen.findByRole("heading", { level: 1, name: "Appearance" })).toBeTruthy();
      expect(screen.queryByRole("heading", { name: "Search results" })).toBeNull();
      const row = screen.getByText("Color scheme").closest("[data-settings-item]");
      expect(row).not.toHaveClass("ring-2");
    });

    it("finds a category by an everyday alias and lists its settings", async () => {
      stubFetch("admin");
      const user = userEvent.setup();
      renderPage();
      await screen.findByText("max");

      await user.type(screen.getByRole("searchbox", { name: "Search settings" }), "password");
      expect(await screen.findByRole("button", { name: "Open Security settings" })).toBeTruthy();
      expect(screen.getByRole("button", { name: /^Password/ })).toBeTruthy();
    });

    it("says so when nothing matches", async () => {
      stubFetch("admin");
      const user = userEvent.setup();
      renderPage();
      await screen.findByText("max");
      await user.type(screen.getByRole("searchbox", { name: "Search settings" }), "zzzzqq");
      expect(await screen.findByText(/Nothing in Settings matches "zzzzqq"/)).toBeTruthy();
    });

    it("focuses the box on / and hides admin-only settings from members", async () => {
      stubFetch("member");
      const user = userEvent.setup();
      renderPage();
      await screen.findByText("max");
      fireEvent.keyDown(document.body, { key: "/" });
      const box = screen.getByRole("searchbox", { name: "Search settings" });
      expect(box).toHaveFocus();
      await user.type(box, "updates");
      // "About" (updates) is admin-only, so a member has nothing to find.
      expect(await screen.findByText(/Nothing in Settings matches "updates"/)).toBeTruthy();
    });

    it("clears with Escape, then leaves the box", async () => {
      stubFetch("admin");
      const user = userEvent.setup();
      renderPage();
      await screen.findByText("max");
      const box = screen.getByRole("searchbox", { name: "Search settings" });
      await user.type(box, "theme");
      await user.keyboard("{Escape}");
      expect(box).toHaveValue("");
      expect(screen.getByRole("heading", { level: 1, name: "Appearance" })).toBeTruthy();
      await user.keyboard("{Escape}");
      expect(box).not.toHaveFocus();
    });
  });

  // The guard that keeps the search maintenance-free: every category a person can
  // see must render for the indexer and yield real cards, so a new category (or one
  // that starts needing something the indexer doesn't provide) fails here instead of
  // going quietly missing from search.
  it("indexes every category", async () => {
    stubFetch("admin", true);
    const categories = visibleCategories(true, true);
    expect(categories.length).toBeGreaterThan(0);
    const errors = [];
    const index = await settingsSearch.buildSettingsIndex(
      settingsIndexCategories(categories),
      settingsIndexWrapper(new QueryClient()),
      { onError: (id, error) => errors.push(`${id}: ${error}`) },
    );
    expect(errors).toEqual([]);
    for (const c of categories) {
      expect(
        index.filter((h) => h.categoryId === c.id && h.kind === "card").length,
        `${c.label} has no cards in the settings search`,
      ).toBeGreaterThan(0);
    }
  });
});
