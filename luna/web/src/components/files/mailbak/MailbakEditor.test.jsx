import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import MailbakEditor from "./MailbakEditor.jsx";

const mocks = vi.hoisted(() => ({
  useStatus: vi.fn(),
  useSetupProgress: vi.fn(),
  useDeletes: vi.fn(),
  useSyncNow: vi.fn(),
  invalidateAll: vi.fn(),
  commitDeletes: vi.fn(),
  onRegisterSave: vi.fn(),
  onSaveStateChange: vi.fn(),
  onSaved: vi.fn(),
  onMenuItems: vi.fn(),
  startSync: vi.fn(),
}));

vi.mock("./queries.js", () => ({
  useStatus: mocks.useStatus,
  useSetupProgress: mocks.useSetupProgress,
  useDeletes: mocks.useDeletes,
  useSyncNow: mocks.useSyncNow,
  invalidateAll: mocks.invalidateAll,
}));

vi.mock("./api.js", () => ({
  commitDeletes: mocks.commitDeletes,
}));

vi.mock("./Wizard.jsx", () => ({
  default: ({ initialProgress }) => (
    <div
      data-testid="wizard-screen"
      data-progress={initialProgress?.current_step || ""}
    >
      Wizard screen
    </div>
  ),
}));

vi.mock("./MailbakShell.jsx", () => ({
  default: ({ status, settingsOpen, onSettingsOpenChange, searchInputRef }) => (
    <div data-testid="shell-screen">
      <span>{`state:${status.state}`}</span>
      <span>{`settings:${settingsOpen ? "open" : "closed"}`}</span>
      <button type="button" onClick={() => onSettingsOpenChange(true)}>
        Shell open settings
      </button>
      <input ref={searchInputRef} aria-label="Shell search" />
    </div>
  ),
}));

const FILE = { driveId: "d1", path: "Fastmail.lunamailbak" };

const READY = {
  state: "ready",
  running: false,
  last_sync_at: 1764400000,
  counts: { messages: 48212, left: 214 },
  problem: null,
};

const START_SYNC = mocks.startSync;

function statusResult(data, overrides = {}) {
  return {
    data,
    isPending: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
    ...overrides,
  };
}

function mockStatus(data, overrides = {}) {
  mocks.useStatus.mockReturnValue(statusResult(data, overrides));
}

function renderEditor(props = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MailbakEditor
          driveId={FILE.driveId}
          path={FILE.path}
          name="Fastmail.lunamailbak"
          canWrite
          onSaved={mocks.onSaved}
          onRegisterSave={mocks.onRegisterSave}
          onSaveStateChange={mocks.onSaveStateChange}
          onMenuItems={mocks.onMenuItems}
          {...props}
        />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

function lastMenuItems() {
  const calls = mocks.onMenuItems.mock.calls;
  return calls.length ? calls[calls.length - 1][0] : null;
}

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.useSetupProgress.mockReturnValue({
    data: undefined,
    isPending: false,
    isError: false,
  });
  mocks.useDeletes.mockReturnValue({ data: { count: 0 } });
  mocks.useSyncNow.mockReturnValue({ mutate: START_SYNC });
  mocks.invalidateAll.mockResolvedValue(undefined);
  mocks.commitDeletes.mockResolvedValue({ removed: 2, freed_bytes: 1024 });
});

describe("MailbakEditor", () => {
  it("shows the setup wizard instead of the shell until setup finishes", () => {
    mockStatus({ state: "setup" });
    renderEditor();

    expect(screen.getByTestId("wizard-screen")).toBeInTheDocument();
    expect(screen.queryByTestId("shell-screen")).toBeNull();
  });

  it("holds the editor while saved setup progress loads", () => {
    mockStatus({ state: "setup" });
    mocks.useSetupProgress.mockReturnValue({
      data: undefined,
      isPending: true,
      isError: false,
    });
    renderEditor();

    expect(
      screen.getByRole("status", { name: "Opening Fastmail.lunamailbak" }),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("wizard-screen")).toBeNull();
  });

  it("opens the wizard at its saved step", () => {
    mockStatus({ state: "setup" });
    mocks.useSetupProgress.mockReturnValue({
      data: { current_step: "folders", step_data: { address: "maria@example.com" } },
      isPending: false,
      isError: false,
    });
    renderEditor();

    expect(screen.getByTestId("wizard-screen")).toHaveAttribute(
      "data-progress",
      "folders",
    );
  });

  it("keeps the shell open when the backup lost its credential", () => {
    mockStatus({ state: "reconnect" });
    renderEditor();

    expect(screen.getByTestId("shell-screen")).toBeInTheDocument();
    expect(screen.getByText("state:reconnect")).toBeInTheDocument();
  });

  it("keeps Save and Settings but disables Sync now after a lost sign-in", async () => {
    mockStatus({ state: "reconnect" });
    renderEditor();

    await waitFor(() => expect(lastMenuItems()).not.toBeNull());
    const items = lastMenuItems();
    expect(items.map((item) => item.label)).toEqual(["Settings", "Sync now"]);
    expect(items.find((item) => item.value === "sync")).toMatchObject({
      disabled: true,
      note: "Sign in first",
    });

    await waitFor(() => expect(mocks.onRegisterSave).toHaveBeenCalled());
    expect(typeof mocks.onRegisterSave.mock.calls.at(-1)[0]).toBe("function");
  });

  it("shows the shell once the backup is ready", () => {
    mockStatus(READY);
    renderEditor();

    expect(screen.getByTestId("shell-screen")).toBeInTheDocument();
    expect(screen.getByText("state:ready")).toBeInTheDocument();
  });

  it("keeps the loader up while the status is still coming", () => {
    mockStatus(undefined, { isPending: true });
    renderEditor();

    expect(screen.getByRole("status", { name: "Opening Fastmail.lunamailbak" })).toBeInTheDocument();
  });

  it("opens the wizard when Luna answers that the backup is not set up", () => {
    const error = Object.assign(new Error("Finish setting up this backup first."), {
      code: "not_set_up",
      status: 409,
    });
    mockStatus(undefined, { isError: true, error });
    renderEditor();

    expect(screen.getByTestId("wizard-screen")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(screen.queryByText("Finish setting up this backup first.")).toBeNull();
  });

  it("offers Retry when the status cannot load", () => {
    const refetch = vi.fn();
    mockStatus(undefined, { isError: true, error: new Error("offline"), refetch });
    renderEditor();

    expect(screen.getByText("offline")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(refetch).toHaveBeenCalled();
  });

  it("registers a save that commits the staged deletes", async () => {
    mockStatus(READY);
    renderEditor();

    await waitFor(() => expect(mocks.onRegisterSave).toHaveBeenCalled());
    const save = mocks.onRegisterSave.mock.calls.at(-1)[0];
    expect(typeof save).toBe("function");

    await save();

    expect(mocks.commitDeletes).toHaveBeenCalledWith(FILE);
    expect(mocks.onSaveStateChange).toHaveBeenCalledWith(false);
    expect(mocks.onSaved).toHaveBeenCalled();
  });

  it("marks the backup dirty while deletes are staged", async () => {
    mocks.useDeletes.mockReturnValue({ data: { count: 3 } });
    mockStatus(READY);
    renderEditor();

    await waitFor(() => expect(mocks.onSaveStateChange).toHaveBeenCalledWith(true));
  });

  it("keeps Save for a paused backup, which still stages and commits deletes", async () => {
    mockStatus({ ...READY, state: "paused" });
    renderEditor();

    await waitFor(() => expect(mocks.onRegisterSave).toHaveBeenCalled());
    expect(typeof mocks.onRegisterSave.mock.calls.at(-1)[0]).toBe("function");
  });

  it("adds Settings and Sync now to the phone menu", async () => {
    mockStatus(READY);
    renderEditor();

    await waitFor(() => expect(lastMenuItems()).not.toBeNull());
    expect(lastMenuItems().map((item) => item.label)).toEqual(["Settings", "Sync now"]);
  });

  it("leaves Sync now out for a Read-only person", async () => {
    mockStatus(READY);
    renderEditor({ canWrite: false });

    await waitFor(() => expect(lastMenuItems()).not.toBeNull());
    expect(lastMenuItems().map((item) => item.label)).toEqual(["Settings"]);
  });

  it("opens Settings from the phone menu", async () => {
    mockStatus(READY);
    renderEditor();
    await waitFor(() => expect(lastMenuItems()).not.toBeNull());

    const settings = lastMenuItems().find((item) => item.value === "settings");
    act(() => settings.onSelect());

    expect(await screen.findByText("settings:open")).toBeInTheDocument();
  });

  it("starts a sync from the phone menu", async () => {
    mockStatus(READY);
    renderEditor();
    await waitFor(() => expect(lastMenuItems()).not.toBeNull());

    const sync = lastMenuItems().find((item) => item.value === "sync");
    sync.onSelect();

    expect(START_SYNC).toHaveBeenCalled();
  });
});
