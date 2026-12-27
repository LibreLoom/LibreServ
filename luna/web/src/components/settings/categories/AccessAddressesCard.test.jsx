import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import AccessAddressesCard from "./AccessAddressesCard";

function stubFetch(addresses) {
  return vi.fn(async (path) => {
    if (String(path).includes("/network/addresses")) {
      return new Response(JSON.stringify(addresses), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("{}", { status: 404 });
  });
}

function renderCard(fetchImpl) {
  vi.stubGlobal("fetch", fetchImpl);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <AccessAddressesCard />
    </QueryClientProvider>,
  );
}

describe("AccessAddressesCard", () => {
  it("shows public and local network addresses when both are open", async () => {
    renderCard(
      stubFetch({
        remote: { host: "kitchen.luna.servers.libreloom.org", url: "https://kitchen.luna.servers.libreloom.org" },
        local: [
          { host: "luna.local", url: "http://luna.local" },
          { host: "192.168.1.20", url: "http://192.168.1.20" },
        ],
        lan_blocked: false,
      }),
    );

    expect(
      await screen.findByDisplayValue("https://kitchen.luna.servers.libreloom.org"),
    ).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Everywhere" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "On your local network" })).toBeTruthy();
    expect(screen.getByDisplayValue("http://luna.local")).toBeTruthy();
    expect(await screen.findByDisplayValue("http://192.168.1.20")).toBeTruthy();
  });

  it("omits Everywhere when there is no public address", async () => {
    renderCard(stubFetch({
      remote: null,
      local: [
        { host: "luna.local", url: "http://luna.local" },
        { host: "192.168.1.20", url: "http://192.168.1.20" },
      ],
      lan_blocked: false,
    }));

    expect(await screen.findByDisplayValue("http://luna.local")).toBeTruthy();
    expect(await screen.findByDisplayValue("http://192.168.1.20")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Everywhere" })).toBeNull();
    expect(screen.queryByText(/None yet/i)).toBeNull();
    expect(screen.getByRole("heading", { name: "On your local network" })).toBeTruthy();
  });

  it("explains why local addresses are hidden while Connect is linked", async () => {
    renderCard(stubFetch({
      remote: { host: "kitchen.luna.servers.libreloom.org", url: "https://kitchen.luna.servers.libreloom.org" },
      local: [],
      lan_blocked: true,
    }));

    expect(
      await screen.findByDisplayValue("https://kitchen.luna.servers.libreloom.org"),
    ).toBeTruthy();
    expect(screen.queryByDisplayValue("http://luna.local")).toBeNull();
    expect(screen.getByRole("heading", { name: "On your local network" })).toBeTruthy();
    expect(screen.getByText(/Local access is off while Luna Connect is linked/)).toBeTruthy();
  });

  it("defines what a Luna address is", async () => {
    renderCard(stubFetch({
      remote: { host: "kitchen.luna.servers.libreloom.org", url: "https://kitchen.luna.servers.libreloom.org" },
      local: [],
      lan_blocked: false,
    }));

    await screen.findByDisplayValue("https://kitchen.luna.servers.libreloom.org");
    expect(screen.getByRole("button", { name: "What a Luna address is" })).toBeTruthy();
  });

  it("omits the LAN section when no local address is available", async () => {
    renderCard(
      stubFetch({
        remote: null,
        local: [],
        lan_blocked: false,
      }),
    );

    expect(await screen.findByText(/No way to open Luna is ready right now/i)).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "On your local network" })).toBeNull();
    expect(screen.queryByText(/Waiting for an address/i)).toBeNull();
    expect(screen.queryByText(/Not plugged in/i)).toBeNull();
    expect(screen.queryByDisplayValue(/^http:\/\/\d/)).toBeNull();
  });

  it("never renders local addresses before the answer arrives", async () => {
    renderCard(vi.fn(() => new Promise(() => {})));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByDisplayValue("http://luna.local")).toBeNull();
    expect(screen.queryByRole("heading", { name: "On your local network" })).toBeNull();
  });
});
