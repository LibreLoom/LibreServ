import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import FileSearchRow from "./FileSearchRow.jsx";

/** @type {import("../../lib/fileSearch.js").SearchHit} */
const item = {
  drive_id: "d1", path: "a/beach.jpg", parent: "a", name: "beach.jpg", kind: "file", size: 1, modified: 1, match: "name",
};

/** @param {Partial<Record<string, any>>} props */
function renderRow(props = {}) {
  const all = {
    item,
    query: "beach",
    driveLabel: "Photos Drive",
    isAdmin: true,
    memberAccess: undefined,
    index: 0,
    isSmUp: true,
    iconColor: "#123456", // color-scan: ignore-line test color
    actionsLive: false,
    onNavigate: vi.fn(),
    onShare: vi.fn(),
    onCopy: vi.fn(),
    onTrash: vi.fn(),
    ...props,
  };
  const view = render(
    <MemoryRouter>
      <ul>
        <FileSearchRow {...all} />
      </ul>
    </MemoryRouter>,
  );
  return {
    ...view,
    /** @param {Partial<Record<string, any>>} next */
    update: (next) => view.rerender(
      <MemoryRouter>
        <ul>
          <FileSearchRow {...all} {...next} />
        </ul>
      </MemoryRouter>,
    ),
  };
}

const picture = () => document.querySelector("[data-slot=file-search-actions-picture]");
const shareButton = () => screen.queryByRole("button", { name: "Sharing for beach.jpg" });

describe("FileSearchRow", () => {
  it("shows a mail message by its subject and opens it at that message", () => {
    renderRow({
      item: {
        drive_id: "d1",
        path: "Fastmail.lunamailbak/Inbox/981",
        parent: "Fastmail.lunamailbak/Inbox",
        name: "981",
        kind: "message",
        size: 2200,
        modified: 1,
        match: "name",
        container: "Fastmail.lunamailbak",
        message_id: 981,
        subject: "Kitchen quote and timeline",
      },
    });
    const link = screen.getByRole("link", { name: "Open this message" });
    expect(link).toHaveAttribute("href", "/files/d1?file=Fastmail.lunamailbak&message=981");
    expect(screen.getByText("Kitchen quote and timeline")).toBeInTheDocument();
  });

  it("first paints its action icons as one hidden picture, then mounts the buttons", () => {
    const { update } = renderRow();
    expect(picture()).toHaveAttribute("aria-hidden", "true");
    expect(shareButton()).toBeNull();
    update({ actionsLive: true });
    expect(picture()).toBeNull();
    expect(shareButton()).toBeInTheDocument();
    // Once mounted, the buttons stay even if a new answer starts pacing again.
    update({ actionsLive: false });
    expect(shareButton()).toBeInTheDocument();
  });

  it("mounts the buttons at once when the row gets keyboard focus", () => {
    renderRow();
    const link = screen.getByRole("link", { name: "Open beach.jpg" });
    act(() => link.focus());
    expect(link).toHaveFocus();
    expect(picture()).toBeNull();
    expect(screen.getByRole("link", { name: "Go to folder for beach.jpg" })).toHaveAttribute("tabindex", "-1");
  });

  it("mounts the buttons when a mouse reaches the row", () => {
    renderRow();
    fireEvent.pointerOver(screen.getByRole("link", { name: "Open beach.jpg" }), { pointerType: "mouse" });
    expect(shareButton()).toBeInTheDocument();
  });

  it("passes a tap on the picture to the button at that spot", () => {
    const onShare = vi.fn();
    renderRow({ onShare });
    // Go to folder, Download, Share: 26 px buttons 4 px apart.
    fireEvent.click(/** @type {Element} */ (picture()), { clientX: 2 * 30 + 13 });
    expect(shareButton()).toBeInTheDocument();
    expect(onShare).toHaveBeenCalledWith(item);
  });

  it("drops a tap in the gap between two icons, as between two buttons", () => {
    const onShare = vi.fn();
    const onNavigate = vi.fn();
    renderRow({ onShare, onNavigate });
    fireEvent.click(/** @type {Element} */ (picture()), { clientX: 2 * 30 - 2 });
    expect(shareButton()).toBeInTheDocument();
    expect(onShare).not.toHaveBeenCalled();
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("mounts the buttons right away when the icons can't be drawn as an image", () => {
    renderRow({ iconColor: null });
    expect(picture()).toBeNull();
    expect(shareButton()).toBeInTheDocument();
  });

  it("keeps the phone menu as it is", () => {
    renderRow({ isSmUp: false });
    expect(picture()).toBeNull();
    expect(screen.getByRole("button", { name: /beach\.jpg/ })).toBeInTheDocument();
  });

  it("underlines the typed words in the name", () => {
    renderRow({ query: "bea" });
    const name = screen.getByText("bea");
    expect(name).toHaveClass("underline");
    expect(name.parentElement).toHaveTextContent("beach.jpg");
  });

  it("shows a lazy thumbnail for a photo hit and falls back to the file icon", () => {
    const { container } = renderRow({
      item: {
        ...item,
        path: "Photos/beach.jpg",
        parent: "Photos",
        match: "photo",
      },
    });
    const thumb = container.querySelector("[data-slot=file-search-photo-thumb]");
    expect(thumb).toHaveAttribute("src", "/api/v1/photos/thumb?drive_id=d1&path=Photos/beach.jpg");
    expect(thumb).toHaveAttribute("alt", "");
    expect(thumb).toHaveAttribute("loading", "lazy");
    expect(thumb).toHaveAttribute("width", "40");
    expect(thumb).toHaveAttribute("height", "40");
    expect(thumb).toHaveClass("h-10", "w-10", "rounded-chip", "object-cover");
    fireEvent.error(thumb);
    expect(container.querySelector("[data-slot=file-search-photo-thumb]")).toBeNull();
    expect(container.querySelector("[data-slot=file-search-icon]")).toBeInTheDocument();
  });

  it("does not load a thumbnail for rows that are not photo matches", () => {
    const { container } = renderRow();
    expect(container.querySelector("[data-slot=file-search-photo-thumb]")).toBeNull();
    expect(container.querySelector("[data-slot=file-search-icon]")).toBeInTheDocument();
  });

  it("says how an email matched", () => {
    const mail = {
      drive_id: "d1",
      path: "Fastmail.lunamailbak/Inbox/981",
      parent: "Fastmail.lunamailbak/Inbox",
      name: "981",
      kind: "message",
      size: 2200,
      modified: 1,
      match: "name",
      container: "Fastmail.lunamailbak",
      message_id: 981,
      subject: "Kitchen quote",
    };
    const { update } = renderRow({ item: { ...mail, match_detail: "subject" } });
    expect(screen.getByText("Matched subject")).toBeInTheDocument();
    update({ item: { ...mail, match_detail: "person" } });
    expect(screen.getByText("Matched sender or recipient")).toBeInTheDocument();
    update({ item: { ...mail, match: "content", snippet: [{ text: "the quote", hit: true }] } });
    expect(screen.getByText("Found in the text")).toBeInTheDocument();
    update({ item: { ...mail, match: "meaning", snippet: [{ text: "a passage", hit: false }] } });
    expect(screen.getByText("Close in meaning")).toBeInTheDocument();
    update({ item: { ...mail, match: "close" } });
    expect(screen.getByText("Similar name")).toBeInTheDocument();
  });

  it("shows a meaning passage without underlining words", () => {
    const { container } = renderRow({
      item: {
        ...item,
        match: "meaning",
        snippet: [{ text: "rent is due monthly", hit: true }],
      },
    });
    expect(container.querySelector("[data-slot=file-search-snippet]")).toHaveTextContent("rent is due monthly");
    expect(container.querySelector(".underline")).toBeNull();
  });
});
