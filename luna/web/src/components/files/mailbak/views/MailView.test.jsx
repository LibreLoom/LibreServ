import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import MailView from "./MailView.jsx";

const mocks = vi.hoisted(() => ({
  folders: vi.fn(),
  conversations: vi.fn(),
  deletes: vi.fn(),
  message: vi.fn(),
  stageDeletes: vi.fn(),
  unstageDeletes: vi.fn(),
  saveAttachment: vi.fn(),
}));

vi.mock("../api.js", () => ({
  folders: mocks.folders,
  conversations: mocks.conversations,
  deletes: mocks.deletes,
  message: mocks.message,
  stageDeletes: mocks.stageDeletes,
  unstageDeletes: mocks.unstageDeletes,
  saveAttachment: mocks.saveAttachment,
  attachmentUrl: (file, id) => `/api/v1/mailbak/attachment?id=${id}`,
  rawUrl: (file, id) => `/api/v1/mailbak/message/raw?id=${id}`,
}));

vi.mock("../../FolderPickerModal.jsx", () => ({ default: () => null }));

const file = { driveId: "d1", path: "Fastmail.lunamailbak" };

const FOLDERS = [
  { name: "Inbox", role: "inbox", selected: true, count: 12408, unread: 12 },
  { name: "Sent", role: "sent", selected: true, count: 5120, unread: 0 },
  { name: "Archive", role: "archive", selected: false, count: 24011, unread: 0 },
];

const ITEMS = [
  {
    id: 981,
    thread: "t_ab12",
    subject: "Kitchen quote and timeline",
    snippet: "Thanks for the call.",
    people: [{ name: "Maria Chen", addr: "maria@chenbuilds.example" }],
    count: 3,
    date: 1764229000,
    unread: true,
    has_attachments: true,
    folder: "Inbox",
    pending_delete: false,
  },
  {
    id: 982,
    thread: "t_cd34",
    subject: "Your invoice for November",
    snippet: "Your payment was received.",
    people: [{ name: "Fastmail", addr: "billing@fastmail.example" }],
    count: 1,
    date: 1764140000,
    unread: false,
    has_attachments: false,
    folder: "Inbox",
    pending_delete: false,
  },
];

const MESSAGE = {
  id: 981,
  thread: "t_ab12",
  subject: "Kitchen quote and timeline",
  from: { name: "Maria Chen", addr: "maria@chenbuilds.example" },
  to: [{ name: "Marina", addr: "marina@chenfamily.example" }],
  cc: [],
  date: 1764229000,
  folder: "Inbox",
  text: "Thanks for the call.",
  html: null,
  attachments: [],
  left_folder: null,
  pending_delete: false,
  thread_ids: [981],
};

function renderView(props = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <div className="surface-primary">
          <MailView file={file} canWrite {...props} />
        </div>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

function stubPhone() {
  return vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }));
}

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.folders.mockResolvedValue(FOLDERS);
  mocks.conversations.mockResolvedValue({ total: ITEMS.length, items: ITEMS });
  mocks.deletes.mockResolvedValue({ message_ids: [], count: 0, bytes: 0 });
  mocks.message.mockResolvedValue(MESSAGE);
  mocks.stageDeletes.mockResolvedValue({ added: 1, count: 1, bytes: 0 });
  mocks.unstageDeletes.mockResolvedValue({});
  mocks.saveAttachment.mockResolvedValue({ saved_path: "Documents/quote.pdf" });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("MailView", () => {
  it("shows folders, conversations and an empty reading pane on a wide screen", async () => {
    renderView();

    expect(await screen.findByText("Inbox")).toBeInTheDocument();
    expect(screen.getByText("Sent")).toBeInTheDocument();
    expect(screen.queryByText("Archive")).toBeNull();
    expect(await screen.findByText("Kitchen quote and timeline")).toBeInTheDocument();
    expect(screen.getByText("Pick a message")).toBeInTheDocument();
    expect(
      screen.getByText("Only the folders you picked in Settings are listed."),
    ).toBeInTheDocument();
  });

  it("opens the selected conversation in the reading pane", async () => {
    renderView();

    fireEvent.click(await screen.findByText("Kitchen quote and timeline"));

    expect(
      await screen.findByRole("heading", { name: "Kitchen quote and timeline" }),
    ).toBeInTheDocument();
    expect(screen.getByText(/to you,/)).toBeInTheDocument();
    // The list row also shows the snippet, so pick the message text itself.
    expect(screen.getByText(/Thanks for the call/, { selector: "pre" })).toBeInTheDocument();
  });

  it("starts from a cross-view sender and year filter", async () => {
    renderView({
      params: { from: "maria@chenbuilds.example", from_name: "Maria Chen", year: "2026" },
    });

    expect(await screen.findByText("From: Maria Chen")).toBeInTheDocument();
    expect(screen.getByText("Year: 2026")).toBeInTheDocument();
  });

  it("stacks the list and the message on a phone with a Back control", async () => {
    stubPhone();
    renderView();

    fireEvent.click(await screen.findByText("Kitchen quote and timeline"));

    expect(
      await screen.findByRole("heading", { name: "Kitchen quote and timeline" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));

    expect(await screen.findByText("Your invoice for November")).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: "Kitchen quote and timeline" }),
    ).toBeNull();
  });

  it("keeps the first phone page still and fades only a page change", async () => {
    stubPhone();
    renderView();

    const row = await screen.findByText("Kitchen quote and timeline");
    const list = document.querySelector('[data-slot="mail-page"]');
    expect(list).toHaveAttribute("data-page", "list");
    expect(list).not.toHaveClass("m-page-enter");

    // The row click is a page change: the message page enters.
    fireEvent.click(row);
    expect(
      await screen.findByRole("heading", { name: "Kitchen quote and timeline" }),
    ).toBeInTheDocument();
    expect(document.querySelector('[data-slot="mail-page"]')).toHaveAttribute("data-page", "reading");
    expect(document.querySelector('[data-slot="mail-page"]')).toHaveClass("m-page-enter");

    // And Back is the second direction: the list enters.
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await screen.findByText("Your invoice for November");
    expect(document.querySelector('[data-slot="mail-page"]')).toHaveAttribute("data-page", "list");
    expect(document.querySelector('[data-slot="mail-page"]')).toHaveClass("m-page-enter");
  });
});
