import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import TopStrip from "./TopStrip.jsx";

const STATUS = {
  state: "ready",
  last_sync_at: 1764400000,
  running: false,
  counts: { messages: 48212 },
  problem: null,
};

function renderStrip(props = {}) {
  return render(
    <div className="surface-primary">
      <TopStrip status={STATUS} onSearch={vi.fn()} onSettings={vi.fn()} {...props} />
    </div>,
  );
}

describe("TopStrip", () => {
  it("shows the search field, the sync pill and the gear", () => {
    renderStrip();

    expect(screen.getByRole("textbox", { name: "Search all mail" })).toBeInTheDocument();
    expect(screen.getByText(/Synced/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Settings" })).toBeInTheDocument();
  });

  it("sends the typed text once after a short pause", async () => {
    const onSearch = vi.fn();
    renderStrip({ onSearch });

    expect(onSearch).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("textbox", { name: "Search all mail" }), {
      target: { value: "kitchen quote" },
    });

    await waitFor(() => expect(onSearch).toHaveBeenCalledWith("kitchen quote"));
    expect(onSearch).toHaveBeenCalledTimes(1);
  });

  it("opens Settings from the gear", () => {
    const onSettings = vi.fn();
    renderStrip({ onSettings });

    fireEvent.click(screen.getByRole("button", { name: "Settings" }));

    expect(onSettings).toHaveBeenCalledTimes(1);
  });
});
