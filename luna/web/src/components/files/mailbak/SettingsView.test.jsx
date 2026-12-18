import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import SettingsView from "./SettingsView.jsx";

const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(),
  putSettings: vi.fn(),
  folders: vi.fn(),
  storage: vi.fn(),
  compact: vi.fn(),
  syncNow: vi.fn(),
  stopSyncing: vi.fn(),
  setCredentials: vi.fn(),
  setupTest: vi.fn(),
  checkAddress: vi.fn(),
}));

vi.mock("./api.js", () => ({
  getSettings: mocks.getSettings,
  putSettings: mocks.putSettings,
  folders: mocks.folders,
  storage: mocks.storage,
  compact: mocks.compact,
  syncNow: mocks.syncNow,
  stopSyncing: mocks.stopSyncing,
  setCredentials: mocks.setCredentials,
  setupTest: mocks.setupTest,
  checkAddress: mocks.checkAddress,
}));

const FILE = { driveId: "d1", path: "Fastmail.lunamailbak" };

const STATUS = {
  state: "ready",
  address: "maria@chenfamily.example",
  provider: "fastmail",
  provider_name: "Fastmail",
  signin: "app_password",
  last_sync_at: 1764400000,
  running: false,
  next_run_at: 1764403600,
  counts: { messages: 48212, attachments: 9730, folders: 9, people: 412, left: 214, events: 31 },
  problem: null,
  pending_deletes: 0,
  can_edit: true,
};

const SETTINGS = {
  folders: ["Inbox", "Sent"],
  schedule: "1h",
  paused: false,
  index_search: true,
  index_ocr: true,
  index_photos: true,
};

const STORAGE = {
  file_bytes: 13314398208,
  reclaimable_bytes: 1181116006,
  messages: 48212,
  attachments: 9730,
  rows: [],
};

const FOLDERS = [
  { name: "Inbox", role: "inbox", selected: true, count: 12408, unread: 12 },
  { name: "Sent", role: "sent", selected: true, count: 5120, unread: 0 },
  { name: "Archive", role: "archive", selected: false, count: 24011, unread: 0 },
];

function renderSettings(props = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <SettingsView file={FILE} canWrite status={STATUS} onBack={vi.fn()} {...props} />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.getSettings.mockResolvedValue(SETTINGS);
  mocks.putSettings.mockResolvedValue({ ok: true });
  mocks.folders.mockResolvedValue(FOLDERS);
  mocks.storage.mockResolvedValue(STORAGE);
  mocks.compact.mockResolvedValue({ freed_bytes: 1181116006 });
  mocks.stopSyncing.mockResolvedValue({ ok: true });
  mocks.setCredentials.mockResolvedValue({ ok: true });
  mocks.setupTest.mockResolvedValue({ steps: [], folders: [] });
  mocks.checkAddress.mockResolvedValue({ help: null, warning: null });
});

describe("SettingsView", () => {
  it("shows the account, the folder switches and the file size", async () => {
    renderSettings();

    expect(await screen.findByText("maria@chenfamily.example")).toBeTruthy();
    expect(screen.getByText("Connected")).toBeTruthy();
    expect(screen.getByText("Fastmail")).toBeTruthy();
    expect(screen.getByText("Last successful check")).toBeTruthy();
    expect(screen.getByText("12.4 GB")).toBeTruthy();
    expect(screen.getByText("48,212")).toBeTruthy();
    expect(screen.getByText("214")).toBeTruthy();
    expect(screen.getByText("Free up space")).toBeTruthy();
    expect(await screen.findByRole("switch", { name: "Inbox" })).toBeChecked();
    expect(screen.getByRole("switch", { name: "Archive" })).not.toBeChecked();
    expect(
      screen.getByRole("switch", { name: "Search this backup from anywhere" }),
    ).toBeChecked();
  });

  it("puts the account and file tables on an inset card", async () => {
    renderSettings();
    await screen.findByText("maria@chenfamily.example");

    for (const label of [
      "maria@chenfamily.example",
      "Last successful check",
      "Size",
      "Messages",
      "Deleted, not yet freed",
    ]) {
      expect(screen.getByText(label).closest('[data-slot="inset-row"]')).not.toBeNull();
    }
  });

  it("saves a switch change after a short pause", async () => {
    renderSettings();
    await screen.findByText("maria@chenfamily.example");

    fireEvent.click(screen.getByRole("switch", { name: "Read text in attachments" }));

    await waitFor(() => expect(mocks.putSettings).toHaveBeenCalledTimes(1));
    expect(mocks.putSettings).toHaveBeenCalledWith(
      FILE,
      expect.objectContaining({
        folders: ["Inbox", "Sent"],
        schedule: "1h",
        paused: false,
        index_search: true,
        index_ocr: false,
        index_photos: true,
      }),
    );
  });

  it("shows a failed check as needs attention, not connected", async () => {
    renderSettings({
      status: {
        ...STATUS,
        problem: {
          code: "cannot_reach_server",
          message: "Could not reach imap.fastmail.example.",
        },
      },
    });

    expect(await screen.findByText("Needs attention")).toBeInTheDocument();
    expect(screen.getByText("Could not reach imap.fastmail.example.")).toBeInTheDocument();
    expect(screen.queryByText("Connected")).toBeNull();
  });

  it("hides every mutating control from a Read-only person", async () => {
    renderSettings({ canWrite: false });
    await screen.findByText("maria@chenfamily.example");

    expect(screen.queryByRole("button", { name: "Change app password" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Test connection" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Free up space" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Stop syncing" })).toBeNull();
    expect(
      screen.getByRole("switch", { name: "Search this backup from anywhere" }),
    ).toBeDisabled();
  });

  it("offers to sign in again after a lost credential", async () => {
    renderSettings({
      status: {
        ...STATUS,
        state: "reconnect",
        problem: { code: "needs_reconnect", message: "This backup needs to sign in again." },
      },
    });

    expect(await screen.findByText("Needs sign-in")).toBeInTheDocument();
    const signIn = screen.getByRole("button", { name: "Sign in again" });
    expect(screen.getByRole("button", { name: "Sync" })).toBeDisabled();
    fireEvent.click(signIn);
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });

  it("saves a new app password from the sign-in dialog", async () => {
    renderSettings();
    await screen.findByText("maria@chenfamily.example");

    fireEvent.click(screen.getByRole("button", { name: "Change app password" }));
    const dialog = await screen.findByRole("dialog");

    fireEvent.change(within(dialog).getByLabelText("App password"), {
      target: { value: "new-app-pass" },
    });
    const save = within(dialog).getByRole("button", { name: "Save" });
    expect(save).toBeDisabled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Test connection" }));
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save);

    await waitFor(() =>
      expect(mocks.setCredentials).toHaveBeenCalledWith(FILE, { password: "new-app-pass" }),
    );
  });

  it("does not save a password the server refused", async () => {
    mocks.setupTest.mockRejectedValueOnce(
      Object.assign(new Error("The server said no. Check the password."), {
        code: "sign_in_refused",
        data: { steps: [] },
      }),
    );
    renderSettings();
    await screen.findByText("maria@chenfamily.example");

    fireEvent.click(screen.getByRole("button", { name: "Change app password" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("App password"), {
      target: { value: "wrong" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Test connection" }));

    expect(await within(dialog).findByText(/server said no/i)).toBeInTheDocument();
    expect(mocks.setCredentials).not.toHaveBeenCalled();
    expect(within(dialog).getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("does not resume a stopped backup when another setting changes", async () => {
    mocks.stopSyncing.mockImplementation(async () => {
      mocks.getSettings.mockResolvedValue({ ...SETTINGS, paused: true });
      return { ok: true };
    });
    renderSettings();
    await screen.findByText("maria@chenfamily.example");

    fireEvent.click(screen.getByRole("button", { name: "Stop syncing" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Stop syncing" }));
    await waitFor(() => expect(mocks.stopSyncing).toHaveBeenCalledWith(FILE));

    fireEvent.click(screen.getByRole("switch", { name: "Read text in attachments" }));
    await waitFor(() => expect(mocks.putSettings).toHaveBeenCalled());
    expect(mocks.putSettings).toHaveBeenLastCalledWith(
      FILE,
      expect.objectContaining({ paused: true, index_ocr: false }),
    );
  });

  it("stops syncing only after the confirmation", async () => {
    renderSettings();
    await screen.findByText("maria@chenfamily.example");

    fireEvent.click(screen.getByRole("button", { name: "Stop syncing" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Stop syncing" }));

    await waitFor(() => expect(mocks.stopSyncing).toHaveBeenCalledWith(FILE));
  });
});
