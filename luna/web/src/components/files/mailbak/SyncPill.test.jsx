import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import SyncPill from "./SyncPill.jsx";

function renderPill(status) {
  return render(
    <div className="surface-primary">
      <SyncPill status={status} />
    </div>,
  );
}

describe("SyncPill", () => {
  it("puts a problem ahead of everything else", () => {
    renderPill({
      state: "ready",
      running: true,
      problem: { code: "sign_in_refused", message: "The server said no." },
    });
    expect(screen.getByText("Needs attention")).toBeInTheDocument();
    expect(screen.queryByText("Syncing...")).toBeNull();
  });

  it("shows the running sync", () => {
    renderPill({ state: "ready", running: true, counts: { messages: 48212 } });
    expect(screen.getByText("Syncing...")).toBeInTheDocument();
  });

  it("shows when the last sync happened and how much mail there is", () => {
    renderPill({
      state: "ready",
      running: false,
      last_sync_at: Math.floor(Date.now() / 1000) - 240,
      counts: { messages: 48212 },
    });
    expect(screen.getByText("Synced 4 min ago, 48,212 messages")).toBeInTheDocument();
  });

  it("shows a missing sign-in ahead of its problem and a pause", () => {
    const { unmount } = renderPill({
      state: "reconnect",
      problem: { code: "needs_reconnect", message: "This backup needs to sign in again." },
    });
    expect(screen.getByText("Needs sign-in")).toBeInTheDocument();
    expect(screen.queryByText("Needs attention")).toBeNull();
    unmount();
    renderPill({ state: "paused" });
    expect(screen.getByText("Paused")).toBeInTheDocument();
  });
});
