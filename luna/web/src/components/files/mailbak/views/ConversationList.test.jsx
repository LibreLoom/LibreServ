import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import ConversationList from "./ConversationList.jsx";

const mocks = vi.hoisted(() => ({
  conversations: vi.fn(),
  deletes: vi.fn(),
  unstageDeletes: vi.fn(),
}));

vi.mock("../api.js", () => ({
  conversations: mocks.conversations,
  deletes: mocks.deletes,
  unstageDeletes: mocks.unstageDeletes,
}));

const file = { driveId: "d1", path: "Fastmail.lunamailbak" };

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
    pending_delete: true,
  },
];

/** A list that keeps its own filters, so a control click really moves the page. */
function StatefulConversationList(props) {
  const [filters, setFilters] = useState(/** @type {Record<string, any>} */ ({}));
  return (
    <ConversationList
      {...props}
      filters={filters}
      onFilters={(patch) => setFilters((current) => ({ ...current, ...patch }))}
    />
  );
}

function renderList(props = {}, { stateful = false } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const List = stateful ? StatefulConversationList : ConversationList;
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <div className="surface-primary">
          <List file={file} folder="Inbox" {...props} />
        </div>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mocks.conversations.mockReset();
  mocks.deletes.mockReset();
  mocks.unstageDeletes.mockReset();
  mocks.conversations.mockResolvedValue({ total: ITEMS.length, items: ITEMS });
  mocks.deletes.mockResolvedValue({ message_ids: [], count: 0, bytes: 0 });
  mocks.unstageDeletes.mockResolvedValue({});
});

describe("ConversationList", () => {
  it("shows a row per conversation with sender, subject and snippet", async () => {
    renderList();

    expect(await screen.findByText("Maria Chen")).toBeInTheDocument();
    expect(screen.getByText("Kitchen quote and timeline")).toBeInTheDocument();
    expect(screen.getByText("Thanks for the call.")).toBeInTheDocument();
    expect(screen.getByText("unread")).toBeInTheDocument();
    expect(screen.getByText("Has attachments")).toBeInTheDocument();
    expect(screen.getByText("3")).toBeInTheDocument();
  });

  it("strikes a row that is staged for deletion", async () => {
    renderList();

    const name = await screen.findByText("Fastmail");
    expect(name.closest(".line-through")).not.toBeNull();
    expect(screen.getByText("Deleted from this backup when you save")).toBeInTheDocument();
  });

  it("selects a conversation", async () => {
    const onSelect = vi.fn();
    renderList({ onSelect });

    fireEvent.click(await screen.findByText("Maria Chen"));

    expect(onSelect).toHaveBeenCalledWith(981);
  });

  it("switches to a flat message list", async () => {
    const onFilters = vi.fn();
    renderList({ onFilters });

    fireEvent.click(await screen.findByRole("radio", { name: "Flat list" }));

    expect(onFilters).toHaveBeenCalledWith({ flat: true });
  });

  it("slides the flat list in as its own page", async () => {
    renderList({}, { stateful: true });

    expect(await screen.findByText("Maria Chen")).toBeInTheDocument();
    expect(document.querySelector('[data-slide-page="conversations"]')).not.toBeNull();

    fireEvent.click(screen.getByRole("radio", { name: "Flat list" }));

    // The new page is a page of the control, not the same rows in place.
    await waitFor(() => {
      expect(document.querySelector('[data-slide-page="flat"]')).toHaveTextContent("Maria Chen");
    });
    const leaving = document.querySelector('[data-slide-page="conversations"]');
    if (leaving) expect(leaving).toHaveAttribute("inert");
  });

  it("shows the empty state when the folder has no mail", async () => {
    mocks.conversations.mockResolvedValue({ total: 0, items: [] });
    // No folder or search picked: this is the backup's own empty state, not
    // the "nothing matches your filter" one.
    renderList({ folder: "" });

    expect(await screen.findByText("Nothing here yet")).toBeInTheDocument();
    expect(screen.getByText("Mail shows up after the first backup finishes.")).toBeInTheDocument();
  });

  it("uses a filtered empty state when a search has no hits", async () => {
    mocks.conversations.mockResolvedValue({ total: 0, items: [] });
    renderList({ filters: { q: "zzz" } });

    expect(await screen.findByText("No mail matches")).toBeInTheDocument();
    expect(
      screen.getByText("Try a different search, or clear a folder or year filter."),
    ).toBeInTheDocument();
  });
});
