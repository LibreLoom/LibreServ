import { fireEvent, render, screen } from "@testing-library/react";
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

  it("shows an indexing failure inside the search bar", () => {
    renderToolbar({
      indexStatus: {
        finding: false,
        reading: false,
        foundCount: 0,
        driveLabel: null,
        left: null,
        issue: {
          failedDrives: [{ id: "d1", label: "Family photos" }],
          onRescan: vi.fn(),
        },
      },
    });
    const status = /** @type {HTMLElement} */ (
      document.querySelector("[data-slot=photos-index-status]")
    );
    expect(status).toHaveTextContent("Family photos");
    expect(status.closest('[data-slot="photos-toolbar"] > div')).toBeTruthy();
  });

  it("hints at dates, places, and photo content in both fields", () => {
    const { rerender } = render(
      <PhotosToolbar
        segments={SEGMENTS}
        segment="library"
        onSegmentChange={vi.fn()}
        query=""
        onQueryChange={vi.fn()}
        isDesktop={true}
      />,
    );
    const desktop = screen.getByRole("searchbox", { name: /Search photos/i });
    expect(desktop.getAttribute("placeholder")).toMatch(
      /dates, places, or what’s shown or written in photos/i,
    );
    rerender(
      <PhotosToolbar
        segments={SEGMENTS}
        segment="library"
        onSegmentChange={vi.fn()}
        query=""
        onQueryChange={vi.fn()}
        isDesktop={false}
      />,
    );
    const mobile = screen.getByRole("searchbox", { name: /Search photos/i });
    expect(mobile.getAttribute("placeholder")).toBe(desktop.getAttribute("placeholder"));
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

  it("keeps the Select button mounted across label swaps without sizers", () => {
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
    expect(container.querySelectorAll('[data-slot="photos-select-sizer"]')).toHaveLength(0);

    const selectButton = screen.getByRole("button", { name: "Select" });
    fireEvent.click(selectButton);
    expect(props.onSelectModeChange).toHaveBeenCalledWith(true);

    rerender(<PhotosToolbar {...props} selectMode={true} />);
    expect(screen.getByRole("button", { name: "Cancel" })).toBe(selectButton);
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

  it("closes the More menu on outside click", async () => {
    const user = userEvent.setup();
    renderToolbar({ onOpenDates: vi.fn() });
    await user.click(screen.getByRole("button", { name: /More options/i }));
    expect(screen.getByRole("menu", { name: /More options/i })).toBeInTheDocument();

    fireEvent.mouseDown(document.body);
    expect(screen.getByRole("menu", { name: /More options/i }).closest("[data-slot=dropdown-menu]")).toHaveAttribute("data-state", "closed");
  });
});
