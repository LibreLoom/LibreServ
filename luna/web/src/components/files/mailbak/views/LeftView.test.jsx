import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import LeftView from "./LeftView.jsx";

const mocks = vi.hoisted(() => ({
  left: vi.fn(),
  folders: vi.fn(),
  deletes: vi.fn(),
  message: vi.fn(),
  stageDeletes: vi.fn(),
  unstageDeletes: vi.fn(),
  saveAttachment: vi.fn(),
}));

vi.mock("../api.js", () => ({
  left: mocks.left,
  folders: mocks.folders,
  deletes: mocks.deletes,
  message: mocks.message,
  stageDeletes: mocks.stageDeletes,
  unstageDeletes: mocks.unstageDeletes,
  saveAttachment: mocks.saveAttachment,
  rawUrl: (_file, id) => `/api/v1/mailbak/message/raw?id=${id}`,
  attachmentUrl: (_file, id) => `/api/v1/mailbak/attachment?id=${id}`,
}));

vi.mock("../../FolderPickerModal.jsx", () => ({ default: () => null }));

const FILE = { driveId: "d1", path: "Fastmail.lunamailbak" };

const LEFT_PAGE = {
  total: 214,
  items: [
    {
      id: 700,
      from_name: "Landlord",
      from_addr: "landlord@orchard.example",
      subject: "Notice of rent change",
      folder: "Inbox",
      left_at: 1759500000,
      pending_delete: false,
    },
    {
      id: 701,
      from_name: "Dev Patel",
      from_addr: "dev@patelbuilds.example",
      subject: "Old trip plan",
      folder: "Archive",
      left_at: 1758200000,
      pending_delete: true,
    },
  ],
};

const MESSAGE = {
  id: 700,
  thread: "t_left_700",
  subject: "Notice of rent change",
  from: { name: "Landlord", addr: "landlord@orchard.example" },
  to: [{ name: "Marina", addr: "marina@chenfamily.example" }],
  cc: [],
  date: 1759000000,
  folder: "Inbox",
  text: "The rent changes from the next quarter. The new amount is in the letter.",
  html: null,
  attachments: [
    { id: 55, name: "letter.pdf", mime: "application/pdf", size: 102400, inline: false },
  ],
  left_folder: { folder: "Inbox", at: 1759500000 },
  pending_delete: false,
};

function renderView(props = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <LeftView file={FILE} canWrite {...props} />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mocks.left.mockReset();
  mocks.folders.mockReset();
  mocks.deletes.mockReset();
  mocks.message.mockReset();
  mocks.stageDeletes.mockReset();
  mocks.unstageDeletes.mockReset();
  mocks.saveAttachment.mockReset();

  mocks.left.mockResolvedValue(LEFT_PAGE);
  mocks.folders.mockResolvedValue([
    { name: "Inbox", role: "inbox", selected: true, count: 12408, unread: 12 },
    { name: "Archive", role: "archive", selected: true, count: 900, unread: 0 },
  ]);
  mocks.deletes.mockResolvedValue({ message_ids: [701], count: 1, bytes: 102400 });
  mocks.message.mockResolvedValue(MESSAGE);
  mocks.stageDeletes.mockResolvedValue({ added: 1, count: 1, bytes: 102400 });
  mocks.unstageDeletes.mockResolvedValue({ count: 0, bytes: 0 });
  mocks.saveAttachment.mockResolvedValue({ saved_path: "Documents/letter.pdf" });
});

describe("LeftView", () => {
  it("lists the messages that left their folders", async () => {
    renderView();

    expect(await screen.findByText("Landlord")).toBeInTheDocument();
    expect(screen.getByText("214 messages moved or deleted")).toBeInTheDocument();
    expect(
      screen.getByText("Removed from a folder on the server. They are safe here."),
    ).toBeInTheDocument();
    expect(screen.getByText("Notice of rent change")).toBeInTheDocument();
    expect(screen.getByText("Dev Patel")).toBeInTheDocument();
    expect(screen.getByText("Archive")).toBeInTheDocument();
    expect(screen.getByText("1 message will be deleted when you save")).toBeInTheDocument();
  });

  it("shows the empty state when nothing moved or was deleted", async () => {
    mocks.left.mockResolvedValue({ total: 0, items: [] });
    renderView();

    expect(await screen.findByText("Nothing moved or deleted")).toBeInTheDocument();
    expect(
      screen.getByText("Mail you move or delete on the server shows up here."),
    ).toBeInTheDocument();
  });

  it("uses a filtered empty state", async () => {
    mocks.left.mockResolvedValue({ total: 0, items: [] });
    renderView();

    fireEvent.click(await screen.findByRole("button", { name: "Folder" }));
    fireEvent.click(await screen.findByRole("option", { name: "Archive" }));
    expect(
      await screen.findByText("Nothing moved or deleted in this view"),
    ).toBeInTheDocument();
  });

  it("opens a message and stages it after asking", async () => {
    renderView();

    fireEvent.click(await screen.findByRole("button", { name: /Landlord/ }));

    const dialog = await screen.findByRole("dialog", { name: "Notice of rent change" });
    expect(
      within(dialog).getByText(/The rent changes from the next quarter/),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole("link", { name: "Export .eml" })).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: "Delete from backup" }));

    const confirm = await screen.findByRole("dialog", { name: "Delete from backup?" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Delete from backup" }));

    await waitFor(() =>
      expect(mocks.stageDeletes).toHaveBeenCalledWith(FILE, { message_ids: [700] }),
    );
  });

  it("deletes every left message after asking", async () => {
    renderView();

    fireEvent.click(await screen.findByRole("button", { name: "Delete all from backup" }));

    const confirm = await screen.findByRole("dialog", { name: "Delete from backup?" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Delete from backup" }));

    await waitFor(() =>
      expect(mocks.stageDeletes).toHaveBeenCalledWith(FILE, {
        left: true,
        folder: "",
        year: 0,
      }),
    );
  });

  it("deletes only the filtered view", async () => {
    renderView();

    fireEvent.click(await screen.findByRole("button", { name: "Folder" }));
    fireEvent.click(await screen.findByRole("option", { name: "Archive" }));
    // Choosing a folder refetches the list; the header, its button and the
    // rows stay on screen while the new view loads.
    fireEvent.click(await screen.findByRole("button", { name: "Delete all in this view" }));

    const confirm = await screen.findByRole("dialog", { name: "Delete from backup?" });
    expect(within(confirm).getByText(/All 214 messages in this view/)).toBeInTheDocument();
    fireEvent.click(within(confirm).getByRole("button", { name: "Delete from backup" }));

    await waitFor(() =>
      expect(mocks.stageDeletes).toHaveBeenCalledWith(FILE, {
        left: true,
        folder: "Archive",
        year: 0,
      }),
    );
  });

  it("takes the staged deletes back out from the banner", async () => {
    renderView();

    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));

    await waitFor(() => expect(mocks.unstageDeletes).toHaveBeenCalledWith(FILE, { left: true }));
  });

  it("hides the delete actions from Read-only people", async () => {
    renderView({ canWrite: false });

    expect(await screen.findByText("Landlord")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Delete all from backup" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Landlord/ }));

    const dialog = await screen.findByRole("dialog", { name: "Notice of rent change" });
    expect(within(dialog).queryByRole("button", { name: "Delete from backup" })).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Save to Files" })).toBeInTheDocument();
  });
});
