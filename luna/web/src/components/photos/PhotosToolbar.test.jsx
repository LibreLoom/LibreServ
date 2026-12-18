import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import PhotosToolbar from "./PhotosToolbar.jsx";

const SEGMENTS = [
  { value: "library", label: "Library" },
  { value: "albums", label: "Albums" },
  { value: "places", label: "Places" },
];

function renderToolbar(overrides = {}) {
  const props = {
    segments: SEGMENTS,
    segment: "library",
    onSegmentChange: vi.fn(),
    query: "",
    onQueryChange: vi.fn(),
    onOpenFilters: vi.fn(),
    onOpenDates: vi.fn(),
    onColumnsChange: vi.fn(),
    columns: 6,
    showSelect: true,
    onSelectModeChange: vi.fn(),
    ...overrides,
  };
  render(<PhotosToolbar {...props} />);
  return props;
}

describe("PhotosToolbar", () => {
  it("splits apart on small screens into two bars with category bar below search bar", () => {
    const { container } = render(
      <PhotosToolbar
        segments={SEGMENTS}
        segment="library"
        onSegmentChange={vi.fn()}
        query=""
        onQueryChange={vi.fn()}
        isDesktop={false}
      />
    );
    const searchInput = screen.getByRole("searchbox", { name: /Search photos/i });
    expect(searchInput).toHaveAttribute("id", "photo-search-mobile");

    // Two distinct pillShell containers on mobile
    const bars = container.querySelectorAll('[data-slot="photos-toolbar"] > div');
    expect(bars.length).toBe(2);

    // First bar contains the search input
    expect(bars[0]).toContainElement(searchInput);

    // Second bar (below search bar) contains the category selector
    const segmentedControl = screen.getByRole("radiogroup");
    expect(bars[1]).toContainElement(segmentedControl);
    expect(segmentedControl).toHaveClass("w-full");
  });

  it("renders a single unified bar on desktop", () => {
    const { container } = render(
      <PhotosToolbar
        segments={SEGMENTS}
        segment="library"
        onSegmentChange={vi.fn()}
        query=""
        onQueryChange={vi.fn()}
        isDesktop={true}
      />
    );
    const searchInput = screen.getByRole("searchbox", { name: /Search photos/i });
    expect(searchInput).toHaveAttribute("id", "photo-search");

    // Single bar on desktop
    const bars = container.querySelectorAll('[data-slot="photos-toolbar"] > div');
    expect(bars.length).toBe(1);

    // Both search input and segmented control are inside the single bar
    const segmentedControl = screen.getByRole("radiogroup");
    expect(bars[0]).toContainElement(searchInput);
    expect(bars[0]).toContainElement(segmentedControl);
  });

  it("shows a Filters button", () => {
    renderToolbar({ filterActiveCount: 2 });
    expect(screen.getByRole("button", { name: /Filters, 2 active/i })).toBeInTheDocument();
  });

  it("shows background photo work inside the search bar", () => {
    renderToolbar({
      indexStatus: {
        finding: false,
        reading: true,
        foundCount: 0,
        driveLabel: null,
        left: 36,
      },
    });
    const status = /** @type {HTMLElement} */ (
      document.querySelector("[data-slot=photos-index-status]")
    );
    expect(status).toHaveTextContent("Indexing photos");
    expect(status).toHaveTextContent("36 left");
    // It belongs to the bar, not to a separate line below it.
    expect(status.closest('[data-slot="photos-toolbar"] > div')).toBeTruthy();
  });

  it("leaves the search bar alone when no photo work is running", () => {
    renderToolbar({ indexStatus: null });
    expect(document.querySelector("[data-slot=photos-index-status]")).toBeNull();
  });

  it("allows typing and clearing search queries", async () => {
    const onQueryChange = vi.fn();
    renderToolbar({ query: "sunset", onQueryChange });

    const searchInput = screen.getByRole("searchbox", { name: /Search photos/i });
    expect(searchInput).toHaveValue("sunset");

    // Clear button appears when query is non-empty
    const clearBtn = screen.getByRole("button", { name: /Clear search/i });
    fireEvent.click(clearBtn);
    expect(onQueryChange).toHaveBeenCalledWith({ target: { value: "" } });
  });

  it("puts grid density in the More menu as a segmented control and keeps the menu open", async () => {
    const user = userEvent.setup();
    const onColumnsChange = vi.fn();
    renderToolbar({ onColumnsChange });
    expect(screen.queryByLabelText(/Grid density/i)).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /More options/i }));
    expect(screen.getByText(/Grid density/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: "4" }));
    expect(onColumnsChange).toHaveBeenCalledWith(4);
    // Adjusting density keeps the menu open — only click-out dismisses it
    expect(screen.getByRole("menu", { name: /More options/i })).toBeInTheDocument();
  });

  it("offers Keyboard shortcuts in the More menu", async () => {
    const user = userEvent.setup();
    const onOpenShortcuts = vi.fn();
    renderToolbar({ onOpenShortcuts });
    await user.click(screen.getByRole("button", { name: /More options/i }));
    await user.click(screen.getByRole("menuitem", { name: /Keyboard shortcuts/i }));
    expect(onOpenShortcuts).toHaveBeenCalled();
  });

  it("smoothly collapses and expands the Select button wrapper when showSelect changes", () => {
    const { container, rerender } = render(
      <PhotosToolbar
        segments={SEGMENTS}
        segment="library"
        onSegmentChange={vi.fn()}
        query=""
        onQueryChange={vi.fn()}
        showSelect={true}
        onSelectModeChange={vi.fn()}
      />
    );
    const wrapper = container.querySelector('[data-slot="photos-select-wrapper"]');
    expect(wrapper).toHaveClass("grid-cols-[1fr]", "opacity-100");
    expect(wrapper).toHaveAttribute("aria-hidden", "false");

    rerender(
      <PhotosToolbar
        segments={SEGMENTS}
        segment="places"
        onSegmentChange={vi.fn()}
        query=""
        onQueryChange={vi.fn()}
        showSelect={false}
        onSelectModeChange={vi.fn()}
      />
    );
    expect(wrapper).toHaveClass("grid-cols-[0fr]", "opacity-0", "pointer-events-none");
    expect(wrapper).toHaveAttribute("aria-hidden", "true");
  });

  it("glides the Select button between both label widths without a live measurement", () => {
    /** @type {ResizeObserverCallback|null} */
    let resizeCallback = null;
    /** @type {Element[]} */
    const observed = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        /** @param {ResizeObserverCallback} callback */
        constructor(callback) {
          resizeCallback = callback;
        }
        /** @param {Element} element */
        observe(element) {
          observed.push(element);
        }
        unobserve() {}
        disconnect() {}
      }
    );
    try {
      const props = {
        segments: SEGMENTS,
        segment: "library",
        onSegmentChange: vi.fn(),
        query: "",
        onQueryChange: vi.fn(),
        selectMode: false,
        onSelectModeChange: vi.fn(),
      };
      const { container, rerender } = render(<PhotosToolbar {...props} />);

      const sizers = observed.filter(
        (el) => el.getAttribute("data-slot") === "photos-select-sizer"
      );
      expect(sizers).toHaveLength(2);
      const selectSizer = sizers.find((el) => el.textContent === "Select");
      const cancelSizer = sizers.find((el) => el.textContent === "Cancel");
      expect(selectSizer).toBeTruthy();
      expect(cancelSizer).toBeTruthy();

      const label = container.querySelector('[data-slot="photos-select-label"]');
      expect(label).toHaveClass("m-flex-resize");

      act(() => {
        resizeCallback?.(
          /** @type {ResizeObserverEntry[]} */ ([
            { target: selectSizer, contentRect: { width: 39 } },
            { target: cancelSizer, contentRect: { width: 44.5 } },
          ]),
          /** @type {ResizeObserver} */ ({})
        );
      });
      expect(label).toHaveStyle({ width: "39px" });

      const selectButton = screen.getByRole("button", { name: "Select" });
      fireEvent.click(selectButton);
      expect(props.onSelectModeChange).toHaveBeenCalledWith(true);

      rerender(<PhotosToolbar {...props} selectMode={true} />);
      expect(screen.getByRole("button", { name: "Cancel" })).toBe(selectButton);
      expect(label).toHaveStyle({ width: "44.5px" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("closes the More menu when Escape key is pressed", async () => {
    const user = userEvent.setup();
    renderToolbar({ onOpenDates: vi.fn() });
    await user.click(screen.getByRole("button", { name: /More options/i }));
    expect(screen.getByRole("menu", { name: /More options/i })).toBeInTheDocument();

    fireEvent.keyDown(document, { key: "Escape" });
    // Menu enters closing animation
    expect(screen.getByRole("menu", { name: /More options/i }).closest("[data-slot=dropdown-menu]")).toHaveAttribute("data-state", "closed");
  });

  it("offers Rescan drives in the More menu and triggers rescan without closing the menu", async () => {
    const user = userEvent.setup();
    const onRescan = vi.fn();
    renderToolbar({ onRescan });
    await user.click(screen.getByRole("button", { name: /More options/i }));
    await user.click(screen.getByRole("menuitem", { name: /Rescan drives/i }));
    expect(onRescan).toHaveBeenCalled();
    // The menu stays open so the "Rescanning drives…" state is visible
    expect(screen.getByRole("menu", { name: /More options/i })).toBeInTheDocument();
  });

  it("locks rescan while pending/confirmed, then animates back to Rescan drives", async () => {
    const user = userEvent.setup();
    /** @type {undefined | ((v?: unknown) => void)} */
    let resolveRescan;
    const onRescan = vi.fn(
      () => new Promise((resolve) => { resolveRescan = resolve; })
    );
    const props = {
      segments: SEGMENTS,
      segment: "library",
      onSegmentChange: vi.fn(),
      query: "",
      onQueryChange: vi.fn(),
      onRescan,
      rescanPending: false,
    };
    const { rerender } = render(<PhotosToolbar {...props} />);

    await user.click(screen.getByRole("button", { name: /More options/i }));
    await user.click(screen.getByRole("menuitem", { name: /Rescan drives/i }));
    expect(onRescan).toHaveBeenCalledTimes(1);

    // In flight: locked, and the resting label is leaving upward
    rerender(<PhotosToolbar {...props} rescanPending={true} />);
    expect(screen.getByRole("menuitem", { name: /Rescanning drives/i })).toBeDisabled();
    // The menu is portaled to document.body — query there, not `container`
    expect(document.querySelector(".m-swap-out")).toBeTruthy();

    // Resolved: "Scan started" shows but the row stays locked
    resolveRescan?.();
    rerender(<PhotosToolbar {...props} rescanPending={false} />);
    expect(
      await screen.findByRole("menuitem", { name: /Scan started/i })
    ).toBeDisabled();

    // After the dwell it rolls back: "Scan started" exits downward and the
    // row is clickable again
    await waitFor(
      () => {
        expect(screen.getByRole("menuitem", { name: /Rescan drives/i })).toBeEnabled();
        expect(document.querySelector(".m-swap-out-back")).toBeTruthy();
      },
      { timeout: 3000 }
    );
  }, 5000);

  it("closes the More menu on outside click", async () => {
    const user = userEvent.setup();
    renderToolbar({ onOpenDates: vi.fn() });
    await user.click(screen.getByRole("button", { name: /More options/i }));
    expect(screen.getByRole("menu", { name: /More options/i })).toBeInTheDocument();

    fireEvent.mouseDown(document.body);
    expect(screen.getByRole("menu", { name: /More options/i }).closest("[data-slot=dropdown-menu]")).toHaveAttribute("data-state", "closed");
  });
});
