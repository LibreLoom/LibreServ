import { describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import FileOpsDock from "./FileOpsDock.jsx";
import { fileClash, renderWithOps } from "./fileOpsTestUtils.jsx";

const upload = {
  id: "op1",
  kind: "upload",
  state: "running",
  title: "a.txt",
  destLabel: "Inbox",
  itemsTotal: 1,
  bytesTotal: 100,
  items: [{ id: "i1", name: "a.txt", state: "uploading", size: 100, received: 50 }],
};

describe("FileOpsDock", () => {
  it("renders nothing when there is no visible operation", () => {
    const { container } = renderWithOps(<FileOpsDock />, [
      { id: "q", kind: "trash", state: "running", shown: false, items: [] },
    ]);
    expect(container.querySelector("[data-slot='file-ops-dock']")).toBeNull();
    expect(screen.queryByRole("region", { name: "File tasks" })).toBeNull();
  });

  it("starts collapsed, showing the summary rather than the rows", () => {
    renderWithOps(<FileOpsDock />, [upload]);
    expect(screen.getByRole("region", { name: "File tasks" })).toBeTruthy();
    expect(screen.getByText("Working on your files")).toBeTruthy();
    expect(screen.getByText("Uploading 1 file · 50%")).toBeTruthy();
    // Collapsed means the rows are not up yet.
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(screen.getByRole("button", { name: "Show details" })).toBeTruthy();
  });

  it("updates the page clearance once the dock has settled, not on every frame", async () => {
    let resizeDock = () => {};
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback) {
        this.callback = callback;
      }

      observe(element) {
        if (element.dataset.slot === "file-ops-dock") resizeDock = this.callback;
      }

      unobserve() {}
      disconnect() {}
    });
    try {
      const { unmount } = renderWithOps(<FileOpsDock />, [upload]);
      const dock = screen.getByRole("region", { name: "File tasks" });
      const root = document.documentElement.style;
      const clearance = () => root.getPropertyValue("--file-ops-clearance");
      let height = 60;
      Object.defineProperty(dock, "offsetHeight", { get: () => height });
      dock.style.bottom = "96px";
      // The first measurement lands after the mount frame, then settles.
      await waitFor(() => expect(clearance()).toBe("calc(156px + 0.75rem)"));

      // A row animating its height delivers one resize per frame. None of them
      // writes the variable; one settled write follows.
      const writes = vi.spyOn(root, "setProperty");
      height = 220;
      resizeDock();
      resizeDock();
      resizeDock();
      expect(writes).not.toHaveBeenCalled();
      await waitFor(() => expect(clearance()).toBe("calc(316px + 0.75rem)"));
      expect(writes).toHaveBeenCalledTimes(1);

      dock.style.bottom = "112px";
      fireEvent.resize(window);
      await waitFor(() => expect(clearance()).toBe("calc(332px + 0.75rem)"));

      unmount();
      expect(clearance()).toBe("");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("expands to the rows and collapses again", async () => {
    renderWithOps(<FileOpsDock />, [upload]);
    fireEvent.click(screen.getByRole("button", { name: "Show details" }));
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Hide details" }));
    expect(screen.getByText("Uploading 1 file · 50%")).toBeTruthy();
    // The rows leave on an exit animation, so they are still mounted for a
    // moment after the toggle. That is the point: they collapse, not vanish.
    await waitFor(() => expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull());
  });

  it("says files need you when nothing runs and a problem is left", () => {
    renderWithOps(<FileOpsDock />, [
      { id: "op2", kind: "upload", state: "waiting", destLabel: "Inbox", items: [fileClash("c1", "a.txt")] },
    ]);
    expect(screen.getByText("Some files need you")).toBeTruthy();
    // A problem does not unfold the card. The header says something is wrong;
    // the chevron is how you look.
    expect(screen.queryByRole("button", { name: "Replace" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show details" }));
    expect(screen.getByRole("button", { name: "Replace" })).toBeTruthy();
  });

  it("stays collapsed even when a problem is already waiting", () => {
    // A new problem used to open the card by itself. Nothing may do that now:
    // someone reading the page decides when the details appear.
    renderWithOps(<FileOpsDock />, [
      { id: "op1", kind: "upload", state: "waiting", destLabel: "Inbox", items: [fileClash("c1", "a.txt")] },
    ]);
    expect(screen.getByRole("button", { name: "Show details" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Replace" })).toBeNull();
    expect(screen.getByText("Some files need you")).toBeTruthy();
  });

  it("insets the rows by the same amount on every edge", () => {
    // The header pads 12px; the rows sat 12px from the top but 20px from the
    // bottom and 8px apart, which read as a mistake. One value, all edges.
    const { container } = renderWithOps(<FileOpsDock />, [
      upload,
      { id: "op9", kind: "upload", state: "waiting", destLabel: "Inbox", items: [fileClash("c9", "z.txt")] },
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Show details" }));
    const header = container.querySelector("[data-slot='card'] > div");
    const scroller = container.querySelector(".overflow-y-auto");
    const row = container.querySelector("[data-slot='file-op-row']");
    expect(header.className).toContain("p-3");
    // The scroller must not add its own bottom padding: the last row's own
    // gap is the card's bottom edge.
    expect(scroller.className).toContain("px-3");
    expect(scroller.className).not.toContain("pb-");
    expect(row.parentElement.className).toBe("pb-3");
  });

  it("has no way to dismiss the whole card", () => {
    // One X that dropped every row could hide a failure nobody had read yet,
    // and it was irreversible. A finished row still clears itself, and an
    // answered problem still closes, so nothing is stuck.
    renderWithOps(<FileOpsDock />, [
      { id: "op2", kind: "upload", state: "waiting", destLabel: "Inbox", items: [fileClash("c1", "a.txt")] },
    ]);
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
    // The row's own controls are still there once you look.
    fireEvent.click(screen.getByRole("button", { name: "Show details" }));
    expect(screen.getByRole("button", { name: "Replace" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Skip" })).toBeTruthy();
  });

  it("keeps the summary on one line, with nothing before the dot missing", () => {
    // It used to wrap: RollingText rendered a block, so the percentage fell to
    // its own line and read as a bullet with no word before it.
    const { container } = renderWithOps(<FileOpsDock />, [
      { id: "op1", kind: "copy", state: "running", destLabel: "Backup",
        itemsTotal: 2, bytesTotal: 100, bytesDone: 50,
        items: [{ id: "i1", name: "a", state: "running" }] },
    ]);
    const visible = container.querySelector("[aria-hidden='true']");
    // One inline flow: no block children to break the line.
    expect(visible.querySelectorAll(":scope > span.block")).toHaveLength(0);
    expect(visible.className).toContain("whitespace-nowrap");
    // The words before the dot are there, and the dot follows them.
    expect(visible.textContent).toContain("running");
    expect(visible.textContent).toContain("·");
  });

  it("rolls the percentage instead of swapping it", () => {
    // The ticker is the point: a percentage that counts up must animate like
    // the file explorer's selection count, not re-enter on every emit.
    const { container } = renderWithOps(<FileOpsDock />, [
      { id: "op1", kind: "upload", state: "running", title: "a.txt", destLabel: "Inbox",
        itemsTotal: 12, bytesTotal: 100,
        items: [{ id: "i1", name: "a.txt", state: "uploading", size: 100, received: 50 }] },
    ]);
    const visible = container.querySelector("[aria-hidden='true']");
    // Two odometers: the file count and the percentage.
    expect(visible.querySelectorAll("[class*='inline-flex']").length).toBeGreaterThanOrEqual(2);
    // And a clean sentence for screen readers, since the odometers' DOM text
    // is every digit of every column.
    expect(screen.getByRole("status").textContent).toBe("Uploading 1 file · 50%");
  });

  it("says what finished instead of claiming files need you", () => {
    renderWithOps(<FileOpsDock />, [
      {
        id: "op3",
        kind: "upload",
        state: "done",
        endedAt: 1,
        itemsTotal: 2,
        itemsDone: 2,
        items: [
          { id: "a", name: "a.txt", state: "done" },
          { id: "b", name: "b.txt", state: "done" },
        ],
      },
    ]);
    expect(screen.getByText("Finished")).toBeTruthy();
    // The summary is announced once (sr-only) and drawn once (aria-hidden), so
    // match the visible line rather than the count of matches.
    expect(screen.getAllByText("2 files uploaded").length).toBeGreaterThan(0);
    expect(screen.queryByText("Some files need you")).toBeNull();
  });

  it("summarizes running work and problems together when collapsed", () => {
    renderWithOps(<FileOpsDock />, [
      upload,
      { id: "op4", kind: "copy", state: "running", destLabel: "Inbox", itemsTotal: 2, bytesTotal: 10, items: [{ id: "x", name: "x", state: "running" }] },
      { id: "op5", kind: "upload", state: "waiting", destLabel: "Inbox", items: [fileClash("c1", "z.txt")] },
    ]);
    expect(screen.getByText(/2 running/)).toBeTruthy();
    expect(screen.getByText(/1 need you/)).toBeTruthy();
  });

  it("keeps its header words while the last operation leaves", async () => {
    // The reported bug: dismissing the last row emptied `dockInfo`, so the
    // card collapsed to a blank bar, then vaporized. The header must still
    // say what it said while the card animates out.
    const { store } = renderWithOps(<FileOpsDock />, [upload]);
    expect(screen.getByText("Working on your files")).toBeTruthy();
    const clearance = () => document.documentElement.style.getPropertyValue("--file-ops-clearance");
    // The clearance is written once the card's box has settled.
    await waitFor(() => expect(clearance()).toBeTruthy());

    store.dismiss("op1");

    // The card is still on screen, saying what it was saying.
    expect(screen.getByRole("region", { name: "File tasks" })).toBeTruthy();
    expect(screen.getByText("Working on your files")).toBeTruthy();
    expect(clearance()).toBeTruthy();
    // And then it goes, without ever showing an empty header.
    await waitFor(() => expect(screen.queryByRole("region", { name: "File tasks" })).toBeNull());
    expect(clearance()).toBe("");
  });

  it("outlines the card so it separates from the page behind it", () => {
    const { container } = renderWithOps(<FileOpsDock />, [upload]);
    const card = container.querySelector("[data-slot='card']");
    expect(card.className).toContain("border-accent");
  });

  it("keeps the card while one file's shape changes", async () => {
    const { store } = renderWithOps(<FileOpsDock />, [upload]);
    fireEvent.click(screen.getByRole("button", { name: "Show details" }));
    expect(screen.getByRole("region", { name: "File tasks" })).toBeTruthy();

    store.cancel("op1");

    // The running line leaves; the card stays put and says what happened.
    await waitFor(() => expect(screen.queryByText("50%")).toBeNull());
    expect(screen.getByRole("region", { name: "File tasks" })).toBeTruthy();
  });
});
