import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import * as api from "../api.js";
import StorageView from "./StorageView.jsx";

const FILE = { driveId: "d1", path: "Fastmail.lunamailbak" };

const BY_SENDER = {
  file_bytes: 13314398208,
  reclaimable_bytes: 1181116006,
  messages: 48212,
  attachments: 9730,
  rows: [
    {
      key: "offers@shopright.example",
      label: "ShopRight Deals",
      count: 1203,
      bytes: 406847488,
      pending_delete: false,
    },
    {
      key: "news@dailybrief.example",
      label: "The Daily Brief",
      count: 1840,
      bytes: 222298112,
      pending_delete: false,
    },
  ],
};

const BY_YEAR = {
  ...BY_SENDER,
  rows: [{ key: "2026", label: "2026", count: 18240, bytes: 3565158400, pending_delete: false }],
};

const LARGEST = {
  ...BY_SENDER,
  rows: [
    {
      key: "981",
      label: "Kitchen quote and timeline",
      count: 1,
      bytes: 217088,
      pending_delete: false,
    },
  ],
};

vi.mock("../api.js", () => ({
  storage: vi.fn(),
  deletes: vi.fn(),
  stageDeletes: vi.fn().mockResolvedValue({ added: 1, count: 1, bytes: 217088 }),
  unstageDeletes: vi.fn().mockResolvedValue({ count: 0, bytes: 0 }),
  compact: vi.fn().mockResolvedValue({ freed_bytes: 1181116006 }),
}));

function renderView(props = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <StorageView file={FILE} canWrite {...props} />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.storage).mockImplementation(async (_file, by) => {
    if (by === "year") return BY_YEAR;
    if (by === "largest") return LARGEST;
    return BY_SENDER;
  });
  vi.mocked(api.deletes).mockResolvedValue({ message_ids: [], count: 0, bytes: 0 });
});

describe("StorageView", () => {
  it("shows the file total and the sender breakdown", async () => {
    renderView();
    expect(await screen.findByRole("heading", { name: "12.4 GB used" })).toBeInTheDocument();
    expect(
      screen.getByText("48,212 messages and 9,730 attachments in this file"),
    ).toBeInTheDocument();
    expect(screen.getByText("ShopRight Deals")).toBeInTheDocument();
    expect(screen.getByText("388 MB")).toBeInTheDocument();
    expect(screen.getByText(/Deleted messages still take up 1.1 GB/)).toBeInTheDocument();
  });

  it("switches to the year breakdown", async () => {
    renderView();
    fireEvent.click(await screen.findByRole("radio", { name: "By year" }));
    expect(await screen.findByText("2026")).toBeInTheDocument();
    expect(screen.queryByText("ShopRight Deals")).toBeNull();
  });

  it("keeps the current breakdown on screen until the new grouping arrives", async () => {
    renderView();
    expect(await screen.findByText("ShopRight Deals")).toBeInTheDocument();

    /** @type {(answer: any) => void} */
    let answer = () => {};
    vi.mocked(api.storage).mockImplementationOnce(
      () => new Promise((resolve) => {
        answer = resolve;
      }),
    );

    fireEvent.click(screen.getByRole("radio", { name: "By year" }));
    await waitFor(() => expect(api.storage).toHaveBeenCalledWith(FILE, "year"));

    // The rows already on screen stay put while the new grouping loads, instead
    // of the view dropping to a spinner and coming back blank.
    expect(screen.getByText("ShopRight Deals")).toBeInTheDocument();
    expect(screen.queryByText("Nothing to show")).toBeNull();

    answer(BY_YEAR);
    expect(await screen.findByText("2026")).toBeInTheDocument();
    expect(screen.queryByText("ShopRight Deals")).toBeNull();
  });

  it("confirms before deleting a sender", async () => {
    renderView();
    fireEvent.click((await screen.findAllByRole("button", { name: "Delete" }))[1]);
    expect(await screen.findByText("Delete from backup?")).toBeInTheDocument();
    expect(screen.getByText(/All 1,840 messages from/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Delete from backup" }));
    await waitFor(() =>
      expect(api.stageDeletes).toHaveBeenCalledWith(FILE, {
        sender: "news@dailybrief.example",
      }),
    );
  });

  it("opens a largest message in Mail and stages it without asking", async () => {
    const goTo = vi.fn();
    renderView({ goTo });
    fireEvent.click(await screen.findByRole("radio", { name: "Largest messages" }));
    fireEvent.click(await screen.findByRole("button", { name: "Kitchen quote and timeline" }));
    expect(goTo).toHaveBeenCalledWith("mail", { messageId: 981 });

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(api.stageDeletes).toHaveBeenCalledWith(FILE, { message_ids: [981] }),
    );
    expect(screen.queryByText("Delete from backup?")).toBeNull();
  });

  it("names the staged sender and undoes it", async () => {
    vi.mocked(api.storage).mockResolvedValue({
      ...BY_SENDER,
      rows: [
        BY_SENDER.rows[0],
        { ...BY_SENDER.rows[1], pending_delete: true },
      ],
    });
    vi.mocked(api.deletes).mockResolvedValue({
      message_ids: [],
      count: 1840,
      bytes: 222298112,
    });
    renderView();

    expect(await screen.findByText(/1,840 messages from/)).toBeInTheDocument();
    expect(screen.getAllByText("The Daily Brief").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(api.unstageDeletes).toHaveBeenCalledWith(FILE, {
        sender: "news@dailybrief.example",
      }),
    );
  });

  it("frees up space", async () => {
    renderView();
    fireEvent.click(await screen.findByRole("button", { name: "Free up space" }));
    await waitFor(() => expect(api.compact).toHaveBeenCalledWith(FILE));
  });

  it("shows the empty state when nothing is stored", async () => {
    vi.mocked(api.storage).mockResolvedValue({ ...BY_SENDER, rows: [] });
    renderView();
    expect(await screen.findByText("Nothing to show")).toBeInTheDocument();
    expect(screen.getByText("Sizes appear once mail is backed up.")).toBeInTheDocument();
  });

  it("hides the mutating actions from a read-only person", async () => {
    renderView({ canWrite: false });
    expect(await screen.findByText("ShopRight Deals")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Free up space" })).toBeNull();
  });
});
