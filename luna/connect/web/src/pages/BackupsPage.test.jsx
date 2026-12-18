import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import BackupsPage, { BackupsTab } from "./BackupsPage.jsx";
import { api } from "../api.js";
import { accountSource, deleteLunaBackups, listLunas } from "../lib/cloudSource.js";
import { loadTree, unlockBackups } from "../lib/cloudUnlock.js";
import { listShareLinks } from "../lib/shareLinks.js";

const pageState = vi.hoisted(() => ({ me: null }));

vi.mock("../api.js", () => ({
  api: vi.fn(),
}));

vi.mock("../context/AuthContext.jsx", () => ({
  useAuth: () => ({
    me: pageState.me,
    refresh: vi.fn(),
    logout: vi.fn(),
  }),
}));

vi.mock("../context/ThemeContext.jsx", () => ({
  useTheme: () => ({ theme: "light", toggle: vi.fn() }),
}));

vi.mock("../lib/cloudSource.js", () => ({
  listLunas: vi.fn(),
  deleteLunaBackups: vi.fn(),
  accountSource: vi.fn(() => ({ getPack: vi.fn() })),
}));

vi.mock("../lib/cloudUnlock.js", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    unlockBackups: vi.fn(),
    loadTree: vi.fn(),
  };
});

vi.mock("../lib/shareLinks.js", async (importOriginal) => ({
  ...(await importOriginal()),
  listShareLinks: vi.fn(async () => []),
  createShareLink: vi.fn(),
  revokeShareLink: vi.fn(),
}));

const HOME = {
  luna_id: "l1",
  entry_id: "entry_1",
  name: "Home",
  linked: true,
  before_reset: false,
  unlinked_at: 0,
  size: 3_400_000_000,
  last_backup_at: 1700000000,
};
const CABIN = {
  luna_id: "l2",
  name: "Cabin",
  linked: true,
  before_reset: false,
  unlinked_at: 0,
  size: 12_000_000,
  last_backup_at: 1700200000,
};

function makeBackup(overrides = {}) {
  return {
    protectionId: "p1",
    name: "Photos",
    startedBy: "u1",
    startedByName: "Alex",
    keys: { 1: { key: "k", dedupKey: "d" } },
    versions: [{ snapshotId: "v1", createdAt: 1700000000, treePackId: "t1", keyVersion: 1 }],
    ...overrides,
  };
}

const ENTRY_ID = "entry_1";

/**
 * Every account serves its billing state as `me.lunas`. Tests set the account
 * fields directly, so wrap them in one Luna entry and attach the identities.
 */
function grouped({ me = { has_card: true, estimated_month: 0 }, lunas = [HOME] } = {}) {
  if (Array.isArray(me.lunas)) return { me, lunas };
  const entry = {
    entry_id: ENTRY_ID,
    device_id: "",
    name: "Home",
    hostname: "",
    billing_status: "active",
    has_card: false,
    estimated_month: 0,
    credit_balance_cents: 0,
    stored_bytes: 0,
    backup_purge_after: 0,
    payment_fix_url: "",
    ...me,
  };
  return {
    me: { ...me, lunas: [entry] },
    lunas: Array.isArray(lunas) ? lunas.map((luna) => ({ entry_id: ENTRY_ID, ...luna })) : lunas,
  };
}

function renderTab(props = {}) {
  const { me: meProp, lunas: lunasProp, ...rest } = props;
  const account = grouped({ me: meProp, lunas: lunasProp });
  return render(
    <BackupsTab
      paired
      onRefresh={vi.fn()}
      reloadLunas={vi.fn()}
      error=""
      stepUp={{ ready: true, steppedUp: true, refresh: vi.fn() }}
      {...rest}
      me={account.me}
      lunas={account.lunas}
    />,
  );
}

describe("BackupsPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    accountSource.mockImplementation(() => ({ getPack: vi.fn() }));
    loadTree.mockResolvedValue([]);
  });

  it("asks for a card when nothing is stored yet, with one pricing table", () => {
    renderTab({ me: { has_card: false }, lunas: [] });
    expect(screen.getByTestId(`backups-gated-${ENTRY_ID}`)).toBeTruthy();
    expect(screen.queryByTestId(/^backups-files-/)).toBeNull();
    expect(screen.getAllByTestId("backup-pricing-table")).toHaveLength(1);
    expect(screen.getByText(/\$8 \/ terabyte \/ month/i)).toBeTruthy();
    expect(screen.getByText(/\$3 per Luna, once it stores something/i)).toBeTruthy();
    expect(screen.getByText(/Free up to 3× what this Luna stores/i)).toBeTruthy();
    expect(screen.queryByText(/average storage/i)).toBeNull();
    expect(screen.getByRole("button", { name: /Add a payment card/i })).toBeTruthy();
    expect(screen.queryByLabelText("Recovery phrase")).toBeNull();
  });

  it("shows the monthly cost and the unlock card when unlocked", () => {
    renderTab({ me: { has_card: true, estimated_month: 3.5 } });
    expect(screen.getByTestId(`backups-open-${ENTRY_ID}`)).toBeTruthy();
    expect(screen.getByTestId(`backups-files-${ENTRY_ID}`)).toBeTruthy();
    expect(screen.getByTestId("backup-monthly-cost")).toBeTruthy();
    expect(screen.getByText("$3.50")).toBeTruthy();
    expect(screen.getByText(/This month/i)).toBeTruthy();
    expect(screen.getByText(/\$0\.01 \/ GB/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Turn off payment/i })).toBeTruthy();
    expect(screen.getByLabelText("Recovery phrase")).toBeTruthy();
  });

  it("shows a credit balance when the account has one", () => {
    renderTab({ me: { has_card: true, estimated_month: 3, credit_balance_cents: 500 } });
    expect(screen.getByTestId("backup-credit")).toBeTruthy();
    expect(screen.getByText(/\$5\.00 in credit/i)).toBeTruthy();
  });

  it("shows no credit line when the balance is zero", () => {
    renderTab({ me: { has_card: true, estimated_month: 3, credit_balance_cents: 0 } });
    expect(screen.queryByTestId("backup-credit")).toBeNull();
  });

  it("uses destructive variant for turn off payment", () => {
    renderTab({ me: { has_card: true, estimated_month: 1 } });
    const turnOff = screen.getByRole("button", { name: /Turn off payment/i });
    expect(turnOff.className).toMatch(/destructive/);
  });

  it("opens a confirmation panel before turning payment off", () => {
    renderTab({ me: { has_card: true, estimated_month: 0 } });
    fireEvent.click(screen.getByRole("button", { name: /Turn off payment/i }));
    expect(screen.getByTestId(`backup-cancel-confirm-${ENTRY_ID}`)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Keep payment on/i })).toBeTruthy();
  });

  it("says turning payment off charges the month and deletes stored copies", () => {
    renderTab({ me: { has_card: true, estimated_month: 4.2, stored_bytes: 5_000_000_000 } });
    fireEvent.click(screen.getByRole("button", { name: /Turn off payment/i }));
    expect(screen.getByText(/delete this Luna's cloud copies\?/i)).toBeTruthy();
    expect(screen.getByText(/about \$4\.20/)).toBeTruthy();
    expect(screen.getByText(/can't be undone/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Charge and delete copies" })).toBeTruthy();
  });

  it("charges and deletes nothing when nothing is stored", () => {
    renderTab({ me: { has_card: true, estimated_month: 0, stored_bytes: 0 } });
    fireEvent.click(screen.getByRole("button", { name: /Turn off payment/i }));
    expect(screen.getByText("Nothing is stored, so nothing is charged or deleted.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Charge and delete copies" })).toBeNull();
  });

  it("shows remaining days and add-card when a purge clock is running", () => {
    const later = Math.floor(Date.now() / 1000) + 10 * 86400;
    renderTab({
      me: { has_card: false, backup_purge_after: later },
      lunas: [{ ...HOME, linked: false }],
      paired: false,
    });
    expect(screen.getByTestId(`backups-purging-${ENTRY_ID}`)).toBeTruthy();
    expect(screen.getByTestId(`backups-files-${ENTRY_ID}`)).toBeTruthy();
    expect(screen.getByText(/10 more days/i)).toBeTruthy();
    expect(screen.getByText(/Download anything you need/i)).toBeTruthy();
    // The unlinked note stays visible while the group is collapsed, and nothing
    // is billed in this state.
    const toggle = within(screen.getByTestId("backup-group-l1")).getByRole("button", { name: /Home/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText(/no longer linked/i)).toBeTruthy();
    expect(screen.queryByText(/Payment keeps these copies/)).toBeNull();
    expect(screen.queryByTestId("backup-monthly-cost")).toBeNull();
    expect(screen.getByRole("button", { name: /Add a payment card/i })).toBeTruthy();
  });

  it("sends a failed payment to link.com instead of a second card", () => {
    const later = Math.floor(Date.now() / 1000) + 10 * 86400;
    renderTab({ me: { has_card: false, billing_status: "past_due", backup_purge_after: later } });
    expect(screen.getByText("Payment didn't go through")).toBeTruthy();
    const link = screen.getByTestId(`backup-update-card-${ENTRY_ID}`);
    expect(link.getAttribute("href")).toBe("https://app.link.com");
    expect(screen.getByText(/Pay the bill to keep them/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Add a payment card/i })).toBeNull();
  });

  it("links the unpaid bill's own page when Stripe has one", () => {
    const later = Math.floor(Date.now() / 1000) + 10 * 86400;
    renderTab({
      me: { has_card: false, billing_status: "past_due", backup_purge_after: later, payment_fix_url: "https://invoice.stripe.com/i/abc" },
    });
    const link = screen.getByTestId(`backup-update-card-${ENTRY_ID}`);
    expect(link.getAttribute("href")).toBe("https://invoice.stripe.com/i/abc");
    expect(link.textContent).toBe("Pay the bill");
    expect(screen.getByText(/confirm the payment with your bank or use a different card/i)).toBeTruthy();
  });

  it("says payment is being turned off even while copies are being deleted", () => {
    // Seen in the browser: right after "Charge and delete copies" the page
    // refreshed mid-delete and said "Payment didn't go through".
    const now = Math.floor(Date.now() / 1000);
    renderTab({ me: { has_card: false, billing_status: "canceling", backup_purge_after: now } });
    expect(screen.getByTestId(`backups-canceling-${ENTRY_ID}`)).toBeTruthy();
    expect(screen.queryByText("Payment didn't go through")).toBeNull();
  });

  it("calls a countdown after a cancel elsewhere 'Payment is off', not a failed payment", () => {
    const later = Math.floor(Date.now() / 1000) + 5 * 86400;
    renderTab({ me: { has_card: false, billing_status: "canceled", backup_purge_after: later } });
    expect(screen.getByText("Payment is off")).toBeTruthy();
    expect(screen.queryByText("Payment didn't go through")).toBeNull();
  });

  it("says payment is being turned off while the final bill is pending", () => {
    renderTab({ me: { has_card: false, billing_status: "canceling" } });
    expect(screen.getByTestId(`backups-canceling-${ENTRY_ID}`)).toBeTruthy();
    expect(screen.getByText(/within about an hour/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Add a payment card/i })).toBeNull();
  });

  it("says prices and charges are before tax", () => {
    renderTab({ me: { has_card: true, estimated_month: 4.2, stored_bytes: 5_000_000_000 } });
    expect(screen.getByTestId("backup-pricing-tax")).toBeTruthy();
    expect(screen.getByText(/so far, before tax/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Turn off payment/i }));
    expect(screen.getByText(/within about an hour: about \$4\.20 plus tax/)).toBeTruthy();
  });

  it("shows the unlinked note on every unlinked identity, with no delete date", () => {
    renderTab({
      lunas: [
        { ...HOME, luna_id: "l3", name: "Old box", linked: false },
        { ...HOME, luna_id: "l4", name: "Attic box", linked: false },
      ],
      paired: false,
    });
    for (const id of ["l3", "l4"]) {
      const group = screen.getByTestId(`backup-group-${id}`);
      expect(within(group).getByText(/no longer linked/)).toBeTruthy();
      expect(within(group).getByText(/Copies stay while payment is on/i)).toBeTruthy();
    }
    // Payment governs deletion, so no purge deadline is shown for a past identity.
    expect(screen.queryByText(/deleted on/i)).toBeNull();
    expect(screen.queryByText(/monthly bill stays/i)).toBeNull();
  });

  it("labels each identity and orders current, earlier setup, then unlinked", () => {
    renderTab({
      lunas: [
        { ...HOME, luna_id: "l3", name: "Old box", linked: false, size: 0, last_backup_at: 0 },
        { ...HOME, luna_id: "l0", name: "Attic", before_reset: true, size: 1000 },
        HOME,
        CABIN,
      ],
    });
    const groups = screen.getAllByTestId(/^backup-group-/);
    expect(groups.map((group) => group.getAttribute("data-testid"))).toEqual([
      "backup-group-l1",
      "backup-group-l2",
      "backup-group-l0",
      "backup-group-l3",
    ]);
    expect(within(groups[0]).getByText("Current")).toBeTruthy();
    expect(within(groups[1]).getByText("Current")).toBeTruthy();
    expect(within(groups[2]).getByText("Earlier setup")).toBeTruthy();
    expect(within(groups[3]).getByText("Disconnected")).toBeTruthy();
    expect(within(groups[1]).getByText("12 MB")).toBeTruthy();
    expect(within(groups[3]).getByText("0 B")).toBeTruthy();
    // The live Luna is chosen even though an unlinked identity is served first,
    // so its phrase prompt is open and the other current Luna offers Show files.
    expect(within(groups[0]).getByLabelText("Recovery phrase")).toBeTruthy();
    expect(within(groups[1]).queryByLabelText("Recovery phrase")).toBeNull();
    expect(within(groups[1]).getByRole("button", { name: "Show files" })).toBeTruthy();
    // An earlier setup and an unlinked identity start closed; the unlinked note shows anyway.
    expect(within(groups[2]).getByRole("button", { name: /Attic/ }).getAttribute("aria-expanded")).toBe("false");
    expect(within(groups[3]).getByRole("button", { name: /Old box/ }).getAttribute("aria-expanded")).toBe("false");
    expect(within(groups[3]).getByText(/no longer linked/)).toBeTruthy();
  });

  it("chooses the live Luna by default when an unlinked identity comes first", () => {
    renderTab({
      lunas: [{ ...HOME, luna_id: "l3", name: "Old box", linked: false }, HOME],
      paired: false,
    });
    const groups = screen.getAllByTestId(/^backup-group-/);
    expect(groups.map((group) => group.getAttribute("data-testid"))).toEqual([
      "backup-group-l1",
      "backup-group-l3",
    ]);
    expect(within(groups[0]).getByLabelText("Recovery phrase")).toBeTruthy();
    expect(within(groups[0]).getByRole("button", { name: /Home/ }).getAttribute("aria-expanded")).toBe("true");
    expect(within(groups[1]).queryByLabelText("Recovery phrase")).toBeNull();
  });

  it("falls back to the first identity when no Luna is linked", () => {
    renderTab({
      lunas: [
        { ...HOME, luna_id: "l3", name: "Old box", linked: false },
        { ...HOME, luna_id: "l4", name: "Attic box", linked: false },
      ],
      paired: false,
    });
    const first = screen.getByTestId("backup-group-l3");
    fireEvent.click(within(first).getByRole("button", { name: /Old box/ }));
    expect(within(first).getByLabelText("Recovery phrase")).toBeTruthy();
  });

  it("puts the account total cost above the groups, with one billing line", () => {
    renderTab({ lunas: [HOME], me: { has_card: true, estimated_month: 3.5, credit_balance_cents: 0 } });
    expect(screen.getAllByTestId("backup-monthly-cost")).toHaveLength(1);
    const cost = screen.getByTestId("backup-monthly-cost");
    const group = screen.getByTestId("backup-group-l1");
    expect(cost.compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const note = screen.getByText("Payment keeps these copies. Delete a past Luna's backups to stop storing them.");
    expect(cost.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // It is not repeated in the payment card below the groups.
    expect(within(screen.getByTestId(`backups-open-${ENTRY_ID}`)).queryByTestId("backup-monthly-cost")).toBeNull();
  });

  it("leaves out the billing line and the cost when payment is off", () => {
    const later = Math.floor(Date.now() / 1000) + 10 * 86400;
    renderTab({ me: { has_card: false, backup_purge_after: later }, lunas: [HOME], paired: false });
    expect(screen.queryByText(/Payment keeps these copies/)).toBeNull();
    expect(screen.queryByTestId("backup-monthly-cost")).toBeNull();
  });

  it("leaves out the billing line when there is no card", () => {
    renderTab({ me: { has_card: false }, lunas: [HOME] });
    expect(screen.queryByText(/Payment keeps these copies/)).toBeNull();
    expect(screen.queryByTestId("backup-monthly-cost")).toBeNull();
  });

  it("keeps a group open or closed for the browser session", () => {
    const first = renderTab({ lunas: [HOME] });
    const toggle = within(screen.getByTestId("backup-group-l1")).getByRole("button", { name: /Home/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    first.unmount();

    const second = renderTab({ lunas: [HOME] });
    const kept = within(screen.getByTestId("backup-group-l1")).getByRole("button", { name: /Home/ });
    expect(kept.getAttribute("aria-expanded")).toBe("false");
    second.unmount();

    sessionStorage.clear();
    renderTab({ lunas: [HOME] });
    const fresh = within(screen.getByTestId("backup-group-l1")).getByRole("button", { name: /Home/ });
    expect(fresh.getAttribute("aria-expanded")).toBe("true");
  });

  it("hides the backup card when no Luna is linked", () => {
    renderTab({ lunas: [] });
    expect(screen.queryByTestId(/^backups-files-/)).toBeNull();
    expect(screen.queryByLabelText("Recovery phrase")).toBeNull();
    expect(screen.queryByText(/Payment keeps these copies/)).toBeNull();
    expect(screen.queryAllByTestId(/^backup-group-/)).toHaveLength(0);
  });

  it("hides the backup card for a Luna that stores nothing yet", () => {
    renderTab({ lunas: [{ ...HOME, size: 0, last_backup_at: 0 }] });
    expect(screen.queryByTestId(/^backups-files-/)).toBeNull();
    expect(screen.queryByLabelText("Recovery phrase")).toBeNull();
    expect(screen.getByTestId(`backups-open-${ENTRY_ID}`)).toBeTruthy();
    expect(screen.getByText("On Luna, choose folders or a whole drive to back up.")).toBeTruthy();
  });

  it("shows one expanded card for a single Luna, with its name, status, size and last backup", () => {
    renderTab({ lunas: [HOME] });
    expect(screen.getByLabelText("Recovery phrase")).toBeTruthy();
    const group = screen.getByTestId("backup-group-l1");
    expect(within(group).getByText("Home")).toBeTruthy();
    expect(within(group).getByText("Current")).toBeTruthy();
    expect(within(group).getByText("Stored")).toBeTruthy();
    expect(within(group).getByText("3.4 GB")).toBeTruthy();
    expect(within(group).getByText("Last backup")).toBeTruthy();
    expect(within(group).queryByText("Disconnected")).toBeNull();
  });

  it("shows the browser after a successful unlock, and Lock goes back", async () => {
    unlockBackups.mockResolvedValue({ userIds: [], backups: [makeBackup()] });
    renderTab({ lunas: [HOME] });
    fireEvent.change(screen.getByLabelText("Recovery phrase"), { target: { value: "one two three" } });
    fireEvent.click(screen.getByRole("button", { name: "Unlock backups" }));
    expect(await screen.findByRole("button", { name: "Lock" })).toBeTruthy();
    expect(unlockBackups).toHaveBeenCalledWith(expect.anything(), "one two three");
    expect(accountSource).toHaveBeenCalledWith("l1");
    expect(screen.queryByLabelText("Recovery phrase")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Lock" }));
    expect(screen.getByLabelText("Recovery phrase")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Lock" })).toBeNull();
  });

  it("always shows one Private backups area once unlocked, with no per-owner rows", async () => {
    unlockBackups.mockResolvedValue({ userIds: [], backups: [makeBackup()] });
    renderTab({ lunas: [HOME] });
    fireEvent.change(screen.getByLabelText("Recovery phrase"), { target: { value: "one two three" } });
    fireEvent.click(screen.getByRole("button", { name: "Unlock backups" }));
    expect(await screen.findByRole("button", { name: "Lock" })).toBeTruthy();
    expect(screen.getAllByRole("region", { name: "Private backups" })).toHaveLength(1);
  });

  it("shows one Share backups card while locked and after unlock", async () => {
    renderTab({ lunas: [HOME] });
    expect(screen.getByText("Share backups")).toBeTruthy();
    expect(await screen.findByRole("button", { name: "Make a link" })).toBeTruthy();
    expect(listShareLinks).toHaveBeenCalled();

    unlockBackups.mockResolvedValue({ userIds: [], backups: [makeBackup()] });
    fireEvent.change(screen.getByLabelText("Recovery phrase"), { target: { value: "one two three" } });
    fireEvent.click(screen.getByRole("button", { name: "Unlock backups" }));
    expect(await screen.findByRole("button", { name: "Lock" })).toBeTruthy();
    expect(screen.getAllByText("Share backups")).toHaveLength(1);
  });

  it("shows the step-up card instead of the backup files until confirmed", () => {
    renderTab({
      stepUp: { ready: true, steppedUp: false, refresh: vi.fn() },
    });
    expect(screen.getByTestId("backups-step-up")).toBeTruthy();
    expect(screen.queryByTestId(/^backups-files-/)).toBeNull();
    expect(screen.queryByLabelText("Recovery phrase")).toBeNull();
  });

  it("shows another identity's files only after Show files, and locks the first", async () => {
    unlockBackups.mockResolvedValue({ userIds: [], backups: [makeBackup()] });
    renderTab({ lunas: [HOME, CABIN] });
    const homeGroup = screen.getByTestId("backup-group-l1");
    const cabinGroup = screen.getByTestId("backup-group-l2");
    expect(within(homeGroup).getByLabelText("Recovery phrase")).toBeTruthy();
    expect(within(cabinGroup).queryByLabelText("Recovery phrase")).toBeNull();
    fireEvent.change(screen.getByLabelText("Recovery phrase"), { target: { value: "one two three" } });
    fireEvent.click(screen.getByRole("button", { name: "Unlock backups" }));
    expect(await screen.findByRole("button", { name: "Lock" })).toBeTruthy();
    fireEvent.click(within(cabinGroup).getByRole("button", { name: "Show files" }));
    expect(within(cabinGroup).getByLabelText("Recovery phrase")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Lock" })).toBeNull();
    expect(within(homeGroup).queryByLabelText("Recovery phrase")).toBeNull();
    expect(within(homeGroup).getByRole("button", { name: "Show files" })).toBeTruthy();
  });

  it("shows the unlinked note without opening the group", () => {
    renderTab({ lunas: [{ ...HOME, linked: false }], paired: false });
    const group = screen.getByTestId("backup-group-l1");
    const toggle = within(group).getByRole("button", { name: /Home/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(within(group).getByText(/no longer linked/i)).toBeTruthy();
    expect(within(group).getByText(/Copies stay while payment is on/i)).toBeTruthy();
    fireEvent.click(toggle);
    expect(within(group).getByText(/no longer linked/i)).toBeTruthy();
  });

  it("does not show the unpaired note for a linked Luna", () => {
    renderTab({ lunas: [HOME] });
    expect(screen.queryByText(/no longer linked/i)).toBeNull();
  });

  it("offers deleting a whole group only on past identities", () => {
    renderTab({
      lunas: [
        HOME,
        { ...HOME, luna_id: "l0", name: "Attic", before_reset: true },
        { ...HOME, luna_id: "l3", name: "Old box", linked: false },
      ],
    });
    const home = screen.getByTestId("backup-group-l1");
    expect(within(home).queryByRole("button", { name: "Delete these backups" })).toBeNull();

    const beforeReset = screen.getByTestId("backup-group-l0");
    fireEvent.click(within(beforeReset).getByRole("button", { name: /Attic/ }));
    expect(within(beforeReset).getByRole("button", { name: "Delete these backups" })).toBeTruthy();

    const unlinked = screen.getByTestId("backup-group-l3");
    fireEvent.click(within(unlinked).getByRole("button", { name: /Old box/ }));
    expect(within(unlinked).getByRole("button", { name: "Delete these backups" })).toBeTruthy();
  });

  it("asks for the account password before deleting a past group", () => {
    const reloadLunas = vi.fn();
    renderTab({ lunas: [{ ...HOME, luna_id: "l3", name: "Old box", linked: false }], paired: false, reloadLunas });
    const group = screen.getByTestId("backup-group-l3");
    fireEvent.click(within(group).getByRole("button", { name: /Old box/ }));
    fireEvent.click(within(group).getByRole("button", { name: "Delete these backups" }));
    const submit = within(group).getByRole("button", { name: "Delete backups" });
    expect(submit.disabled).toBe(true);
    fireEvent.submit(within(group).getByTestId("backup-delete-form"));
    expect(deleteLunaBackups).not.toHaveBeenCalled();
    expect(reloadLunas).not.toHaveBeenCalled();
  });

  it("keeps a wrong-password answer inside the group", async () => {
    deleteLunaBackups.mockRejectedValueOnce(new Error("That password is wrong. Nothing was deleted."));
    renderTab({ lunas: [{ ...HOME, luna_id: "l3", name: "Old box", linked: false }], paired: false });
    const group = screen.getByTestId("backup-group-l3");
    fireEvent.click(within(group).getByRole("button", { name: /Old box/ }));
    fireEvent.click(within(group).getByRole("button", { name: "Delete these backups" }));
    fireEvent.change(within(group).getByLabelText("Luna Connect password"), { target: { value: "nope" } });
    fireEvent.click(within(group).getByRole("button", { name: "Delete backups" }));
    await waitFor(() =>
      expect(within(group).getByRole("alert")).toHaveTextContent("That password is wrong. Nothing was deleted."),
    );
    expect(deleteLunaBackups).toHaveBeenCalledWith("l3", "nope");
    expect(screen.queryByTestId("backup-delete-notice")).toBeNull();
  });

  it("keeps a still-on-this-account answer inside the group", async () => {
    deleteLunaBackups.mockRejectedValueOnce(
      new Error("A Luna that is still on this account keeps its backups. Disconnect it on the Luna Connect website first."),
    );
    renderTab({ lunas: [{ ...HOME, luna_id: "l3", name: "Old box", linked: false }], paired: false });
    const group = screen.getByTestId("backup-group-l3");
    fireEvent.click(within(group).getByRole("button", { name: /Old box/ }));
    fireEvent.click(within(group).getByRole("button", { name: "Delete these backups" }));
    fireEvent.change(within(group).getByLabelText("Luna Connect password"), { target: { value: "secret" } });
    fireEvent.click(within(group).getByRole("button", { name: "Delete backups" }));
    await waitFor(() =>
      expect(within(group).getByRole("alert")).toHaveTextContent(
        "A Luna that is still on this account keeps its backups.",
      ),
    );
    expect(screen.queryByTestId("backup-delete-notice")).toBeNull();
  });

  it("cancels the delete without a request", () => {
    renderTab({ lunas: [{ ...HOME, luna_id: "l3", name: "Old box", linked: false }], paired: false });
    const group = screen.getByTestId("backup-group-l3");
    fireEvent.click(within(group).getByRole("button", { name: /Old box/ }));
    fireEvent.click(within(group).getByRole("button", { name: "Delete these backups" }));
    fireEvent.click(within(group).getByRole("button", { name: "Cancel" }));
    expect(within(group).queryByTestId("backup-delete-form")).toBeNull();
    expect(deleteLunaBackups).not.toHaveBeenCalled();
  });

  it("clears the unlocked and chosen identity's state when its backups are deleted", async () => {
    unlockBackups.mockResolvedValue({ userIds: [], backups: [makeBackup()] });
    const reloadLunas = vi.fn();
    renderTab({
      lunas: [HOME, { ...HOME, luna_id: "l3", name: "Old box", linked: false }],
      paired: false,
      reloadLunas,
    });
    const home = screen.getByTestId("backup-group-l1");
    const old = screen.getByTestId("backup-group-l3");

    // Choose the old identity, then unlock it, so both live states point at it.
    fireEvent.click(within(old).getByRole("button", { name: /Old box/ }));
    fireEvent.click(within(old).getByRole("button", { name: "Show files" }));
    fireEvent.change(within(old).getByLabelText("Recovery phrase"), { target: { value: "one two three" } });
    fireEvent.click(within(old).getByRole("button", { name: "Unlock backups" }));
    expect(await within(old).findByRole("button", { name: "Lock" })).toBeTruthy();
    expect(within(old).getByText("Unlocked in this browser")).toBeTruthy();

    fireEvent.click(within(old).getByRole("button", { name: "Delete these backups" }));
    fireEvent.change(within(old).getByLabelText("Luna Connect password"), { target: { value: "secret" } });
    fireEvent.click(within(old).getByRole("button", { name: "Delete backups" }));

    await waitFor(() =>
      expect(screen.getByTestId("backup-delete-notice")).toHaveTextContent(/are deleted\./),
    );
    expect(reloadLunas).toHaveBeenCalled();
    // The deleted identity is no longer chosen or unlocked, so the live Luna is back.
    expect(within(old).queryByText("Unlocked in this browser")).toBeNull();
    expect(within(old).getByRole("button", { name: "Show files" })).toBeTruthy();
    expect(within(home).getByLabelText("Recovery phrase")).toBeTruthy();
  });

  it("treats a 404 from the delete as already done and refetches", async () => {
    const reloadLunas = vi.fn();
    const gone = Object.assign(new Error("These backups are gone."), { status: 404 });
    deleteLunaBackups.mockRejectedValueOnce(gone);
    renderTab({
      lunas: [{ ...HOME, luna_id: "l3", name: "Old box", linked: false }],
      paired: false,
      reloadLunas,
    });
    const group = screen.getByTestId("backup-group-l3");
    fireEvent.click(within(group).getByRole("button", { name: /Old box/ }));
    fireEvent.click(within(group).getByRole("button", { name: "Delete these backups" }));
    fireEvent.change(within(group).getByLabelText("Luna Connect password"), { target: { value: "secret" } });
    fireEvent.click(within(group).getByRole("button", { name: "Delete backups" }));

    await waitFor(() =>
      expect(screen.getByTestId("backup-delete-notice")).toHaveTextContent(/are deleted\./),
    );
    expect(reloadLunas).toHaveBeenCalled();
    expect(within(group).queryByTestId("backup-delete-form")).toBeNull();
    expect(within(group).queryByRole("alert")).toBeNull();
  });

  it("clears the success notice when a later delete fails", async () => {
    deleteLunaBackups
      .mockResolvedValueOnce({ deleted: true })
      .mockRejectedValueOnce(new Error("That password is wrong. Nothing was deleted."));
    renderTab({
      lunas: [
        { ...HOME, luna_id: "l3", name: "Old box", linked: false },
        { ...HOME, luna_id: "l4", name: "Attic box", linked: false },
      ],
      paired: false,
    });
    const first = screen.getByTestId("backup-group-l3");
    fireEvent.click(within(first).getByRole("button", { name: /Old box/ }));
    fireEvent.click(within(first).getByRole("button", { name: "Delete these backups" }));
    fireEvent.change(within(first).getByLabelText("Luna Connect password"), { target: { value: "secret" } });
    fireEvent.click(within(first).getByRole("button", { name: "Delete backups" }));
    await waitFor(() =>
      expect(screen.getByTestId("backup-delete-notice")).toHaveTextContent(/are deleted\./),
    );

    const second = screen.getByTestId("backup-group-l4");
    fireEvent.click(within(second).getByRole("button", { name: /Attic box/ }));
    fireEvent.click(within(second).getByRole("button", { name: "Delete these backups" }));
    fireEvent.change(within(second).getByLabelText("Luna Connect password"), { target: { value: "nope" } });
    fireEvent.click(within(second).getByRole("button", { name: "Delete backups" }));
    await waitFor(() =>
      expect(within(second).getByRole("alert")).toHaveTextContent("That password is wrong. Nothing was deleted."),
    );
    expect(screen.queryByTestId("backup-delete-notice")).toBeNull();
  });
});

describe("BackupsPage per-Luna entries", () => {
  const ENTRY_ME = {
    has_card: false,
    billing_status: "none",
    lunas: [
      {
        entry_id: "entry_1",
        device_id: "dev_1",
        name: "Home",
        hostname: "home.luna.servers.libreloom.org",
        billing_status: "active",
        has_card: true,
        estimated_month: 3.5,
        credit_balance_cents: 500,
        stored_bytes: 5_000_000_000,
        backup_purge_after: 0,
        payment_fix_url: "",
      },
      {
        entry_id: "entry_2",
        device_id: "dev_2",
        name: "Cabin",
        hostname: "cabin.luna.servers.libreloom.org",
        billing_status: "none",
        has_card: false,
        estimated_month: 0,
        credit_balance_cents: 0,
        stored_bytes: 0,
        backup_purge_after: 0,
        payment_fix_url: "",
      },
    ],
  };
  const ENTRY_LUNAS = [
    { ...HOME, entry_id: "entry_1" },
    { ...CABIN, entry_id: "entry_2" },
    { ...HOME, luna_id: "l3", name: "Old box", linked: false, entry_id: "" },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    accountSource.mockImplementation(() => ({ getPack: vi.fn() }));
    loadTree.mockResolvedValue([]);
  });

  it("groups identities and billing under each Luna entry", () => {
    renderTab({ me: ENTRY_ME, lunas: ENTRY_LUNAS });
    expect(screen.getByTestId("backups-open-entry_1")).toBeTruthy();
    expect(screen.getByTestId("backups-gated-entry_2")).toBeTruthy();
    const home = screen.getByTestId("backup-entry-group-entry_1");
    const cabin = screen.getByTestId("backup-entry-group-entry_2");
    expect(within(home).getByRole("heading", { name: "Home" })).toBeTruthy();
    expect(within(cabin).getByRole("heading", { name: "Cabin" })).toBeTruthy();
    expect(within(home).getByTestId("backup-monthly-cost")).toHaveTextContent("$3.50");
    expect(within(home).getByTestId("backup-credit")).toHaveTextContent("$5.00 in credit");
    expect(within(cabin).queryByTestId("backup-monthly-cost")).toBeNull();
    // One unlock is shared across groups: Home is open, Cabin must choose Show files.
    expect(within(home).getByLabelText("Recovery phrase")).toBeTruthy();
    expect(within(cabin).getByRole("button", { name: "Show files" })).toBeTruthy();
    // The entry-less identity sits in a final group with no billing card.
    const entryless = screen.getByTestId("backup-entry-group-identity-l3");
    expect(within(entryless).getByRole("heading", { name: "Old box" })).toBeTruthy();
    expect(within(entryless).queryByTestId("backups-open-entry_1")).toBeNull();
    expect(within(entryless).queryByRole("button", { name: /Add a payment card/i })).toBeNull();
    // Pricing is page-wide, so it appears once above every entry.
    expect(screen.getAllByTestId("backup-pricing-table")).toHaveLength(1);
    expect(within(home).queryByTestId("backup-pricing-table")).toBeNull();
    expect(within(cabin).queryByTestId("backup-pricing-table")).toBeNull();
  });

  it("cancels only this Luna's payment with its entry_id", async () => {
    api.mockResolvedValue({});
    renderTab({ me: ENTRY_ME, lunas: ENTRY_LUNAS });
    const home = screen.getByTestId("backup-entry-group-entry_1");
    fireEvent.click(within(home).getByRole("button", { name: /Turn off payment/i }));
    const confirm = screen.getByTestId("backup-cancel-confirm-entry_1");
    expect(within(confirm).getAllByText(/this Luna's cloud copies/i).length).toBeGreaterThan(0);
    fireEvent.click(within(confirm).getByRole("button", { name: "Charge and delete copies" }));
    await waitFor(() => expect(api).toHaveBeenCalledWith("/api/v1/billing/cancel", {
      method: "POST",
      body: JSON.stringify({ entry_id: "entry_1" }),
    }));
  });

  it("adds a card for the gated Luna with its entry_id", async () => {
    api.mockResolvedValue({ done: true });
    renderTab({ me: ENTRY_ME, lunas: ENTRY_LUNAS });
    const cabin = screen.getByTestId("backup-entry-group-entry_2");
    fireEvent.click(within(cabin).getByRole("button", { name: /Add a payment card/i }));
    await waitFor(() => expect(api).toHaveBeenCalledWith("/api/v1/billing/checkout", {
      method: "POST",
      body: JSON.stringify({ kind: "backup", return_to: "backups", entry_id: "entry_2" }),
    }));
  });
});

describe("BackupsPage opened from a Past Lunas link", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    pageState.me = {
      id: "acct_1",
      email: "owner@example.com",
      has_card: true,
      billing_status: "active",
      estimated_month: 0,
    };
    api.mockImplementation((path) => {
      if (path === "/api/v1/account/step-up") {
        return Promise.resolve({ stepped_up: true, expires_at: Math.floor(Date.now() / 1000) + 1800 });
      }
      return Promise.resolve({ devices: [] });
    });
    accountSource.mockImplementation(() => ({ getPack: vi.fn() }));
    loadTree.mockResolvedValue([]);
  });

  function LocationProbe() {
    const location = useLocation();
    return <p data-testid="location">{location.pathname + location.search}</p>;
  }

  function mountPage(path) {
    return render(
      <MemoryRouter initialEntries={[path]}>
        <BackupsPage />
        <LocationProbe />
      </MemoryRouter>,
    );
  }

  it("selects and opens the identity named by ?luna=, even an unlinked one stored as closed", async () => {
    sessionStorage.setItem("luna-connect.backup-group.l3", "closed");
    listLunas.mockResolvedValue([
      HOME,
      { ...HOME, luna_id: "l3", name: "Old box", linked: false, unlinked_at: 1700300000 },
    ]);
    mountPage("/backups?luna=l3");

    const group = await screen.findByTestId("backup-group-l3");
    const toggle = within(group).getByRole("button", { name: /Old box/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(within(group).getByLabelText("Recovery phrase")).toBeTruthy();
    expect(within(screen.getByTestId("backup-group-l1")).queryByLabelText("Recovery phrase")).toBeNull();
    // Opening a group never rewrites the address that named it.
    expect(screen.getByTestId("location")).toHaveTextContent("/backups?luna=l3");

    // The link opened it; the person can still close it.
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByTestId("location")).toHaveTextContent("/backups?luna=l3");
  });

  it("keeps the stored choice when a link forces a group open", async () => {
    sessionStorage.setItem("luna-connect.backup-group.l3", "closed");
    listLunas.mockResolvedValue([
      HOME,
      { ...HOME, luna_id: "l3", name: "Old box", linked: false },
    ]);
    const first = mountPage("/backups?luna=l3");

    const group = await screen.findByTestId("backup-group-l3");
    expect(within(group).getByRole("button", { name: /Old box/ }).getAttribute("aria-expanded")).toBe("true");
    // Forcing the group open is not a choice the person made.
    expect(sessionStorage.getItem("luna-connect.backup-group.l3")).toBe("closed");
    first.unmount();

    mountPage("/backups");
    const later = await screen.findByTestId("backup-group-l3");
    expect(within(later).getByRole("button", { name: /Old box/ }).getAttribute("aria-expanded")).toBe("false");
  });

  it("keeps the default choice when ?luna= names no identity on the account", async () => {
    sessionStorage.setItem("luna-connect.backup-group.l3", "closed");
    listLunas.mockResolvedValue([
      { ...HOME, luna_id: "l3", name: "Old box", linked: false },
      HOME,
    ]);
    mountPage("/backups?luna=nope");

    const old = await screen.findByTestId("backup-group-l3");
    expect(within(old).getByRole("button", { name: /Old box/ }).getAttribute("aria-expanded")).toBe("false");
    const home = screen.getByTestId("backup-group-l1");
    expect(within(home).getByRole("button", { name: /Home/ }).getAttribute("aria-expanded")).toBe("true");
    expect(within(home).getByLabelText("Recovery phrase")).toBeTruthy();
  });

  it("keeps the default choice when there is no ?luna= at all", async () => {
    listLunas.mockResolvedValue([HOME, CABIN]);
    mountPage("/backups");

    const home = await screen.findByTestId("backup-group-l1");
    expect(within(home).getByRole("button", { name: /Home/ }).getAttribute("aria-expanded")).toBe("true");
    expect(within(screen.getByTestId("backup-group-l2")).getByRole("button", { name: /Cabin/ }).getAttribute("aria-expanded")).toBe("true");
  });

  it("deletes a past identity's backups, reloads the list, and keeps the cost as it was", async () => {
    pageState.me = {
      ...pageState.me,
      estimated_month: 3.5,
      lunas: [
        {
          entry_id: "entry_1",
          name: "Home",
          billing_status: "active",
          has_card: true,
          estimated_month: 3.5,
          credit_balance_cents: 0,
          stored_bytes: 0,
          backup_purge_after: 0,
          payment_fix_url: "",
        },
      ],
    };
    listLunas
      .mockResolvedValueOnce([HOME, { ...HOME, luna_id: "l3", name: "Old box", linked: false }])
      .mockResolvedValueOnce([HOME]);
    deleteLunaBackups.mockResolvedValueOnce({ deleted: true });
    mountPage("/backups?luna=l3");

    const group = await screen.findByTestId("backup-group-l3");
    fireEvent.click(within(group).getByRole("button", { name: "Delete these backups" }));
    fireEvent.change(within(group).getByLabelText("Luna Connect password"), {
      target: { value: "secret" },
    });
    fireEvent.click(within(group).getByRole("button", { name: "Delete backups" }));

    await waitFor(() => expect(screen.queryByTestId("backup-group-l3")).toBeNull());
    expect(deleteLunaBackups).toHaveBeenCalledWith("l3", "secret");
    expect(listLunas).toHaveBeenCalledTimes(2);
    // A calm, inline confirmation; the total is a month-to-date average, so it
    // stays as it was until a later sample begins to lower it.
    expect(screen.getByTestId("backup-delete-notice")).toHaveTextContent(/are deleted\./);
    expect(screen.getByTestId("backup-monthly-cost")).toHaveTextContent("$3.50");
    expect(screen.getByTestId("backup-group-l1")).toBeTruthy();
  });

  it("hides the backup card but keeps the delete notice when the last identity is deleted", async () => {
    listLunas
      .mockResolvedValueOnce([{ ...HOME, luna_id: "l3", name: "Old box", linked: false }])
      .mockResolvedValueOnce([]);
    deleteLunaBackups.mockResolvedValueOnce({ deleted: true });
    mountPage("/backups?luna=l3");

    const group = await screen.findByTestId("backup-group-l3");
    fireEvent.click(within(group).getByRole("button", { name: "Delete these backups" }));
    fireEvent.change(within(group).getByLabelText("Luna Connect password"), {
      target: { value: "secret" },
    });
    fireEvent.click(within(group).getByRole("button", { name: "Delete backups" }));

    await waitFor(() => expect(screen.queryByTestId("backup-group-l3")).toBeNull());
    expect(screen.queryByTestId(/^backups-files-/)).toBeNull();
    expect(screen.getByTestId("backup-delete-notice")).toHaveTextContent(/are deleted\./);
  });
});
