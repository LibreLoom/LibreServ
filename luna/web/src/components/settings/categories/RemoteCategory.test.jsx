import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import RemoteCategory from "./RemoteCategory";

let mockRole = "admin";
vi.mock("../../../context/AuthContext", () => ({
  useOptionalAuth: () => ({ user: { id: "1", role: mockRole } }),
}));

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <RemoteCategory />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

function answer(status, addresses = null) {
  const remoteHost = status.connect_active && !status.connect_error
    ? (status.hostname || status.domain || "")
    : "";
  const computed = addresses ?? {
    remote: remoteHost ? { host: remoteHost, url: `https://${remoteHost}` } : null,
    local: [],
    lan_blocked: Boolean(status.connect_active && !status.lan_override),
  };
  vi.stubGlobal("fetch", vi.fn(async (path) => {
    const body = String(path).includes("/network/addresses") ? computed : status;
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }));
}

function fail() {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "boom" }), {
    status: 500,
    headers: { "Content-Type": "application/json" },
  })));
}

describe("RemoteCategory", () => {
  afterEach(() => {
    mockRole = "admin";
    vi.unstubAllGlobals();
  });

  it("does not treat a saved device token as an active Connect binding", async () => {
    answer({ paired: false, connect_active: true, device_token_set: true });
    renderPage();

    expect(await screen.findByText("Not paired")).toBeInTheDocument();
    expect(screen.getByText(/Pair this Luna in Luna Connect with its device token/)).toBeInTheDocument();
    expect(screen.getByText(/disconnect it there first/)).toBeInTheDocument();
    expect(screen.getByText("No public address yet")).toBeInTheDocument();
    expect(screen.queryByDisplayValue(/^https:/)).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Open Luna Connect/i })).toHaveAttribute(
      "href",
      "https://connect.luna.libreloom.org",
    );
  });

  it("sends an Admin to the device token when none is saved", async () => {
    answer({ state: "unbound", paired: false, connect_active: false, device_token_set: false });
    renderPage();

    expect(await screen.findByText(/Set the device token in/)).toBeInTheDocument();
    expect(screen.getByText("Advanced")).toBeInTheDocument();
    expect(screen.getAllByText("Device token").length).toBeGreaterThan(0);
    expect(screen.getByRole("link", { name: /Open Device token/i })).toHaveAttribute(
      "href",
      "/settings#about",
    );
    expect(screen.queryByRole("link", { name: /Open Luna Connect/i })).not.toBeInTheDocument();
  });

  it("titles the first card by what it holds, under the Luna Connect page title", async () => {
    answer({ state: "unbound", paired: false, connect_active: false, device_token_set: false });
    renderPage();

    expect(await screen.findByRole("heading", { name: "Pairing and address" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Luna Connect" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "What a Luna address is" })).toBeInTheDocument();
  });

  it("waits while Luna Connect finishes pairing", async () => {
    answer({ state: "pairing", paired: false, connect_active: false, device_token_set: true });
    renderPage();

    expect(await screen.findByText("Luna Connect is waiting for Luna to finish pairing.")).toBeInTheDocument();
    expect(screen.getByText("Pairing")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Open Luna Connect/i })).toBeInTheDocument();
  });

  it("offers a retry when the pairing state can't load", async () => {
    fail();
    renderPage();

    expect(await screen.findByText("Luna couldn't load the pairing state.")).toBeInTheDocument();
    expect(screen.getByText("Couldn't check")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(screen.queryByText("No public address yet")).toBeNull();
  });

  it("shows a copyable address and Manage CTA for a bound Luna", async () => {
    answer({
      state: "bound",
      paired: true,
      connect_active: true,
      hostname: "photos.luna.servers.libreloom.org",
      domain: "photos.luna.servers.libreloom.org",
      tunnel_active: true,
    });
    renderPage();

    expect(await screen.findByDisplayValue("photos.luna.servers.libreloom.org")).toBeTruthy();
    expect(screen.getByText("Connected")).toBeTruthy();
    expect(screen.getByRole("link", { name: /Manage on Luna Connect/i })).toHaveAttribute(
      "href",
      "https://connect.luna.libreloom.org",
    );
  });

  it("keeps the address visible and warns when the secure tunnel is down", async () => {
    answer({
      paired: true,
      connect_active: true,
      hostname: "photos.luna.servers.libreloom.org",
      tunnel_active: false,
      tunnel_error: "Remote access is set up, but it is not running yet. Luna will keep trying.",
    });
    renderPage();

    expect(await screen.findByDisplayValue("photos.luna.servers.libreloom.org")).toBeTruthy();
    expect(screen.getByText(/Remote access is set up, but it is not running yet/)).toBeTruthy();
  });

  it("does not show Connected for a saved bound state without a working credential", async () => {
    answer({
      state: "bound",
      paired: true,
      connect_active: false,
      hostname: "photos.luna.servers.libreloom.org",
      connect_error: "Luna Connect no longer accepts this Luna's connection.",
    });
    renderPage();

    expect(await screen.findByText("Not paired")).toBeInTheDocument();
    expect(screen.queryByText("Connected")).not.toBeInTheDocument();
    expect(screen.getByText("Luna Connect no longer accepts this Luna's connection.")).toBeInTheDocument();
  });

  it("draws a settings path in a Connect error with PathTrail", async () => {
    answer({
      paired: false,
      connect_active: false,
      device_token_set: false,
      connect_error:
        "This Luna's device token is not valid. Enter the device token from the quick-start guide in Settings -> About -> Advanced -> Device token.",
    });
    const { container } = renderPage();

    expect(await screen.findByText(/This Luna's device token is not valid/)).toBeInTheDocument();
    expect(container.querySelector('[data-slot="path-trail"]')).toBeInTheDocument();
    expect(container.textContent).not.toContain("->");
  });

  it("shows Connect errors without sending Members to an Admin-only settings page", async () => {
    mockRole = "member";
    answer({ paired: false, connect_active: false, connect_error: "Luna Connect needs attention." });
    renderPage();

    expect(await screen.findByText("Luna Connect needs attention.")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Change device token/i })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Open Luna Connect/i })).toBeInTheDocument();
  });

  it("sends an Admin from a Connect error to the device token", async () => {
    answer({ paired: false, connect_active: false, connect_error: "Luna Connect needs attention." });
    renderPage();

    expect(await screen.findByText("Luna Connect needs attention.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Open Device token/i })).toHaveAttribute("href", "/settings#about");
  });

  it("offers to change the device token when a saved token hits a Connect error", async () => {
    answer({
      paired: false,
      connect_active: false,
      device_token_set: true,
      connect_error: "Luna Connect needs attention.",
    });
    renderPage();

    expect(await screen.findByText("Luna Connect needs attention.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Change device token/i })).toHaveAttribute(
      "href",
      "/settings#about",
    );
    expect(screen.queryByRole("link", { name: /Open Device token/i })).not.toBeInTheDocument();
  });

  it("sends a revoked Luna to the Luna Connect website even when Connect also sends an error", async () => {
    answer({
      state: "revoked",
      paired: false,
      connect_active: false,
      connect_error: "Luna Connect no longer accepts this Luna's connection.",
    });
    renderPage();

    expect(await screen.findByText(/Reconnect this Luna on the/)).toBeInTheDocument();
    expect(screen.queryByText("Luna Connect no longer accepts this Luna's connection.")).toBeNull();
    expect(screen.queryByRole("link", { name: /Open Device token/i })).toBeNull();
    expect(screen.getByRole("link", { name: "Luna Connect website" })).toHaveAttribute(
      "href",
      "https://connect.luna.libreloom.org",
    );
    expect(screen.getByRole("link", { name: /Open Luna Connect/i })).toHaveAttribute(
      "href",
      "https://connect.luna.libreloom.org",
    );
  });

  it("shows where the device token lives for an unpaired Admin", async () => {
    answer({ state: "unbound", paired: false, connect_active: false, device_token_set: true });
    renderPage();

    expect(await screen.findByText("Device token")).toBeInTheDocument();
    expect(screen.getByText("Advanced")).toBeInTheDocument();
  });
});
