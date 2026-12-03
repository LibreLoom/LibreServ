import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import * as api from "../api.js";
import AttachmentsView from "./AttachmentsView.jsx";

vi.mock("../api.js", () => ({
  attachments: vi.fn().mockResolvedValue({
    total: 2,
    items: [
      {
        id: 55,
        name: "quote-v2.pdf",
        mime: "application/pdf",
        size: 217088,
        message_id: 981,
        from_name: "Maria Chen",
        date: 1764229000,
        has_thumb: false,
      },
      {
        id: 56,
        name: "layout.png",
        mime: "image/png",
        size: 1258291,
        message_id: 981,
        from_name: "Maria Chen",
        date: 1764229000,
        has_thumb: true,
      },
    ],
  }),
  people: vi.fn().mockResolvedValue([
    { key: "maria@chenbuilds.example", name: "Maria Chen" },
    { key: "dev@patel.example", name: "Dev Patel" },
  ]),
  attachmentUrl: vi.fn((_file, id) => `/api/v1/mailbak/attachment?id=${id}`),
  thumbUrl: vi.fn((_file, id) => `/api/v1/mailbak/attachment/thumb?id=${id}`),
  saveAttachment: vi.fn().mockResolvedValue({ saved_path: "Documents/quote-v2.pdf" }),
}));

const FILE = { driveId: "d1", path: "Fastmail.lunamailbak" };

function renderView(props = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <AttachmentsView file={FILE} canWrite {...props} />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe("AttachmentsView", () => {
  it("renders a tile for each attachment", async () => {
    renderView();
    expect(await screen.findByText("quote-v2.pdf")).toBeInTheDocument();
    expect(screen.getByText("layout.png")).toBeInTheDocument();
    expect(screen.getByText("PDF")).toBeInTheDocument();
  });

  it("shows the empty state when the mailbox has no attachments", async () => {
    vi.mocked(api.attachments).mockResolvedValueOnce({ total: 0, items: [] });
    renderView();
    expect(await screen.findByText("No attachments")).toBeInTheDocument();
    expect(screen.getByText("Files attached to your mail show up here.")).toBeInTheDocument();
  });

  it("falls back to the type mark when a thumbnail cannot load", async () => {
    const { container } = renderView();
    await screen.findByText("layout.png");
    const image = container.querySelector("img");
    expect(image).not.toBeNull();
    fireEvent.error(image);
    expect(await screen.findByText("PNG")).toBeInTheDocument();
  });

  it("selects a tile and opens its message in Mail", async () => {
    const goTo = vi.fn();
    renderView({ goTo });
    const tile = await screen.findByRole("button", { name: /quote-v2\.pdf/ });
    fireEvent.click(tile);
    expect(await screen.findByText("1 selected")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show messages" }));
    expect(goTo).toHaveBeenCalledWith("mail", { messageId: 981 });
  });

  it("uses a filter-aware empty state", async () => {
    vi.mocked(api.attachments)
      .mockResolvedValueOnce({ total: 0, items: [] })
      .mockResolvedValueOnce({ total: 0, items: [] });
    renderView();
    expect(await screen.findByText("No attachments")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "PDFs" }));
    expect(await screen.findByText("No attachments match")).toBeInTheDocument();
  });

  it("opens the selected attachment from the selection bar", async () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    renderView();
    fireEvent.click(await screen.findByRole("button", { name: /quote-v2\.pdf/ }));
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(open).toHaveBeenCalledWith(
      "/api/v1/mailbak/attachment?id=55",
      "_blank",
      "noopener,noreferrer",
    );
    open.mockRestore();
  });

  it("opens a tile in a new tab on double click", async () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    renderView();
    const tile = await screen.findByRole("button", { name: /quote-v2\.pdf/ });
    fireEvent.doubleClick(tile);
    expect(open).toHaveBeenCalledWith(
      "/api/v1/mailbak/attachment?id=55",
      "_blank",
      "noopener,noreferrer",
    );
    open.mockRestore();
  });
});
