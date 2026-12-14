import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import * as api from "../api.js";
import SubscriptionsView from "./SubscriptionsView.jsx";

vi.mock("../api.js", () => ({
  subscriptions: vi.fn(),
  stageDeletes: vi.fn(),
  unstageDeletes: vi.fn(),
}));

const FILE = { driveId: "d1", path: "Fastmail.lunamailbak" };

const ROWS = [
  {
    key: "news@dailybrief.example",
    name: "The Daily Brief",
    addr: "news@dailybrief.example",
    count: 1840,
    bytes: 212 * 1024 * 1024,
    last: 1764374400,
    unsubscribe_url: "https://example/unsub",
    pending_delete: false,
  },
  {
    key: "hello@climbgym.example",
    name: "Climbing Gym",
    addr: "hello@climbgym.example",
    count: 311,
    bytes: 24 * 1024 * 1024,
    last: 1764200000,
    unsubscribe_url: "https://climbgym.example/unsubscribe",
    pending_delete: false,
  },
  {
    key: "noreply@github.example",
    name: "GitHub notifications",
    addr: "noreply@github.example",
    count: 2790,
    bytes: 96 * 1024 * 1024,
    last: 1764300000,
    unsubscribe_url: null,
    pending_delete: false,
  },
];

function renderView(props = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <SubscriptionsView file={FILE} canWrite {...props} />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.subscriptions).mockResolvedValue(ROWS);
  vi.mocked(api.stageDeletes).mockResolvedValue({
    added: 1840,
    count: 1840,
    bytes: 212 * 1024 * 1024,
  });
  vi.mocked(api.unstageDeletes).mockResolvedValue({ count: 0, bytes: 0 });
});

describe("SubscriptionsView", () => {
  it("lists each sender with their message count, space and unsubscribe link", async () => {
    renderView();

    expect(await screen.findByText("The Daily Brief")).toBeInTheDocument();
    expect(screen.getByText("news@dailybrief.example")).toBeInTheDocument();
    expect(screen.getByText((1840).toLocaleString())).toBeInTheDocument();
    expect(screen.getByText("212 MB")).toBeInTheDocument();
    // GitHub notifications has no unsubscribe link, so it has no link action.
    expect(screen.getAllByRole("link", { name: "Unsubscribe page" })).toHaveLength(2);
    expect(screen.getByText("Luna can't unsubscribe for you. The link opens the sender's own page."))
      .toBeInTheDocument();
  });

  it("sorts by the order that is picked", async () => {
    renderView();
    await screen.findByText("The Daily Brief");

    fireEvent.click(screen.getByRole("radio", { name: "By count" }));

    await waitFor(() => expect(api.subscriptions).toHaveBeenCalledWith(FILE, { sort: "count" }));
  });

  it("keeps the rows on screen while a new sort loads, then reorders the same rows", async () => {
    renderView();
    const dailyBrief = (await screen.findByText("The Daily Brief")).closest("tr");

    /** @type {(rows: any) => void} */
    let answer = () => {};
    vi.mocked(api.subscriptions).mockImplementationOnce(
      () => new Promise((resolve) => {
        answer = resolve;
      }),
    );

    fireEvent.click(screen.getByRole("radio", { name: "By count" }));
    await waitFor(() => expect(api.subscriptions).toHaveBeenCalledWith(FILE, { sort: "count" }));

    // While the new order is on its way the table stays exactly as it was: no
    // spinner, no blank frame, and the rows keep their place.
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText("The Daily Brief").closest("tr")).toBe(dailyBrief);

    // The answer moves the same rows into their new places; the elements are
    // not rebuilt, so the table animates the move instead of reloading.
    answer([ROWS[2], ROWS[0], ROWS[1]]);
    await waitFor(() => {
      const rows = within(screen.getByRole("table", { name: "Subscriptions" })).getAllByRole("row");
      expect(within(rows[1]).getByText("GitHub notifications")).toBeInTheDocument();
    });
    expect(screen.getByText("The Daily Brief").closest("tr")).toBe(dailyBrief);
  });

  it("asks before deleting a sender, then stages all their mail", async () => {
    renderView();

    const rowButtons = await screen.findAllByRole("button", { name: "Delete from backup" });
    fireEvent.click(rowButtons[0]);

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("The Daily Brief")).toBeInTheDocument();
    expect(within(dialog).getByText(/All 1,840 messages from/)).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: "Delete from backup" }));

    await waitFor(() =>
      expect(api.stageDeletes).toHaveBeenCalledWith(FILE, { sender: "news@dailybrief.example" }),
    );
  });

  it("shows what is staged and takes it back when Undo is picked", async () => {
    vi.mocked(api.subscriptions).mockResolvedValue([
      { ...ROWS[1], pending_delete: true },
    ]);
    renderView();

    expect(await screen.findByRole("status")).toHaveTextContent(
      "All 311 messages from Climbing Gym will be deleted when you save",
    );
    expect(screen.getByText("Deleted from this backup when you save")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Undo" }));

    await waitFor(() =>
      expect(api.unstageDeletes).toHaveBeenCalledWith(FILE, { sender: "hello@climbgym.example" }),
    );
  });

  it("shows the empty state when no sender has a list header or unsubscribe link", async () => {
    vi.mocked(api.subscriptions).mockResolvedValueOnce([]);
    renderView();

    expect(await screen.findByText("No subscriptions found")).toBeInTheDocument();
    expect(screen.getByText("Senders with an unsubscribe link show up here.")).toBeInTheDocument();
  });

  it("offers no delete to people who can only read", async () => {
    renderView({ canWrite: false });

    expect(await screen.findByText("The Daily Brief")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Delete from backup" })).toBeNull();
    expect(screen.getAllByRole("link", { name: "Unsubscribe page" })).toHaveLength(2);
  });
});
