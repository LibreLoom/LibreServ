import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import ReadingPane from "./ReadingPane.jsx";

const mocks = vi.hoisted(() => ({
  message: vi.fn(),
  stageDeletes: vi.fn(),
  saveAttachment: vi.fn(),
}));

vi.mock("../api.js", () => ({
  message: mocks.message,
  stageDeletes: mocks.stageDeletes,
  saveAttachment: mocks.saveAttachment,
  attachmentUrl: (file, id) => `/api/v1/mailbak/attachment?id=${id}`,
  rawUrl: (file, id) => `/api/v1/mailbak/message/raw?id=${id}`,
}));

vi.mock("../../FolderPickerModal.jsx", () => ({ default: () => null }));

const file = { driveId: "d1", path: "Fastmail.lunamailbak" };

const MESSAGE = {
  id: 981,
  thread: "t_ab12",
  subject: "Kitchen quote and timeline",
  from: { name: "Maria Chen", addr: "maria@chenbuilds.example" },
  to: [{ name: "Marina", addr: "marina@chenfamily.example" }],
  cc: [],
  date: 1764229000,
  folder: "Inbox",
  text: "Thanks for the call. I attached the revised quote.",
  html: null,
  attachments: [
    { id: 55, name: "quote-v2.pdf", mime: "application/pdf", size: 217088, inline: false },
  ],
  left_folder: null,
  pending_delete: false,
  thread_ids: [981],
};

function renderPane(props = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <div className="surface-primary">
          <ReadingPane file={file} id={981} canWrite {...props} />
        </div>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mocks.message.mockReset();
  mocks.stageDeletes.mockReset();
  mocks.saveAttachment.mockReset();
  mocks.message.mockResolvedValue(MESSAGE);
  mocks.stageDeletes.mockResolvedValue({ added: 1, count: 1, bytes: 217088 });
  mocks.saveAttachment.mockResolvedValue({ saved_path: "Documents/quote-v2.pdf" });
});

describe("ReadingPane", () => {
  it("asks for a message when nothing is picked", () => {
    renderPane({ id: null });

    expect(screen.getByText("Pick a message")).toBeInTheDocument();
    expect(screen.getByText("Choose a conversation to read it.")).toBeInTheDocument();
  });

  it("shows the subject, sender, body and attachments", async () => {
    renderPane();

    expect(
      await screen.findByRole("heading", { name: "Kitchen quote and timeline" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Maria Chen" })).toBeInTheDocument();
    expect(screen.getByText(/to you,/)).toBeInTheDocument();
    expect(screen.getByText(/Thanks for the call/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /quote-v2.pdf, 212 KB/ })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Export .eml" })).toBeInTheDocument();
  });

  it("loads an older message only when its fold opens", async () => {
    const olderHeader = {
      id: 980,
      subject: "Earlier note",
      from: { name: "Dev Patel", addr: "dev@patel.example" },
      date: 1764220000,
      folder: "Inbox",
    };
    mocks.message.mockImplementation(async (_file, id) =>
      id === 980
        ? {
            ...MESSAGE,
            id: 980,
            subject: "Earlier note",
            from: olderHeader.from,
            text: "The first draft.",
            attachments: [],
          }
        : {
            ...MESSAGE,
            thread_ids: [981, 980],
            thread: [
              { id: 981, from: MESSAGE.from, date: MESSAGE.date, folder: "Inbox" },
              olderHeader,
            ],
          },
    );
    renderPane();

    await screen.findByRole("heading", { name: "Kitchen quote and timeline" });
    expect(mocks.message).toHaveBeenCalledTimes(1);
    expect(mocks.message).not.toHaveBeenCalledWith(file, 980);

    fireEvent.click(screen.getByRole("button", { name: /Dev Patel/ }));
    await waitFor(() => expect(mocks.message).toHaveBeenCalledWith(file, 980));
    expect(await screen.findByText("The first draft.")).toBeInTheDocument();
  });

  it("does not list an inline image as a downloadable attachment", async () => {
    mocks.message.mockResolvedValue({
      ...MESSAGE,
      attachments: [
        ...MESSAGE.attachments,
        { id: 56, name: "logo.png", mime: "image/png", size: 10, inline: true },
      ],
    });
    renderPane();

    await screen.findByRole("heading", { name: "Kitchen quote and timeline" });
    expect(screen.getByText(/quote-v2\.pdf/)).toBeInTheDocument();
    expect(screen.queryByText("logo.png")).toBeNull();
  });

  it("names the recipients on a Sent message", async () => {
    mocks.message.mockResolvedValue({
      ...MESSAGE,
      folder: "Sent",
      to: [{ name: "Dev Patel", addr: "dev@patel.example" }],
    });
    renderPane();

    expect(await screen.findByText(/to Dev Patel,/)).toBeInTheDocument();
    expect(screen.queryByText(/to you,/)).toBeNull();
  });

  it("stages the conversation for deletion", async () => {
    renderPane();

    fireEvent.click(await screen.findByRole("button", { name: "Delete from backup" }));

    await waitFor(() =>
      expect(mocks.stageDeletes).toHaveBeenCalledWith(file, { message_ids: [981] }),
    );
  });

  it("hides the delete action from Read-only people", async () => {
    renderPane({ canWrite: false });

    expect(await screen.findByText("Kitchen quote and timeline")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Delete from backup" })).toBeNull();
  });

  it("opens the sender in People", async () => {
    const onOpenPerson = vi.fn();
    renderPane({ onOpenPerson });

    fireEvent.click(await screen.findByRole("button", { name: "Maria Chen" }));

    expect(onOpenPerson).toHaveBeenCalledWith("maria@chenbuilds.example");
  });
});
