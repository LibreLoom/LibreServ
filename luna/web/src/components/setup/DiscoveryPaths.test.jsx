import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import DiscoveryPaths from "./DiscoveryPaths";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function stubFetch(addresses) {
  return vi.fn(async (url) => {
    const u = String(url);
    if (u.includes("/api/v1/network/addresses")) return jsonResponse(addresses);
    return jsonResponse({ error: "not found" }, 404);
  });
}

function renderPaths() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <DiscoveryPaths />
    </QueryClientProvider>,
  );
}

describe("DiscoveryPaths", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows the remote address above local addresses when both are open", async () => {
    vi.stubGlobal("fetch", stubFetch({
      remote: { host: "kitchen.luna.servers.libreloom.org", url: "https://kitchen.luna.servers.libreloom.org" },
      local: [
        { host: "luna.local", url: "http://luna.local" },
        { host: "192.168.1.118", url: "http://192.168.1.118" },
      ],
      lan_blocked: false,
    }));
    renderPaths();
    expect(await screen.findByRole("link", { name: "kitchen.luna.servers.libreloom.org" })).toBeTruthy();
    const remoteLink = screen.getByRole("link", { name: "kitchen.luna.servers.libreloom.org" });
    expect(remoteLink.getAttribute("href")).toBe("https://kitchen.luna.servers.libreloom.org");
    expect(remoteLink.getAttribute("target")).toBe("_blank");
    expect(screen.getByText("On your local network:")).toBeTruthy();
    expect(screen.getByRole("link", { name: "luna.local" })).toHaveAttribute("href", "http://luna.local");
    expect(screen.getByRole("link", { name: "192.168.1.118" })).toHaveAttribute("href", "http://192.168.1.118");
    expect(screen.queryByText(/if your phone finds it/i)).toBeNull();
    expect(screen.queryByText(/current address on the screen/i)).toBeNull();
    expect(screen.queryByText(/Stay on your home internet/i)).toBeNull();
    expect(screen.queryByText(/On your home network only/i)).toBeNull();
  });

  it("shows only local addresses when remote access is not configured", async () => {
    vi.stubGlobal("fetch", stubFetch({
      remote: null,
      local: [
        { host: "luna.local", url: "http://luna.local" },
        { host: "192.168.1.20", url: "http://192.168.1.20" },
      ],
      lan_blocked: false,
    }));
    renderPaths();
    expect(await screen.findByRole("link", { name: "192.168.1.20" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "kitchen.luna.servers.libreloom.org" })).toBeNull();
    expect(screen.getByText("On your local network:")).toBeTruthy();
    expect(screen.getByRole("link", { name: "luna.local" })).toHaveAttribute("href", "http://luna.local");
  });

  it("shows only the Connect address while LAN access is blocked", async () => {
    vi.stubGlobal(
      "fetch",
      stubFetch({
        remote: { host: "kitchen.luna.servers.libreloom.org", url: "https://kitchen.luna.servers.libreloom.org" },
        local: [],
        lan_blocked: true,
      }),
    );
    renderPaths();
    expect(await screen.findByRole("link", { name: "kitchen.luna.servers.libreloom.org" })).toBeTruthy();
    expect(screen.queryByText("On your local network:")).toBeNull();
    expect(screen.queryByRole("link", { name: "192.168.1.20" })).toBeNull();
    expect(screen.queryByText(/No way to open Luna/i)).toBeNull();
  });

  it("never renders local addresses while the authoritative answer is pending", async () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    renderPaths();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText("On your local network:")).toBeNull();
    expect(screen.queryByRole("link", { name: "luna.local" })).toBeNull();
    expect(screen.queryByText(/No way to open Luna/i)).toBeNull();
  });

  it("says no way is ready when every address list is empty", async () => {
    vi.stubGlobal("fetch", stubFetch({ remote: null, local: [], lan_blocked: true }));
    renderPaths();
    expect(await screen.findByText(/No way to open Luna is ready right now/i)).toBeTruthy();
  });
});
