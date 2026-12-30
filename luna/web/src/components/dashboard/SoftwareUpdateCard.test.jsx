import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import SoftwareUpdateCard from "./SoftwareUpdateCard.jsx";

vi.mock("../../hooks/useSoftwareUpdates.jsx", () => ({ useSoftwareUpdates: vi.fn() }));
vi.mock("../../hooks/useUpdateDelay.js", () => ({ useUpdateDelay: vi.fn() }));
vi.mock("../../hooks/useReloadWhenLunaIsBack.js", () => ({ default: vi.fn() }));

import { useSoftwareUpdates } from "../../hooks/useSoftwareUpdates.jsx";
import { useUpdateDelay } from "../../hooks/useUpdateDelay.js";

const BASE = {
  update_available: true,
  latest_version: "1.5.0",
  automatic: true,
};

const SCHEDULE = {
  status: "scheduled", scheduled_for: 1_800_000_000, window_start: 1_800_000_000,
  window_end: 1_800_010_800, scheduled_label: "Wed 30 Dec at 02:00", short_label: "Wed 02:00",
  window_label: "02:00 to 05:00", window_end_label: "05:00", missed_windows: 0, error: null,
};

function setData(data) {
  vi.mocked(useSoftwareUpdates).mockReturnValue(/** @type {any} */ ({
    data, isLoading: false, error: null,
  }));
}

function renderCard() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <ToastProvider>
      <QueryClientProvider client={client}>
        <SoftwareUpdateCard />
      </QueryClientProvider>
    </ToastProvider>,
  );
}

beforeEach(() => {
  vi.mocked(useUpdateDelay).mockReturnValue(/** @type {any} */ ({ mutate: vi.fn(), isPending: false }));
});

describe("SoftwareUpdateCard", () => {
  it("names the planned time and delays one window", async () => {
    const user = userEvent.setup();
    const mutate = vi.fn();
    vi.mocked(useUpdateDelay).mockReturnValue(/** @type {any} */ ({ mutate, isPending: false }));
    setData({ ...BASE, schedule: SCHEDULE });
    renderCard();
    expect(screen.getByText("Version 1.5.0 will install on Wed 30 Dec at 02:00.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /Delay one window/i }));
    expect(mutate).toHaveBeenCalledTimes(1);
  });

  it("keeps a waiting update out of the missed-window state", () => {
    setData({ ...BASE, schedule: { ...SCHEDULE, status: "waiting", missed_windows: 4 } });
    renderCard();
    expect(screen.getByText(/waiting for a quiet moment/i)).toBeTruthy();
    expect(screen.getByText(/start before 05:00/i)).toBeTruthy();
    expect(screen.queryByText(/hasn't found a quiet time/i)).toBeNull();
  });

  it("shows an install in progress without delay or install buttons", () => {
    setData({ ...BASE, applying: true, schedule: { ...SCHEDULE, status: "installing" } });
    renderCard();
    expect(screen.getByText("Installing the update.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Delay one window/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Install now/i })).toBeNull();
  });

  it("leaves failures to Needs you and Settings", () => {
    setData({ ...BASE, schedule: { ...SCHEDULE, status: "failed", error: "offline" } });
    const { container } = renderCard();
    expect(container.querySelector('[aria-label="Software update"]')).toBeNull();
  });
});
