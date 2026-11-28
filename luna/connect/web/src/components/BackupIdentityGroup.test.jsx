import { describe, expect, it, beforeEach } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { BackupIdentityGroup } from "./BackupIdentityGroup.jsx";
import { formatWhen } from "../lib/cloudTree.js";

const CURRENT = {
  luna_id: "l1",
  name: "Home",
  linked: true,
  before_reset: false,
  purge_after: 0,
  created_at: 1700000000,
  unlinked_at: 0,
  size: 3_400_000_000,
  last_backup_at: 1700000000,
};

const UNLINKED_AT = 1700100000;

function renderGroup(luna, { forceOpen = false } = {}) {
  return render(
    <BackupIdentityGroup luna={luna} forceOpen={forceOpen}>
      <p>Files for this Luna</p>
    </BackupIdentityGroup>,
  );
}

describe("BackupIdentityGroup", () => {
  beforeEach(() => {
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

  it("keeps a before-reset identity closed until it is opened", () => {
    renderGroup({ ...CURRENT, luna_id: "l0", before_reset: true });
    const group = screen.getByTestId("backup-group-l0");
    const status = within(group).getByText("Before reset");
    expect(status.className).toMatch(/bg-warning\/20/);
    expect(within(group).queryByText("Files for this Luna")).toBeNull();
    expect(within(group).queryByText(/before the last factory reset/)).toBeNull();
    const toggle = within(group).getByRole("button", { name: /Home/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(within(group).getByText("Files for this Luna")).toBeTruthy();
    expect(within(group).getByText("These backups are from before the last factory reset.")).toBeTruthy();
  });

  it("remembers an opened before-reset identity for the browser session", () => {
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
    const status = within(group).getByText("Unlinked");
    expect(status.className).toContain("border-border");
    expect(within(group).getByText(/no longer linked to this account/)).toBeTruthy();
    fireEvent.click(toggle);
    expect(within(group).getByText(/no longer linked to this account/)).toBeTruthy();
  });

  it("shows when an unlinked identity was unlinked", () => {
    renderGroup({ ...CURRENT, linked: false, unlinked_at: UNLINKED_AT });
    const group = screen.getByTestId("backup-group-l1");
    expect(within(group).getAllByText("Unlinked")).toHaveLength(2);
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
});
