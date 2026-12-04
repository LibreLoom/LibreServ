import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import SharePage from "./SharePage.jsx";
import { getShareInfo } from "../lib/cloudSource.js";
import { unlockBackups } from "../lib/cloudUnlock.js";

vi.mock("../lib/cloudSource.js", async (importOriginal) => ({
  ...(await importOriginal()),
  getShareInfo: vi.fn(),
  shareSource: vi.fn(() => ({ lunaId: "l1", listRecords: vi.fn(), getPack: vi.fn() })),
}));

vi.mock("../lib/cloudUnlock.js", async (importOriginal) => ({
  ...(await importOriginal()),
  unlockBackups: vi.fn(),
}));

const TOKEN = "c".repeat(43);
const NOW = 1_800_000_000;
const OWNER_ID = "owner-1";

function setHash(value) {
  window.history.replaceState(null, "", `/share${value}`);
}

function info(overrides = {}) {
  return {
    luna_id: "l1",
    luna_name: "Home",
    sent_by: "max@example.com",
    expires_at: NOW + 7 * 86400,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  setHash(`#${TOKEN}`);
});

afterEach(() => {
  setHash("");
});

describe("SharePage", () => {
  it("shows the incomplete-link sentence when the token is missing", () => {
    setHash("#short");
    render(<SharePage />);
    expect(screen.getByRole("alert").textContent).toBe(
      "This link is not complete. Ask the person who sent it to copy the whole link again.",
    );
    expect(getShareInfo).not.toHaveBeenCalled();
  });

  it("shows the server message when the link is gone", async () => {
    getShareInfo.mockRejectedValue(
      Object.assign(new Error("This link has expired or was turned off."), { status: 404 }),
    );
    render(<SharePage />);
    expect((await screen.findByRole("alert")).textContent).toBe("This link has expired or was turned off.");
  });

  it("shows the info line and the approved phrase sentence", async () => {
    getShareInfo.mockResolvedValue(info());
    render(<SharePage />);
    expect(await screen.findByText(/max@example.com shared backups from Home/)).toBeTruthy();
    expect(
      screen.getByText("Type your recovery phrase. It opens the backups you have access to, and your own private backups."),
    ).toBeTruthy();
    expect(screen.getByText(/connect\.luna\.libreloom\.org/)).toBeTruthy();
  });

  it("shows everything the phrase opens, including private backups, after unlock", async () => {
    getShareInfo.mockResolvedValue(info());
    unlockBackups.mockResolvedValue({
      userIds: [OWNER_ID],
      backups: [
        { protectionId: "p1", name: "Photos", startedBy: OWNER_ID, startedByName: "Alex", versions: [{ createdAt: NOW }] },
        {
          protectionId: "p2",
          name: "Private photos",
          startedBy: OWNER_ID,
          startedByName: "Alex",
          versions: [{ createdAt: NOW }],
          private: {},
        },
      ],
    });
    render(<SharePage />);
    fireEvent.change(await screen.findByLabelText("Recovery phrase"), { target: { value: "one two three" } });
    fireEvent.click(screen.getByRole("button", { name: "Unlock backups" }));
    expect(await screen.findByText("Viewing shared backups.")).toBeTruthy();
    expect(unlockBackups).toHaveBeenCalledWith(expect.anything(), "one two three", { requireLatest: true });
    expect(screen.getByRole("region", { name: "Private backups" })).toBeTruthy();
  });

  it("Lock goes back to the phrase prompt", async () => {
    getShareInfo.mockResolvedValue(info());
    unlockBackups.mockResolvedValue({ userIds: [OWNER_ID], backups: [] });
    render(<SharePage />);
    fireEvent.change(await screen.findByLabelText("Recovery phrase"), { target: { value: "one two three" } });
    fireEvent.click(screen.getByRole("button", { name: "Unlock backups" }));
    expect(await screen.findByText("Viewing shared backups.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Lock" }));
    expect(await screen.findByLabelText("Recovery phrase")).toBeTruthy();
  });
});
