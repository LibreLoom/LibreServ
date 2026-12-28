import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DESKTOP_APP_DOWNLOAD_URL, MOBILE_APP_DOWNLOAD_URL } from "../../lib/appDownloads.js";
import DevicesCard, { DEVICES_CARD_DISMISS_KEY } from "./DevicesCard.jsx";

const getJson = vi.fn();
vi.mock("../../lib/api.js", () => ({ getJson: (...args) => getJson(...args) }));

function renderCard() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <DevicesCard />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("DevicesCard", () => {
  beforeEach(() => {
    localStorage.clear();
    getJson.mockReset();
  });

  it("offers both downloads and Add a device when the person has no devices", async () => {
    getJson.mockResolvedValue([]);
    renderCard();
    expect(await screen.findByRole("link", { name: "Download for Android" })).toHaveAttribute("href", MOBILE_APP_DOWNLOAD_URL);
    expect(screen.getByRole("link", { name: "Download Luna Desktop" })).toHaveAttribute("href", DESKTOP_APP_DOWNLOAD_URL);
    expect(screen.getByRole("link", { name: "Add a device" })).toHaveAttribute("href", "/settings#devices");
    expect(document.querySelector('[data-slot="path-trail"]')).toHaveTextContent("SettingsDevices");
  });

  it("stays away once a device exists", async () => {
    getJson.mockResolvedValue([{ id: "1", name: "Phone", connecting: false, needs_reconnect: false }]);
    const { container } = renderCard();
    await waitFor(() => expect(getJson).toHaveBeenCalled());
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it("remembers Not now", async () => {
    getJson.mockResolvedValue([]);
    const { container } = renderCard();
    await userEvent.click(await screen.findByRole("button", { name: "Not now" }));
    // It folds away first, then leaves the page.
    await waitFor(() => expect(container).toBeEmptyDOMElement());
    expect(localStorage.getItem(DEVICES_CARD_DISMISS_KEY)).toBe("1");
  });
});
