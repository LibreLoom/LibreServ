import { describe, expect, it, beforeEach, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { BackupIdentityGroup } from "./BackupIdentityGroup.jsx";
import { formatWhen } from "../lib/offsiteTree.js";
import { startStepUp } from "../lib/stepUp.js";

vi.mock("../lib/stepUp.js", () => ({
  startStepUp: vi.fn(),
}));

const CURRENT = {
  luna_id: "l1",
  name: "Home",
  linked: true,
  before_reset: false,
  unlinked_at: 0,
  size: 3_400_000_000,
  last_backup_at: 1700000000,
};

const UNLINKED_AT = 1700100000;

function renderGroup(luna, { forceOpen = false, onDelete, stepUp = { steppedUp: true, refresh: vi.fn() } } = {}) {
  return render(
    <BackupIdentityGroup luna={luna} forceOpen={forceOpen} onDelete={onDelete} stepUp={stepUp}>
      <p>Files for this Luna</p>
    </BackupIdentityGroup>,
  );
}

const DELETE_WARNING =
  "This deletes every backup for Home, including their share links. It cannot be undone.";

describe("BackupIdentityGroup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
  });

  it("shows the name, status, stored size and last backup on the header", () => {
    renderGroup(CURRENT);
    const group = screen.getByTestId("backup-group-l1");
    expect(within(group).getByText("Home")).toBeTruthy();
    const status = within(group).getByText("Current");
    expect(status.className).toMatch(/bg-success\/20/);
    expect(within(group).getByText("Stored")).toBeTruthy();
    expect(within(group).getByText("3.4 GB")).toBeTruthy();
    expect(within(group).getByText("Last backup")).toBeTruthy();
    expect(within(group).getByText(formatWhen(1700000000))).toBeTruthy();
  });

  it("leaves out the last backup line when there was never one", () => {
    renderGroup({ ...CURRENT, last_backup_at: 0 });
    const group = screen.getByTestId("backup-group-l1");
    expect(within(group).queryByText("Last backup")).toBeNull();
  });

  it("opens a current identity by default", () => {
    renderGroup(CURRENT);
    const group = screen.getByTestId("backup-group-l1");
    expect(within(group).getByText("Files for this Luna")).toBeTruthy();
    expect(within(group).getByRole("button", { name: /Home/ }).getAttribute("aria-expanded")).toBe("true");
  });

  it("keeps an earlier setup's identity closed until it is opened", () => {
    renderGroup({ ...CURRENT, luna_id: "l0", before_reset: true });
    const group = screen.getByTestId("backup-group-l0");
    const status = within(group).getByText("Earlier setup");
    expect(status.className).toMatch(/bg-warning\/20/);
    expect(within(group).queryByText("Files for this Luna")).toBeNull();
    expect(within(group).queryByText(/earlier setup of this Luna/)).toBeNull();
    const toggle = within(group).getByRole("button", { name: /Home/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(within(group).getByText("Files for this Luna")).toBeTruthy();
    expect(within(group).getByText("These backups are from an earlier setup of this Luna.")).toBeTruthy();
  });

  it("remembers an opened earlier setup's identity for the browser session", () => {
    const first = renderGroup({ ...CURRENT, luna_id: "l0", before_reset: true });
    fireEvent.click(within(screen.getByTestId("backup-group-l0")).getByRole("button", { name: /Home/ }));
    first.unmount();

    renderGroup({ ...CURRENT, luna_id: "l0", before_reset: true });
    const group = screen.getByTestId("backup-group-l0");
    expect(within(group).getByRole("button", { name: /Home/ }).getAttribute("aria-expanded")).toBe("true");
    expect(within(group).getByText("Files for this Luna")).toBeTruthy();
  });

  it("shows the unlinked note without opening the group", () => {
    renderGroup({ ...CURRENT, linked: false });
    const group = screen.getByTestId("backup-group-l1");
    const toggle = within(group).getByRole("button", { name: /Home/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    const status = within(group).getByText("Disconnected");
    expect(status.className).toContain("border-border");
    expect(within(group).getByText(/no longer linked/)).toBeTruthy();
    fireEvent.click(toggle);
    expect(within(group).getByText(/no longer linked/)).toBeTruthy();
  });

  it("shows when an unlinked identity was unlinked", () => {
    renderGroup({ ...CURRENT, linked: false, unlinked_at: UNLINKED_AT });
    const group = screen.getByTestId("backup-group-l1");
    expect(within(group).getAllByText("Disconnected")).toHaveLength(2);
    expect(within(group).getByText(formatWhen(UNLINKED_AT))).toBeTruthy();
  });

  it("leaves out an unlink date for a linked identity", () => {
    renderGroup({ ...CURRENT, unlinked_at: UNLINKED_AT });
    const group = screen.getByTestId("backup-group-l1");
    expect(within(group).queryByText(formatWhen(UNLINKED_AT))).toBeNull();
  });

  it("opens for a link without overwriting the stored choice", () => {
    sessionStorage.setItem("luna-connect.backup-group.l1", "closed");
    renderGroup({ ...CURRENT, linked: false }, { forceOpen: true });
    const group = screen.getByTestId("backup-group-l1");
    expect(within(group).getByRole("button", { name: /Home/ }).getAttribute("aria-expanded")).toBe("true");
    expect(within(group).getByText("Files for this Luna")).toBeTruthy();
    // The stored choice still governs a visit that has no link.
    expect(sessionStorage.getItem("luna-connect.backup-group.l1")).toBe("closed");
  });

  it("opens when a link arrives without remounting the group", () => {
    sessionStorage.setItem("luna-connect.backup-group.l1", "closed");
    const { rerender } = renderGroup({ ...CURRENT, linked: false });
    expect(
      within(screen.getByTestId("backup-group-l1")).getByRole("button", { name: /Home/ }).getAttribute("aria-expanded"),
    ).toBe("false");

    rerender(
      <BackupIdentityGroup luna={{ ...CURRENT, linked: false }} forceOpen>
        <p>Files for this Luna</p>
      </BackupIdentityGroup>,
    );

    const group = screen.getByTestId("backup-group-l1");
    expect(within(group).getByRole("button", { name: /Home/ }).getAttribute("aria-expanded")).toBe("true");
    expect(within(group).getByText("Files for this Luna")).toBeTruthy();
    expect(sessionStorage.getItem("luna-connect.backup-group.l1")).toBe("closed");
  });

  it("offers no delete action on the current identity", () => {
    renderGroup(CURRENT, { onDelete: vi.fn() });
    const group = screen.getByTestId("backup-group-l1");
    expect(within(group).queryByRole("button", { name: "Delete these backups" })).toBeNull();
  });

  it("offers delete at the end of a before-reset identity's body", () => {
    renderGroup(
      { ...CURRENT, luna_id: "l0", before_reset: true },
      { forceOpen: true, onDelete: vi.fn() },
    );
    const group = screen.getByTestId("backup-group-l0");
    const action = within(group).getByRole("button", { name: "Delete these backups" });
    const files = within(group).getByText("Files for this Luna");
    expect(files.compareDocumentPosition(action) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("offers delete on an unlinked identity", () => {
    renderGroup({ ...CURRENT, linked: false }, { forceOpen: true, onDelete: vi.fn() });
    const group = screen.getByTestId("backup-group-l1");
    expect(within(group).getByRole("button", { name: "Delete these backups" })).toBeTruthy();
  });

  it("opens an inline confirmation that asks for email confirmation when this browser is not confirmed", () => {
    renderGroup(
      { ...CURRENT, linked: false },
      { forceOpen: true, onDelete: vi.fn(), stepUp: { steppedUp: false, refresh: vi.fn() } },
    );
    const group = screen.getByTestId("backup-group-l1");
    fireEvent.click(within(group).getByRole("button", { name: "Delete these backups" }));
    expect(within(group).getByText(DELETE_WARNING)).toBeTruthy();
    expect(within(group).queryByLabelText(/password/i)).toBeNull();
    expect(within(group).getByText(/We'll email a link to confirm this browser/)).toBeTruthy();
    expect(within(group).getByRole("button", { name: "Send confirmation email" })).toBeTruthy();
    expect(within(group).getByRole("button", { name: "Cancel" })).toBeTruthy();
    // The confirmation sits outside the unlock flow, after the group's own content.
    const files = within(group).getByText("Files for this Luna");
    const form = within(group).getByTestId("backup-delete-form");
    expect(files.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("names the confirmation with a heading", () => {
    renderGroup({ ...CURRENT, linked: false }, { forceOpen: true, onDelete: vi.fn() });
    const group = screen.getByTestId("backup-group-l1");
    fireEvent.click(within(group).getByRole("button", { name: "Delete these backups" }));
    const form = within(group).getByTestId("backup-delete-form");
    const heading = within(group).getByRole("heading", { name: "Delete these backups?" });
    expect(heading.id).toBeTruthy();
    expect(form.getAttribute("aria-labelledby")).toBe(heading.id);
    expect(within(group).getByText(DELETE_WARNING).id).toBeTruthy();
  });

  it("does not delete before this browser is confirmed by email", async () => {
    startStepUp.mockResolvedValue({ sent: true, email: "o***@example.com" });
    const onDelete = vi.fn();
    renderGroup(
      { ...CURRENT, linked: false },
      { forceOpen: true, onDelete, stepUp: { steppedUp: false, refresh: vi.fn() } },
    );
    const group = screen.getByTestId("backup-group-l1");
    fireEvent.click(within(group).getByRole("button", { name: "Delete these backups" }));
    fireEvent.click(within(group).getByRole("button", { name: "Send confirmation email" }));
    expect(await within(group).findByText("o***@example.com")).toBeTruthy();
    expect(startStepUp).toHaveBeenCalledWith();
    expect(onDelete).not.toHaveBeenCalled();
    expect(within(group).getByText(DELETE_WARNING)).toBeTruthy();
  });

  it("deletes and closes the form once this browser is confirmed", async () => {
    const onDelete = vi.fn().mockResolvedValue(undefined);
    renderGroup({ ...CURRENT, linked: false }, { forceOpen: true, onDelete });
    const group = screen.getByTestId("backup-group-l1");
    fireEvent.click(within(group).getByRole("button", { name: "Delete these backups" }));
    fireEvent.click(within(group).getByRole("button", { name: "Delete backups" }));
    await waitFor(() => expect(within(group).queryByTestId("backup-delete-form")).toBeNull());
    expect(onDelete).toHaveBeenCalledWith();
    expect(within(group).getByRole("button", { name: "Delete these backups" })).toBeTruthy();
  });

  it("keeps the server's sentence inside the group when the delete fails", async () => {
    const onDelete = vi.fn().mockRejectedValue(new Error("Could not delete these backups. Try again."));
    renderGroup({ ...CURRENT, linked: false }, { forceOpen: true, onDelete });
    const group = screen.getByTestId("backup-group-l1");
    fireEvent.click(within(group).getByRole("button", { name: "Delete these backups" }));
    fireEvent.click(within(group).getByRole("button", { name: "Delete backups" }));
    await waitFor(() => expect(within(group).getByRole("alert")).toHaveTextContent("Could not delete these backups. Try again."));
    // The form stays open so the person can try again.
    expect(within(group).getByTestId("backup-delete-form")).toBeTruthy();
  });

  it("closes the confirmation on Cancel without deleting", () => {
    const onDelete = vi.fn();
    renderGroup({ ...CURRENT, linked: false }, { forceOpen: true, onDelete });
    const group = screen.getByTestId("backup-group-l1");
    fireEvent.click(within(group).getByRole("button", { name: "Delete these backups" }));
    fireEvent.click(within(group).getByRole("button", { name: "Cancel" }));
    expect(within(group).queryByTestId("backup-delete-form")).toBeNull();
    expect(onDelete).not.toHaveBeenCalled();
  });
});
