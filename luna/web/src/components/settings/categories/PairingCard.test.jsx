import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import Toaster from "@libreloom/ui/components/common/Toaster.jsx";
import PairingCard from "./PairingCard.jsx";

let mockRole = "admin";
vi.mock("../../../context/AuthContext", () => ({
  useOptionalAuth: () => ({ user: { id: "1", role: mockRole } }),
}));

const BASE_STATUS = {
  state: "unbound",
  paired: false,
  connect_active: false,
  device_token_set: true,
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function stubApi(status = BASE_STATUS) {
  const fetchMock = vi.fn(async (url) => {
    if (String(url) === "/api/v1/connect/status") return json(status);
    return json({}, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function renderCard() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <ToastProvider>
      <MemoryRouter>
        <QueryClientProvider client={client}>
          <PairingCard />
        </QueryClientProvider>
      </MemoryRouter>
      <Toaster />
    </ToastProvider>,
  );
}

describe("PairingCard", () => {
  beforeEach(() => {
    mockRole = "admin";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("points to Open Luna Connect when the device token is set", async () => {
    stubApi();
    renderCard();

    expect(await screen.findByText("Not paired")).toBeInTheDocument();
    expect(
      screen.getByText("If your Luna Connect account still lists this Luna, disconnect it there first. Then enter the device token."),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Open Luna Connect/i })).toHaveAttribute(
      "href",
      "https://connect.luna.libreloom.org",
    );
    expect(screen.queryByRole("button", { name: /token/i })).not.toBeInTheDocument();
  });

  it("sends an Admin to Settings, About, Advanced when no device token is set", async () => {
    stubApi({ ...BASE_STATUS, device_token_set: false });
    renderCard();

    expect(await screen.findByText(/Set the device token in/)).toBeInTheDocument();
    expect(screen.getByText("Advanced", { selector: "[data-slot='path-trail'] span" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Open Device token/i })).toHaveAttribute("href", "/settings#about");
    expect(screen.queryByRole("link", { name: /Open Luna Connect/i })).not.toBeInTheDocument();
  });

  it("offers no disconnect action for a paired Luna", async () => {
    const fetchMock = stubApi({ ...BASE_STATUS, state: "bound", paired: true, connect_active: true });
    renderCard();

    expect(await screen.findByText("Paired")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /disconnect/i })).not.toBeInTheDocument();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  });

  it("does not call a saved bound state paired without a working credential", async () => {
    stubApi({ ...BASE_STATUS, state: "bound", paired: true, connect_active: false, connect_error: "Luna Connect no longer accepts this Luna's connection." });
    renderCard();

    expect(await screen.findByText("Not paired")).toBeInTheDocument();
    expect(screen.queryByText("Paired")).not.toBeInTheDocument();
    expect(screen.getByText("Luna Connect no longer accepts this Luna's connection.")).toBeInTheDocument();
  });

  it("shows revoked guidance pointing to the Luna Connect website", async () => {
    stubApi({ ...BASE_STATUS, state: "revoked", paired: false, connect_active: false });
    renderCard();

    expect(await screen.findByText("Reconnect required")).toBeInTheDocument();
    expect(screen.getByText(/Reconnect this Luna on the/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Luna Connect website" })).toHaveAttribute(
      "href",
      "https://connect.luna.libreloom.org",
    );
    expect(screen.queryByRole("button", { name: /disconnect/i })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Open Device token/ })).toHaveAttribute("href", "/settings#about");
  });

  it("shows a Member no Admin actions", async () => {
    mockRole = "member";
    const fetchMock = stubApi();
    renderCard();
    expect(await screen.findByText("An Admin can pair this Luna from Luna Connect.")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Open/ })).not.toBeInTheDocument();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  });
});
