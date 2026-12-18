import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

  it("keeps the tiles on screen while a new type loads", async () => {
    renderView();
    expect(await screen.findByText("quote-v2.pdf")).toBeInTheDocument();

    /** @type {(answer: any) => void} */
    let answer = () => {};
    vi.mocked(api.attachments).mockImplementationOnce(
      () => new Promise((resolve) => {
        answer = resolve;
      }),
    );

    fireEvent.click(screen.getByRole("radio", { name: "PDFs" }));
    await waitFor(() =>
      expect(api.attachments).toHaveBeenCalledWith(
        FILE,
        expect.objectContaining({ kind: "pdf", offset: 0 }),
      ),
    );

    // The new type is its own page of the selector: it slides in with the
    // tiles already on screen while its answer loads, instead of the grid
    // dropping to a spinner or reshuffling the previous page's tiles.
    const page = /** @type {HTMLElement} */ (document.querySelector('[data-slide-page="pdf"]'));
    expect(page).not.toBeNull();
    expect(within(page).getByText("quote-v2.pdf")).toBeInTheDocument();
    expect(within(page).getByText("layout.png")).toBeInTheDocument();
    const leaving = document.querySelector('[data-slide-page="all"]');
    if (leaving) expect(leaving).toHaveAttribute("inert");

    answer({
      total: 1,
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
      ],
    });
    await waitFor(() => expect(within(page).queryByText("layout.png")).toBeNull());
    expect(within(page).getByText("quote-v2.pdf")).toBeInTheDocument();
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

  it("downloads the selected attachment from the selection bar", async () => {
    renderView();
    fireEvent.click(await screen.findByRole("button", { name: /quote-v2\.pdf/ }));
    const download = screen.getByRole("link", { name: "Download" });
    expect(download).toHaveAttribute("href", "/api/v1/mailbak/attachment?id=55");
    expect(download).toHaveAttribute("download", "quote-v2.pdf");
    expect(screen.queryByRole("button", { name: "Open" })).not.toBeInTheDocument();
  });

  it("downloads a tile on double click", async () => {
    /** @type {HTMLAnchorElement | undefined} */
    let downloaded;
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
      /** @this {HTMLAnchorElement} */ function () {
        downloaded = this;
      },
    );
    renderView();
    const tile = await screen.findByRole("button", { name: /quote-v2\.pdf/ });
    fireEvent.doubleClick(tile);
    expect(click).toHaveBeenCalled();
    expect(downloaded?.download).toBe("quote-v2.pdf");
    expect(downloaded?.href).toContain("/api/v1/mailbak/attachment?id=55");
    click.mockRestore();
  });
});
