import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { AuthProvider } from "../../context/AuthContext";
import ProtectSheet, { ProtectButton } from "./ProtectSheet";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import Toaster from "@libreloom/ui/components/common/Toaster.jsx";

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function backup(overrides = {}) {
  return {
    source_drive: "d1",
    source_drive_name: "Main",
    source_path: "photos",
    source_name: "photos",
    kind: "drive",
    state: "ok",
    status: "active",
    stop_reason: "",
    last_error: "",
    hard: false,
    first_done: true,
    created_by: "admin",
    can_delete: true,
    ...overrides,
  };
}

function offsiteBackup(overrides = {}) {
  return {
    id: "c1",
    kind: "folder",
    source_drive: "d1",
    source_drive_name: "Main",
    source_path: "photos",
    source_name: "photos",
    state: "ok",
    status: "active",
    stop_reason: "",
    last_error: "",
    last_ok_at: nowSeconds(),
    size: 0,
    can_delete: true,
    running: false,
    ...overrides,
  };
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function stubBackupApi({
  drives = [],
  backups = [],
  offsiteBackups = [],
  connect = { connect_active: false },
  onCreate,
  onRun,
  onDelete,
  onOffsiteCreate,
  onOffsiteRun,
  onOffsiteCheck,
  onOffsiteDelete,
  offsiteCreateGate,
  runReply = { status: 200, body: { done: true } },
  offsiteRunReply = { status: 200, body: { done: true } },
  deleteReply = { status: 200, body: {} },
  privateItem = { private: false, inside_private: false, mine: false, owner_name: "" },
  covered = [],
  onOldCopiesDelete,
  phrase = { set: true, set_at: 1, luna_id: "luna-1", signing_public: "sig" },
  offsiteCreateReply = null,
  onIdentity,
  onResume,
} = /** @type {{
  drives?: any[],
  backups?: any[],
  offsiteBackups?: any[],
  connect?: { connect_active: boolean, offsite_backup?: string },
  onCreate?: (body: any) => void,
  onRun?: (body: any) => void,
  onDelete?: (url: string) => void,
  onOffsiteCreate?: (body: any) => void,
  onOffsiteRun?: (url: string) => void,
  onOffsiteCheck?: (url: string) => void,
  onOffsiteDelete?: (url: string) => void,
  offsiteCreateGate?: Promise<unknown>,
  runReply?: { status: number, body: any },
  offsiteRunReply?: { status: number, body: any },
  deleteReply?: { status: number, body: any },
  privateItem?: { private: boolean, inside_private: boolean, mine: boolean, owner_name: string },
  covered?: Array<{ kind: string, target_drive: string, path: string, name: string }>,
  onOldCopiesDelete?: (url: string) => void,
  phrase?: any,
  offsiteCreateReply?: { status: number, body: any } | null,
  onIdentity?: () => void,
  onResume?: (url: string) => void,
}} */ ({})) {
  // Offsite list changes when a backup is created or deleted, like the server's does.
  const offsite = offsiteBackups.map((b) => ({ ...b }));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url, init) => {
      const u = typeof url === "string" ? url : url?.url || String(url);
      const method = init?.method || "GET";
      if (u.includes("/auth/me") || u.includes("/api/v1/auth/me")) {
        return json({ id: "1", role: "admin", username: "admin" });
      }
      if (u.includes("/setup")) {
        return json({ setup_completed: true });
      }
      if (u.startsWith("/api/v1/offsite/identity") && method === "POST") {
        onIdentity?.();
        phrase = { ...phrase, luna_id: "luna-new", signing_public: "sig-new" };
        return json({ luna_id: "luna-new", signing_public: "sig-new" });
      }
      if (u.startsWith("/api/v1/offsite/phrase")) {
        return json(phrase);
      }
      if (u.startsWith("/api/v1/private-backups/item")) {
        return json(privateItem);
      }
      if (u.startsWith("/api/v1/private-backups/old-copies") && method === "DELETE") {
        onOldCopiesDelete?.(u);
        return json({ ok: true });
      }
      if (u.startsWith("/api/v1/offsite/backups")) {
        if (method === "POST" && /\/run(\?|$)/.test(u)) {
          onOffsiteRun?.(u);
          return json(offsiteRunReply.body, offsiteRunReply.status);
        }
        if (method === "POST" && /\/check(\?|$)/.test(u)) {
          onOffsiteCheck?.(u);
          return json({ done: true });
        }
        if (method === "DELETE") {
          onOffsiteDelete?.(u);
          const id = u.split("/").pop();
          const index = offsite.findIndex((b) => b.id === id);
          if (index >= 0) offsite.splice(index, 1);
          return json(deleteReply.body, deleteReply.status);
        }
        if (method === "POST") {
          const body = JSON.parse(init?.body || "{}");
          await offsiteCreateGate;
          onOffsiteCreate?.(body);
          if (offsiteCreateReply) return json(offsiteCreateReply.body, offsiteCreateReply.status);
          const created = offsiteBackup({
            id: "c-new",
            source_drive: body.source_drive_id,
            source_path: body.source_path,
            source_name: body.source_path,
            last_ok_at: 0,
          });
          offsite.push(created);
          return json(created);
        }
        return json(offsite);
      }
      if (u.includes("/api/v1/drives") && !u.includes("/detected") && !u.includes("/files") && !u.includes("/health")) {
        return json(drives);
      }
      if (u.startsWith("/api/v1/backups/covered")) {
        return json(covered);
      }
      if (u.includes("/api/v1/backups/") && u.endsWith("/run")) {
        onRun?.(JSON.parse(init?.body || "{}"));
        return json(runReply.body, runReply.status);
      }
      if (u.includes("/api/v1/backups/") && u.endsWith("/resume") && method === "POST") {
        onResume?.(u);
        return json({ ok: true });
      }
      if (u.includes("/api/v1/backups/") && method === "DELETE") {
        onDelete?.(u);
        return json(deleteReply.body, deleteReply.status);
      }
      if (u.includes("/api/v1/backups") && method === "POST") {
        const body = JSON.parse(init?.body || "{}");
        onCreate?.(body);
        return json({ id: "b-new", ...body });
      }
      if (u.includes("/api/v1/backups")) {
        return json(backups);
      }
      if (u.includes("/api/v1/connect/status")) {
        // A linked Luna can store offsite copies unless a test says otherwise, as lunad answers.
        return json({ offsite_backup: connect.connect_active ? "ready" : "not_linked", ...connect });
      }
      return new Response("{}", { status: 500 });
    }),
  );
}

function renderSheet(props = {}, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  return render(
    <ToastProvider>
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <AuthProvider>
          <ProtectSheet driveId="d1" path="photos" onClose={() => {}} {...props} />
          <Toaster />
        </AuthProvider>
      </QueryClientProvider>
    </MemoryRouter>
    </ToastProvider>,
  );
}

describe("ProtectSheet", () => {
  it("lets an admin back up a folder onto another drive", async () => {
    const user = userEvent.setup();
    const onCreate = vi.fn();
    stubBackupApi({
      drives: [
        { id: "d1", label: "Main", mount_point: "/mnt/main" },
        { id: "d2", label: "Backup", mount_point: "/mnt/backup" },
      ],
      backups: [],
      onCreate,
    });
    renderSheet();
    expect(await screen.findByRole("heading", { name: /Back up/ })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /On other drives/i })).toBeInTheDocument();
    expect(screen.getByText(/Private items inside aren't backed up here/)).toBeInTheDocument();
    const choose = await screen.findByRole("button", { name: "Choose a drive" });
    // Dropdown sits on the inverted option panel (surface-primary), so it uses the card surface.
    expect(choose.className).toMatch(/surface-secondary/);
    expect(screen.queryByRole("button", { name: "New link" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Grant access" })).not.toBeInTheDocument();

    await user.click(choose);
    await user.click(await screen.findByRole("option", { name: "Backup" }));
    await user.click(screen.getByRole("button", { name: "Back up" }));
    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith({
        source_drive_id: "d1",
        source_path: "photos",
        target_drive_id: "d2",
      }),
    );
    expect(await screen.findByText("Backup started.")).toBeInTheDocument();
  });

  it("explains when a second drive is missing but still shows offsite", async () => {
    stubBackupApi({
      drives: [{ id: "d1", label: "Main", mount_point: "/mnt/main" }],
      backups: [],
      connect: { connect_active: false },
    });
    renderSheet();
    expect(await screen.findByText(/Plug in another drive to turn this on/i)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Offsite/i })).toBeInTheDocument();
    expect(screen.getByText(/Link this Luna to Luna Connect/)).toBeInTheDocument();
  });

  it("lists each backup and offers the drives not used yet", async () => {
    stubBackupApi({
      drives: [
        { id: "d1", label: "Main", mount_point: "/mnt/main" },
        { id: "d2", label: "Backup", mount_point: "/mnt/backup" },
        { id: "d3", label: "Archive", mount_point: "/mnt/archive" },
      ],
      backups: [
        backup({ id: "b1", target_drive: "d2", target_drive_name: "Backup", last_ok_at: nowSeconds() }),
      ],
    });
    renderSheet();
    expect(await screen.findByText(/Backed up just now/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add another drive" })).toBeInTheDocument();
    await userEvent.click(await screen.findByRole("button", { name: "Choose a drive" }));
    expect(screen.queryByRole("option", { name: "Backup" })).not.toBeInTheDocument();
    expect(await screen.findByRole("option", { name: "Archive" })).toBeInTheDocument();
  });

  it("keeps an offsite backup out of the On other drives section", async () => {
    stubBackupApi({
      drives: [
        { id: "d1", label: "Main", mount_point: "/mnt/main" },
        { id: "d2", label: "Backup", mount_point: "/mnt/backup" },
      ],
      // Even if an offsite row ever reached the drive list, it must not show as a drive backup.
      backups: [
        backup({
          id: "c1",
          kind: "offsite",
          target_drive: "",
          target_drive_name: "Unnamed drive",
          last_ok_at: 0,
          first_done: false,
        }),
      ],
      offsiteBackups: [],
    });
    renderSheet();
    const section = (await screen.findByRole("heading", { name: /On other drives/i })).closest("section");
    // The heading shows before the drive list loads, so wait for the button before checking what is absent.
    expect(await within(section).findByRole("button", { name: "Back up" })).toBeInTheDocument();
    expect(within(section).queryByText(/First backup in progress/)).not.toBeInTheDocument();
    expect(within(section).queryByText("Unnamed drive")).not.toBeInTheDocument();
  });

  it("hides the add form when every other drive already has a backup", async () => {
    stubBackupApi({
      drives: [
        { id: "d1", label: "Main", mount_point: "/mnt/main" },
        { id: "d2", label: "Backup", mount_point: "/mnt/backup" },
      ],
      backups: [backup({ id: "b1", target_drive: "d2", target_drive_name: "Backup", last_ok_at: 0, first_done: false })],
    });
    renderSheet();
    expect(await screen.findByText(/First backup in progress/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add another drive" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Choose a drive" })).not.toBeInTheDocument();
  });

  it("shows why a backup is out of date", async () => {
    stubBackupApi({
      drives: [
        { id: "d1", label: "Main", mount_point: "/mnt/main" },
        { id: "d2", label: "Backup", mount_point: "/mnt/backup" },
      ],
      backups: [
        backup({
          id: "b1",
          target_drive: "d2",
          target_drive_name: "Backup",
          last_ok_at: 0,
          last_error: "Luna can't find the drive Backup, so photos wasn't copied.",
          state: "failing",
        }),
      ],
    });
    renderSheet();
    expect(
      await screen.findByText("Luna can't find the drive Backup, so photos wasn't copied."),
    ).toBeInTheDocument();
    expect(screen.getByText("Not backed up yet.")).toBeInTheDocument();
  });

  it("says nothing extra while a backup is working", async () => {
    stubBackupApi({
      drives: [
        { id: "d1", label: "Main", mount_point: "/mnt/main" },
        { id: "d2", label: "Backup", mount_point: "/mnt/backup" },
      ],
      backups: [
        backup({ id: "b1", target_drive: "d2", target_drive_name: "Backup", last_ok_at: nowSeconds() }),
      ],
    });
    renderSheet();
    expect(await screen.findByText(/Backed up just now/)).toBeInTheDocument();
    expect(screen.queryByText(/Last full copy/)).not.toBeInTheDocument();
  });

  it("says a Back up now that finished is up to date", async () => {
    const user = userEvent.setup();
    const onRun = vi.fn();
    stubBackupApi({
      drives: [
        { id: "d1", label: "Main", mount_point: "/mnt/main" },
        { id: "d2", label: "Backup", mount_point: "/mnt/backup" },
      ],
      backups: [backup({ id: "b1", target_drive: "d2", target_drive_name: "Backup", last_ok_at: nowSeconds() })],
      onRun,
      runReply: { status: 200, body: { done: true } },
    });
    renderSheet();
    await user.click(await screen.findByRole("button", { name: "Back up now" }));
    expect(await screen.findByText("Backup is up to date.")).toBeInTheDocument();
    expect(onRun).toHaveBeenCalledWith({});
  });

  it("says when a long Back up now is still copying", async () => {
    const user = userEvent.setup();
    stubBackupApi({
      drives: [
        { id: "d1", label: "Main", mount_point: "/mnt/main" },
        { id: "d2", label: "Backup", mount_point: "/mnt/backup" },
      ],
      backups: [backup({ id: "b1", target_drive: "d2", target_drive_name: "Backup", last_ok_at: 0 })],
      runReply: { status: 200, body: { done: false } },
    });
    renderSheet();
    await user.click(await screen.findByRole("button", { name: "Back up now" }));
    expect(await screen.findByText(/Luna is still copying/)).toBeInTheDocument();
  });

  it("shows a Back up now problem on the sheet, not as a success", async () => {
    const user = userEvent.setup();
    stubBackupApi({
      drives: [
        { id: "d1", label: "Main", mount_point: "/mnt/main" },
        { id: "d2", label: "Backup", mount_point: "/mnt/backup" },
      ],
      backups: [backup({ id: "b1", target_drive: "d2", target_drive_name: "Backup", last_ok_at: 0 })],
      runReply: {
        status: 200,
        body: { done: false, problem: "Luna couldn't read the drive Main. Check it is plugged in." },
      },
    });
    renderSheet();
    await user.click(await screen.findByRole("button", { name: "Back up now" }));
    expect(
      await screen.findByText("Luna couldn't read the drive Main. Check it is plugged in."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Luna is still copying/)).not.toBeInTheDocument();
  });

  it("shows the reason when Back up now fails", async () => {
    const user = userEvent.setup();
    stubBackupApi({
      drives: [
        { id: "d1", label: "Main", mount_point: "/mnt/main" },
        { id: "d2", label: "Backup", mount_point: "/mnt/backup" },
      ],
      backups: [backup({ id: "b1", target_drive: "d2", target_drive_name: "Backup", last_ok_at: 0 })],
      runReply: { status: 409, body: { error: "Backup is full, so the copy of photos stopped." } },
    });
    renderSheet();
    await user.click(await screen.findByRole("button", { name: "Back up now" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Backup is full, so the copy of photos stopped.");
    // The refusal sits on an inverted card, so its words take that card's text color.
    expect(alert.className).toContain("text-secondary");
    expect(alert.closest(".surface-primary")).not.toBeNull();
  });

  it("offers Back up anyway for a blocked mass-delete and sends the override", async () => {
    const user = userEvent.setup();
    const onRun = vi.fn();
    stubBackupApi({
      drives: [
        { id: "d1", label: "Main", mount_point: "/mnt/main" },
        { id: "d2", label: "Backup", mount_point: "/mnt/backup" },
      ],
      backups: [
        backup({
          id: "b1",
          target_drive: "d2",
          target_drive_name: "Backup",
          hard: true,
          source_missing: true,
          last_error: "Most of the files in photos would be deleted, so Luna stopped.",
          state: "failing",
        }),
      ],
      onRun,
    });
    renderSheet();
    await user.click(await screen.findByRole("button", { name: "Back up anyway" }));
    await waitFor(() => expect(onRun).toHaveBeenCalledWith({ allow_mass_delete: true }));
  });

  it("confirms before deleting a backup and names the target drive", async () => {
    const user = userEvent.setup();
    const onDelete = vi.fn();
    stubBackupApi({
      drives: [
        { id: "d1", label: "Main", mount_point: "/mnt/main" },
        { id: "d2", label: "Backup", mount_point: "/mnt/backup" },
      ],
      backups: [backup({ id: "b1", target_drive: "d2", target_drive_name: "Backup", last_ok_at: 0 })],
      onDelete,
    });
    renderSheet();
    await user.click(await screen.findByRole("button", { name: "Delete backup" }));
    const dialog = await screen.findByRole("dialog", { name: /Delete backup\?/ });
    expect(within(dialog).getByText(/Deletes the backup and every saved copy on/)).toBeInTheDocument();
    expect(within(dialog).getByText("Backup")).toBeInTheDocument();
    expect(within(dialog).getByText(/The original files stay/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Delete backup" }));
    await waitFor(() => expect(onDelete).toHaveBeenCalledWith(expect.stringContaining("/api/v1/backups/b1")));
    expect(await screen.findByText("Backup deleted.")).toBeInTheDocument();
  });

  it("shows notes and the waiting reason when the backup drive is unplugged", async () => {
    stubBackupApi({
      drives: [{ id: "d1", label: "Main", mount_point: "/mnt/main" }],
      backups: [
        backup({
          id: "b1",
          target_drive: "d2",
          target_drive_name: "Backup",
          state: "failing",
          last_error: "Waiting: Backup isn't connected.",
          notes: ["Removed older versions to make room."],
        }),
      ],
    });
    renderSheet();
    expect(await screen.findByText("Backup isn't connected.")).toBeInTheDocument();
    expect(within(screen.getByRole("list", { name: "Backup notes" })).getByText(
      "Removed older versions to make room.",
    )).toBeInTheDocument();
    expect(screen.queryByText("Last backup failed")).not.toBeInTheDocument();
  });

  it("shows a disconnected backup as Waiting with its drive reason, never as locked", async () => {
    stubBackupApi({
      drives: [{ id: "d1", label: "Main", mount_point: "/mnt/main" }],
      backups: [
        backup({
          id: "b1",
          target_drive: "d2",
          target_drive_name: "Backup",
          state: "waiting",
          paused: null,
          waiting_reason: "Backup isn't connected.",
        }),
      ],
    });
    renderSheet();
    expect(await screen.findByText("Backup isn't connected.")).toBeInTheDocument();
    expect(screen.getAllByText("Waiting").length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText(/locked|unlocked/i)).not.toBeInTheDocument();
  });

  it("shows a backup that came back from a drive as Paused, with Resume for who may", async () => {
    const user = userEvent.setup();
    const onResume = vi.fn();
    const onRun = vi.fn();
    stubBackupApi({
      drives: [
        { id: "d1", label: "Main", mount_point: "/mnt/main" },
        { id: "d2", label: "Backup", mount_point: "/mnt/backup" },
      ],
      backups: [
        backup({ id: "b1", target_drive: "d2", target_drive_name: "Backup", status: "paused", can_resume: true }),
      ],
      onResume,
      onRun,
    });
    renderSheet();
    expect(await screen.findAllByText("Paused")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Why this backup is paused" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Back up now" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Resume" }));
    await waitFor(() => expect(onResume).toHaveBeenCalledWith(expect.stringContaining("/api/v1/backups/b1/resume")));
    expect(await screen.findByText("Backup resumed. It runs again on its schedule.")).toBeInTheDocument();
    expect(onRun).not.toHaveBeenCalled();
  });

  it("offers no Resume on a paused backup to someone who may not resume it", async () => {
    stubBackupApi({
      drives: [
        { id: "d1", label: "Main", mount_point: "/mnt/main" },
        { id: "d2", label: "Backup", mount_point: "/mnt/backup" },
      ],
      backups: [
        backup({ id: "b1", target_drive: "d2", target_drive_name: "Backup", status: "paused", can_resume: false, can_delete: false }),
      ],
    });
    renderSheet();
    expect(await screen.findAllByText("Paused")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Resume" })).not.toBeInTheDocument();
  });

  it("shows a stopped backup with its reason and only Delete", async () => {
    stubBackupApi({
      drives: [
        { id: "d1", label: "Main", mount_point: "/mnt/main" },
        { id: "d2", label: "Backup", mount_point: "/mnt/backup" },
      ],
      backups: [
        backup({
          id: "b1",
          target_drive: "d2",
          target_drive_name: "Backup",
          status: "stopped",
          stop_reason: "The Backup drive was removed from Luna.",
        }),
      ],
    });
    renderSheet();
    expect(await screen.findByText("The Backup drive was removed from Luna.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Back up now" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete backup" })).toBeInTheDocument();
  });

  it("shows an offsite backup problem offsite row", async () => {
    stubBackupApi({
      drives: [{ id: "d1", label: "Main", mount_point: "/mnt/main" }],
      connect: { connect_active: true },
      offsiteBackups: [
        offsiteBackup({
          state: "failing",
          last_ok_at: 0,
          last_error: "Offsite backup for this account is full. Remove some files, then try again.",
        }),
      ],
    });
    renderSheet();
    expect(
      await screen.findByText(
        "Offsite backup for this account is full. Remove some files, then try again.",
      ),
    ).toBeInTheDocument();
  });

  it("says First backup in progress and labels the button Backing up while an offsite run is in flight", async () => {
    stubBackupApi({
      drives: [{ id: "d1", label: "Main", mount_point: "/mnt/main" }],
      connect: { connect_active: true },
      offsiteBackups: [
        offsiteBackup({ state: "ok", last_ok_at: 0, first_done: false, running: true }),
      ],
    });
    renderSheet();
    expect(await screen.findByText("First backup in progress")).toBeInTheDocument();
    expect(screen.queryByText("Not backed up yet")).not.toBeInTheDocument();
    const button = await screen.findByRole("button", { name: "Backing up" });
    expect(button).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Back up now" })).not.toBeInTheDocument();
  });

  it("says Backing up while a later offsite backup is running", async () => {
    stubBackupApi({
      drives: [{ id: "d1", label: "Main", mount_point: "/mnt/main" }],
      connect: { connect_active: true },
      offsiteBackups: [offsiteBackup({ state: "ok", running: true })],
    });
    renderSheet();
    expect((await screen.findAllByText("Backing up")).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Backing up" })).toBeDisabled();
  });

  it("lets an admin back up a folder offsite when connected", async () => {
    const user = userEvent.setup();
    const onOffsiteCreate = vi.fn();
    stubBackupApi({
      drives: [{ id: "d1", label: "Main", mount_point: "/mnt/main" }],
      connect: { connect_active: true },
      offsiteBackups: [],
      onOffsiteCreate,
    });
    renderSheet();
    await user.click(await screen.findByRole("button", { name: "Back up offsite" }));
    await waitFor(() =>
      expect(onOffsiteCreate).toHaveBeenCalledWith({ source_drive_id: "d1", source_path: "photos" }),
    );
    expect(await screen.findByText("Offsite backup started.")).toBeInTheDocument();
  });

  it("lets an admin check an offsite backup from its details sheet", async () => {
    const user = userEvent.setup();
    const onOffsiteCheck = vi.fn();
    stubBackupApi({
      drives: [{ id: "d1", label: "Main", mount_point: "/mnt/main" }],
      connect: { connect_active: true, offsite_backup: "ready" },
      offsiteBackups: [offsiteBackup({ id: "c1" })],
      onOffsiteCheck,
    });
    renderSheet();
    await user.click(await screen.findByRole("button", { name: "Check" }));
    await waitFor(() =>
      expect(onOffsiteCheck).toHaveBeenCalledWith(expect.stringContaining("/api/v1/offsite/backups/c1/check")),
    );
    expect(await screen.findByText("Offsite backup check passed.")).toBeInTheDocument();
  });

  it("confirms before deleting an offsite backup and calls offsite delete route", async () => {
    const user = userEvent.setup();
    const onOffsiteDelete = vi.fn();
    stubBackupApi({
      drives: [{ id: "d1", label: "Main", mount_point: "/mnt/main" }],
      connect: { connect_active: true },
      offsiteBackups: [offsiteBackup({ id: "c1" })],
      onOffsiteDelete,
    });
    renderSheet();
    await user.click(await screen.findByRole("button", { name: "Delete offsite backup" }));
    const dialog = await screen.findByRole("dialog", { name: /Delete offsite backup\?/ });
    expect(within(dialog).getByText(/The original files stay/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Delete offsite backup" }));
    await waitFor(() =>
      expect(onOffsiteDelete).toHaveBeenCalledWith(expect.stringContaining("/api/v1/offsite/backups/c1")),
    );
    expect(await screen.findByText("Offsite backup deleted.")).toBeInTheDocument();
  });

  it("asks for a payment card and blocks Back up offsite while Luna Connect has none", async () => {
    stubBackupApi({
      drives: [{ id: "d1", label: "Main", mount_point: "/mnt/main" }],
      connect: { connect_active: true, offsite_backup: "no_payment" },
      offsiteBackups: [],
    });
    renderSheet();
    expect(await screen.findByText(/Add a payment card at Luna Connect/)).toBeInTheDocument();
    expect(screen.getByText("connect.luna.libreloom.org")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back up offsite" })).toBeDisabled();
  });

  it("does not ask for a card when Connect pairing is the problem", async () => {
    stubBackupApi({
      drives: [{ id: "d1", label: "Main", mount_point: "/mnt/main" }],
      connect: { connect_active: true, offsite_backup: "not_linked" },
      offsiteBackups: [],
    });
    renderSheet();
    expect(await screen.findByRole("button", { name: "Back up offsite" })).toBeDisabled();
    expect(screen.queryByText(/Add a payment card/)).not.toBeInTheDocument();
  });

  it("keeps Back up offsite disabled while it is being added, then shows offsite row", async () => {
    const user = userEvent.setup();
    /** @type {((value?: unknown) => void) | undefined} */
    let resolveCreate;
    const createGate = new Promise((resolve) => {
      resolveCreate = resolve;
    });
    stubBackupApi({
      drives: [{ id: "d1", label: "Main", mount_point: "/mnt/main" }],
      connect: { connect_active: true },
      offsiteBackups: [],
      offsiteCreateGate: createGate,
    });
    renderSheet();
    const btn = await screen.findByRole("button", { name: "Back up offsite" });
    expect(btn).not.toBeDisabled();

    await user.click(btn);

    // While in-flight, the button is loading and disabled
    expect(btn).toBeDisabled();
    expect(btn).toHaveAttribute("aria-busy", "true");

    // Complete the POST; the list refetches and offsite row replaces the button
    resolveCreate?.();

    expect(await screen.findByRole("button", { name: "Delete offsite backup" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Back up offsite" })).not.toBeInTheDocument();
    expect(screen.getByText("On")).toBeInTheDocument();
  });

  it("someone else's private item says who can back it up and hides create buttons", async () => {
    stubBackupApi({
      drives: [
        { id: "d1", label: "Main", mount_point: "/mnt/main" },
        { id: "d2", label: "Backup", mount_point: "/mnt/backup" },
      ],
      backups: [backup({ id: "b1", target_drive: "d2", target_drive_name: "Backup", can_delete: false })],
      connect: { connect_active: true },
      offsiteBackups: [offsiteBackup({ id: "c1" })],
      privateItem: { private: true, inside_private: false, mine: false, owner_name: "Sam" },
    });
    renderSheet();
    expect(await screen.findByText("Sam")).toBeInTheDocument();
    expect(screen.getByText(/can back up this item/)).toBeInTheDocument();
    // The existing drive backup still lists, without Run or Delete.
    expect(screen.getByText("Backup")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Back up now" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Delete backup" })).not.toBeInTheDocument();
    // No create controls, and offsite section is hidden.
    expect(screen.queryByText(/Back up to/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Back up" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Choose a drive" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /Offsite/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Delete offsite backup" })).not.toBeInTheDocument();
  });

  it("a folder inside your own private item can be backed up like the item", async () => {
    stubBackupApi({
      drives: [
        { id: "d1", label: "Main", mount_point: "/mnt/main" },
        { id: "d2", label: "Backup", mount_point: "/mnt/backup" },
      ],
      backups: [],
      connect: { connect_active: true },
      offsiteBackups: [],
      privateItem: { private: true, inside_private: true, mine: true, owner_name: "Max" },
      // The private item's own backup never holds this folder (db::covering_protection).
      covered: [],
    });
    renderSheet();
    expect(await screen.findByText("This folder is private, so only you can back it up.")).toBeInTheDocument();
    expect(screen.queryByText(/Included in the backup of/)).not.toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Choose a drive" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back up offsite" })).toBeInTheDocument();
  });

  it("a folder a bigger backup already holds says so and offers no backup of its own", async () => {
    stubBackupApi({
      drives: [
        { id: "d1", label: "Main", mount_point: "/mnt/main" },
        { id: "d2", label: "Backup", mount_point: "/mnt/backup" },
      ],
      backups: [],
      connect: { connect_active: true },
      offsiteBackups: [],
      covered: [
        { kind: "drive", target_drive: "d2", path: "family", name: "family" },
        { kind: "offsite", target_drive: "", path: "family", name: "family" },
      ],
    });
    renderSheet();
    expect((await screen.findAllByText("family")).length).toBe(2);
    expect(screen.getAllByText(/Included in the backup of/)).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Choose a drive" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Back up offsite" })).not.toBeInTheDocument();
  });

  it("an existing backup a bigger one has taken over shows a notice and no Back up now", async () => {
    stubBackupApi({
      drives: [
        { id: "d1", label: "Main", mount_point: "/mnt/main" },
        { id: "d2", label: "Backup", mount_point: "/mnt/backup" },
      ],
      backups: [
        backup({ id: "b1", target_drive: "d2", target_drive_name: "Backup", covered_by: { path: "family", name: "family" } }),
      ],
      offsiteBackups: [],
      covered: [{ kind: "drive", target_drive: "d2", path: "family", name: "family" }],
    });
    renderSheet();
    expect(await screen.findByText(/Included in the backup of/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Back up now" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete backup" })).toBeInTheDocument();
  });
  it("owner sees both sections and the owner line", async () => {
    stubBackupApi({
      drives: [
        { id: "d1", label: "Main", mount_point: "/mnt/main" },
        { id: "d2", label: "Backup", mount_point: "/mnt/backup" },
      ],
      backups: [],
      connect: { connect_active: true },
      offsiteBackups: [offsiteBackup({ id: "c1" })],
      privateItem: { private: true, inside_private: false, mine: true, owner_name: "Max" },
    });
    renderSheet();
    expect(await screen.findByText("This folder is private, so only you can back it up.")).toBeInTheDocument();
    expect(screen.getByText("Its offsite copy opens only with your recovery phrase. Without the phrase, it can't be restored.")).toBeInTheDocument();
    expect(screen.queryByText(/Private items inside/)).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /On other drives/i })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Offsite/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete offsite backup" })).toBeInTheDocument();
  });

  it("old phrase versions show with Remove now; confirming calls DELETE and toasts", async () => {
    const user = userEvent.setup();
    const onOldCopiesDelete = vi.fn();
    stubBackupApi({
      drives: [{ id: "d1", label: "Main", mount_point: "/mnt/main" }],
      connect: { connect_active: true },
      offsiteBackups: [
        offsiteBackup({
          id: "c1",
          old_phrase_copies: { count: 2, removed_at: Math.floor(Date.UTC(2026, 2, 3, 12) / 1000) },
        }),
      ],
      onOldCopiesDelete,
    });
    renderSheet();
    expect(await screen.findByText(/Older versions made with your old recovery phrase/)).toBeInTheDocument();
    expect(screen.getByText(/removed/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Remove now" }));
    const dialog = await screen.findByRole("dialog", { name: /Remove older offsite versions\?/ });
    expect(within(dialog).getByText(/will be gone/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(onOldCopiesDelete).toHaveBeenCalledWith(expect.stringContaining("/api/v1/private-backups/old-copies")),
    );
    expect(await screen.findByText("Luna will remove the older versions.")).toBeInTheDocument();
  });

  it("refreshes the private backup lists when a backup is created from the sheet", async () => {
    const user = userEvent.setup();
    stubBackupApi({
      drives: [
        { id: "d1", label: "Main", mount_point: "/mnt/main" },
        { id: "d2", label: "Backup", mount_point: "/mnt/backup" },
      ],
      backups: [],
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(client, "invalidateQueries");
    renderSheet({}, client);
    const choose = await screen.findByRole("button", { name: "Choose a drive" });
    await user.click(choose);
    await user.click(await screen.findByRole("option", { name: "Backup" }));
    await user.click(screen.getByRole("button", { name: "Back up" }));
    expect(await screen.findByText("Backup started.")).toBeInTheDocument();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["private-backups-summary"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["private-backups-mine"] });
  });

  it("refreshes the private backup lists when an offsite backup is deleted from the sheet", async () => {
    const user = userEvent.setup();
    stubBackupApi({
      drives: [{ id: "d1", label: "Main", mount_point: "/mnt/main" }],
      connect: { connect_active: true },
      offsiteBackups: [offsiteBackup({ id: "c1" })],
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(client, "invalidateQueries");
    renderSheet({}, client);
    await user.click(await screen.findByRole("button", { name: "Delete offsite backup" }));
    const dialog = await screen.findByRole("dialog", { name: /Delete offsite backup\?/ });
    await user.click(within(dialog).getByRole("button", { name: "Delete offsite backup" }));
    expect(await screen.findByText("Offsite backup deleted.")).toBeInTheDocument();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["private-backups-summary"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["private-backups-mine"] });
  });
});

describe("ProtectButton", () => {
  describe("starting an offsite backup with a phrase step", () => {
    const connected = { connect_active: true, offsite_backup: "ready" };

    it("starts the backup straight away when a phrase is saved, once", async () => {
      const user = userEvent.setup();
      const onOffsiteCreate = vi.fn();
      stubBackupApi({ connect: connected, onOffsiteCreate });
      renderSheet();
      await user.click(await screen.findByRole("button", { name: "Back up offsite" }));
      await waitFor(() => expect(onOffsiteCreate).toHaveBeenCalledTimes(1));
      expect(onOffsiteCreate).toHaveBeenCalledWith({ source_drive_id: "d1", source_path: "photos" });
      expect(await screen.findByText("Offsite backup started.")).toBeInTheDocument();
    });

    it("asks for a recovery phrase first when none is saved, and creates nothing", async () => {
      const user = userEvent.setup();
      const onOffsiteCreate = vi.fn();
      stubBackupApi({
        connect: connected,
        onOffsiteCreate,
        phrase: { set: false, set_at: 0, luna_id: "luna-1", signing_public: "sig" },
      });
      renderSheet();
      await user.click(await screen.findByRole("button", { name: "Back up offsite" }));
      expect(await screen.findByRole("dialog", { name: "Set up your recovery phrase" })).toBeInTheDocument();
      expect(onOffsiteCreate).not.toHaveBeenCalled();
      expect(screen.queryByText("Offsite backup started.")).not.toBeInTheDocument();
    });

    it("opens the phrase setup when Luna refuses with 409 needs_phrase anyway", async () => {
      const user = userEvent.setup();
      stubBackupApi({
        connect: connected,
        offsiteCreateReply: { status: 409, body: { error: "Set up your recovery phrase first, then start offsite backup.", code: "needs_phrase" } },
      });
      renderSheet();
      await user.click(await screen.findByRole("button", { name: "Back up offsite" }));
      expect(await screen.findByRole("dialog", { name: "Set up your recovery phrase" })).toBeInTheDocument();
      expect(screen.queryByText("Offsite backup started.")).not.toBeInTheDocument();
    });

    it("sends only one backup request on rapid clicks", async () => {
      const user = userEvent.setup();
      const onOffsiteCreate = vi.fn();
      let release = () => {};
      const gate = new Promise((resolve) => { release = () => resolve(null); });
      stubBackupApi({ connect: connected, onOffsiteCreate, offsiteCreateGate: gate });
      renderSheet();
      const button = await screen.findByRole("button", { name: "Back up offsite" });
      await user.dblClick(button);
      await user.click(button);
      release();
      await waitFor(() => expect(onOffsiteCreate).toHaveBeenCalledTimes(1));
      expect(onOffsiteCreate).toHaveBeenCalledTimes(1);
    });
  });
});
