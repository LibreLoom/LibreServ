import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import FolderPane from "./FolderPane.jsx";

const mocks = vi.hoisted(() => ({ folders: vi.fn() }));

vi.mock("../api.js", () => ({ folders: mocks.folders }));

const file = { driveId: "d1", path: "Fastmail.lunamailbak" };

function renderPane(props = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <div className="surface-primary">
        <FolderPane file={file} folder="Inbox" {...props} />
      </div>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mocks.folders.mockReset();
  mocks.folders.mockResolvedValue([
    { name: "Inbox", role: "inbox", selected: true, count: 12408, unread: 12 },
    { name: "Sent", role: "sent", selected: true, count: 5120, unread: 0 },
    { name: "Archive", role: "archive", selected: false, count: 24011, unread: 0 },
  ]);
});

describe("FolderPane", () => {
  it("lists the picked folders and their unread counts", async () => {
    renderPane();

    expect(await screen.findByText("Inbox")).toBeInTheDocument();
    expect(screen.getByText("Sent")).toBeInTheDocument();
    expect(screen.queryByText("Archive")).toBeNull();
    expect(screen.getByText("12")).toBeInTheDocument();
    expect(
      screen.getByText("Only the folders you picked in settings are listed."),
    ).toBeInTheDocument();
  });

  it("picks a folder", async () => {
    const onPick = vi.fn();
    renderPane({ onPick });

    fireEvent.click(await screen.findByText("Sent"));

    expect(onPick).toHaveBeenCalledWith("Sent");
  });

  it("still explains the list when no folder is picked", async () => {
    mocks.folders.mockResolvedValue([
      { name: "Inbox", role: "inbox", selected: false, count: 12408, unread: 12 },
    ]);
    renderPane();

    expect(
      await screen.findByText("Only the folders you picked in settings are listed."),
    ).toBeInTheDocument();
    expect(screen.queryByText("Inbox")).toBeNull();
  });
});
