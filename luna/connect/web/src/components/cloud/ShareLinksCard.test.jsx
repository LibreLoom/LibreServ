import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ShareLinksCard } from "./ShareLinksCard.jsx";
import { createShareLink, listShareLinks, revokeShareLink } from "../../lib/shareLinks.js";

vi.mock("../../lib/shareLinks.js", async (importOriginal) => ({
  ...(await importOriginal()),
  createShareLink: vi.fn(),
  listShareLinks: vi.fn(),
  revokeShareLink: vi.fn(),
}));

const TOKEN = "b".repeat(43);
const NOW = 1_800_000_000;

function link(overrides) {
  return { id: "s1", luna_id: "l1", created_at: NOW, expires_at: NOW + 7 * 86400, last_opened_at: null, ...overrides };
}

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
  });
});

describe("ShareLinksCard", () => {
  it("shows the make-link control when the Luna has no link", async () => {
    listShareLinks.mockResolvedValue([]);
    render(<ShareLinksCard lunaId="l1" />);
    expect(await screen.findByRole("button", { name: "Make a link" })).toBeTruthy();
    expect(screen.getByText("Share backups")).toBeTruthy();
  });

  it("creates a link and shows the URL once", async () => {
    listShareLinks.mockResolvedValue([]);
    createShareLink.mockResolvedValue({ id: "s1", token: TOKEN, expires_at: NOW + 7 * 86400 });
    render(<ShareLinksCard lunaId="l1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Make a link" }));
    expect(await screen.findByDisplayValue(new RegExp(`#${TOKEN}$`))).toBeTruthy();
    expect(createShareLink).toHaveBeenCalledWith("l1");
    expect(screen.getByText(/shown only once/i)).toBeTruthy();
  });

  it("copies the link and Done hides it", async () => {
    listShareLinks.mockResolvedValue([]);
    createShareLink.mockResolvedValue({ id: "s1", token: TOKEN, expires_at: NOW + 7 * 86400 });
    render(<ShareLinksCard lunaId="l1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Make a link" }));
    fireEvent.click(await screen.findByRole("button", { name: "Copy link" }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(expect.stringContaining(`#${TOKEN}`));
    expect(await screen.findByRole("button", { name: "Copied" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByDisplayValue(new RegExp(TOKEN))).toBeNull();
  });

  it("shows the active link, its expiry and last open time", async () => {
    listShareLinks.mockResolvedValue([link({ last_opened_at: NOW })]);
    render(<ShareLinksCard lunaId="l1" />);
    expect(await screen.findByText("Share link")).toBeTruthy();
    expect(screen.getByText(/Turns off/)).toBeTruthy();
    expect(screen.getByText(/Last opened/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Make a new link" })).toBeTruthy();
    expect(screen.getByText(/turns off the old one/i)).toBeTruthy();
  });

  it("Turn off asks first, then calls revoke and reloads the list", async () => {
    listShareLinks.mockResolvedValueOnce([link()]).mockResolvedValueOnce([]);
    revokeShareLink.mockResolvedValue({});
    render(<ShareLinksCard lunaId="l1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Turn off" }));
    expect(screen.getByText(/Anyone using it loses access now/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Turn off link" }));
    await waitFor(() => expect(revokeShareLink).toHaveBeenCalledWith("s1"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Make a link" })).toBeTruthy());
  });

  it("clears a link that was already off elsewhere", async () => {
    listShareLinks.mockResolvedValueOnce([link()]).mockResolvedValueOnce([]);
    revokeShareLink.mockRejectedValue(Object.assign(new Error("That link is already off."), { status: 404 }));
    render(<ShareLinksCard lunaId="l1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Turn off" }));
    fireEvent.click(screen.getByRole("button", { name: "Turn off link" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Make a link" })).toBeTruthy());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("hides links that belong to another Luna", async () => {
    listShareLinks.mockResolvedValue([link({ id: "other", luna_id: "l2" })]);
    render(<ShareLinksCard lunaId="l1" />);
    expect(await screen.findByRole("button", { name: "Make a link" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Turn off" })).toBeNull();
  });

  it("shows a load error inline", async () => {
    listShareLinks.mockRejectedValue(new Error("Could not load your links."));
    render(<ShareLinksCard lunaId="l1" />);
    expect((await screen.findByRole("alert")).textContent).toBe("Could not load your links.");
  });
});
