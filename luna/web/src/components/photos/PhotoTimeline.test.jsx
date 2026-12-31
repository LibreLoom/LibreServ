import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import PhotoThumb from "./PhotoThumb.jsx";
import PhotoTimeline, { groupByDay, groupByMatch } from "./PhotoTimeline.jsx";
import { photoSelectionKey } from "../../hooks/useMultiSelect.js";
import { resetSelectMode, setSelectMode } from "./selectModeStore.js";

describe("PhotoThumb animation", () => {
  it("is still on first paint and keeps its reduced-motion classes", () => {
    const photo = { name: "beach.jpg", path: "beach.jpg", drive_id: "d1", thumb: "/t.jpg" };
    render(<PhotoThumb photo={photo} />);

    const button = screen.getByRole("button", { name: "beach.jpg" });
    expect(button.className).not.toContain("animate-cascade-in");
    expect(button.className).toContain("m-press");
    // First paint is still: the fade belongs to the image arriving after its
    // thumbnail loads, not to the cell itself.
    expect(button.className).not.toContain("m-fade");
    expect(button.querySelector("img").className).toContain("m-fade");
  });

  it("keeps every thumbnail still instead of staggering an animation delay", () => {
    const photo = { name: "sunset.jpg", path: "sunset.jpg", drive_id: "d1" };
    render(<PhotoThumb photo={photo} />);

    const button = screen.getByRole("button", { name: "sunset.jpg" });
    // First paint is still: no cascade and no per-cell stagger.
    expect(button.style.animationDelay).toBe("");
    expect(button.style.animationFillMode).toBe("");
    expect(button.className).not.toContain("animate-cascade-in");
  });

  it("draws a thumbnail still wherever it lands, with no cascade cap", () => {
    const photo = { name: "mountain.jpg", path: "mountain.jpg", drive_id: "d1" };
    render(<PhotoThumb photo={photo} />);

    const button = screen.getByRole("button", { name: "mountain.jpg" });
    // A page loaded after a scroll never waits out a cascade either.
    expect(button.style.animationDelay).toBe("");
    expect(button.className).not.toContain("animate-cascade-in");
  });

  it("marks the thumbnail loaded on load, without re-rendering the cell", () => {
    const photo = { name: "photo.jpg", path: "photo.jpg", drive_id: "d1", thumb: "/thumb.jpg" };
    const { container } = render(<PhotoThumb photo={photo} />);

    const img = container.querySelector("img");
    expect(img).toBeInTheDocument();
    expect(img?.className).toContain("m-fade");
    expect(img?.className).toContain("opacity-0");
    expect(img?.dataset.thumbLoaded).toBeUndefined();

    fireEvent.load(img);
    expect(img?.dataset.thumbLoaded).toBe("1");
  });
});

describe("PhotoTimeline thumbnails", () => {
  it("keeps every day's thumbnails still, with no stagger across date groups", () => {
    const photos = [
      { name: "p1.jpg", path: "p1.jpg", drive_id: "d1", taken_at: 1_700_000_000 },
      { name: "p2.jpg", path: "p2.jpg", drive_id: "d1", taken_at: 1_700_000_000 },
      { name: "p3.jpg", path: "p3.jpg", drive_id: "d1", taken_at: 1_600_000_000 },
    ];

    render(<PhotoTimeline photos={photos} onOpen={vi.fn()} />);

    for (const name of ["p1.jpg", "p2.jpg", "p3.jpg"]) {
      const button = screen.getByRole("button", { name });
      expect(button.style.animationDelay).toBe("");
      expect(button.className).not.toContain("animate-cascade-in");
    }
  });

  it("enters selection on long-press path via onToggle when selectMode", () => {
    const onToggle = vi.fn();
    const onOpen = vi.fn();
    const photos = [
      { name: "p1.jpg", path: "p1.jpg", drive_id: "d1", taken_at: 1_700_000_000 },
    ];
    // Cells read the mode from the store at event time (PhotosPage mirrors its
    // React state there), so a bare timeline needs the store set too.
    setSelectMode(true);
    render(
      <PhotoTimeline
        photos={photos}
        onToggle={onToggle}
        onOpen={onOpen}
      />,
    );
    try {
      fireEvent.click(screen.getByRole("button", { name: "p1.jpg" }));
      expect(onToggle).toHaveBeenCalled();
      expect(onOpen).not.toHaveBeenCalled();
    } finally {
      resetSelectMode();
    }
  });

  it("offers Select day when selectMode and onSelectDay are set", () => {
    const onSelectDay = vi.fn();
    const photos = [
      { name: "p1.jpg", path: "p1.jpg", drive_id: "d1", taken_at: 1_700_000_000 },
      { name: "p2.jpg", path: "p2.jpg", drive_id: "d1", taken_at: 1_700_000_000 },
    ];
    render(
      <PhotoTimeline
        photos={photos}
        selectMode
        onSelectDay={onSelectDay}
        selectedKeys={new Set()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Select day/i }));
    expect(onSelectDay).toHaveBeenCalled();
    expect(onSelectDay.mock.calls[0][0]).toHaveLength(2);
  });

  it("reserves the Select day button's height in the day header", () => {
    const photos = [
      { name: "p1.jpg", path: "p1.jpg", drive_id: "d1", taken_at: 1_700_000_000 },
    ];
    const { rerender } = render(<PhotoTimeline photos={photos} />);
    const header = screen.getByRole("button", { name: /Collapse/i }).parentElement;
    expect(header?.className).toContain("min-h-12");
    rerender(
      <PhotoTimeline
        photos={photos}
        selectMode
        onSelectDay={vi.fn()}
        selectedKeys={new Set()}
      />,
    );
    expect(screen.getByRole("button", { name: /Select day/i })).toBeInTheDocument();
    expect(header?.className).toContain("min-h-12");
    rerender(
      <PhotoTimeline
        photos={photos}
        selectMode
        onSelectDay={vi.fn()}
        selectedKeys={new Set([photoSelectionKey(photos[0])])}
      />,
    );
    const selectedBtn = screen.getByRole("button", { name: /Day selected/i });
    expect(selectedBtn.className).toContain("border-2");
    expect(selectedBtn.className).toContain("hover:border-secondary");
    expect(selectedBtn.className).toContain("hover:not-focus-visible:ring-0");
  });

  it("slides the collapsed count pill and the Select day button on the x axis", async () => {
    const photos = [
      { name: "p1.jpg", path: "p1.jpg", drive_id: "d1", taken_at: 1_700_000_000 },
      { name: "p2.jpg", path: "p2.jpg", drive_id: "d1", taken_at: 1_700_000_000 },
    ];
    const { container } = render(
      <PhotoTimeline
        photos={photos}
        selectMode
        onSelectDay={vi.fn()}
        selectedKeys={new Set()}
      />,
    );
    const select = container.querySelector('[data-slot="photos-day-select"]');
    expect(select?.className).toContain("m-slide");
    expect(select?.getAttribute("data-open")).toBe("true");
    expect(/** @type {HTMLElement} */ (select).style.gridTemplateColumns).toBe("1fr");

    fireEvent.click(screen.getByRole("button", { name: /Collapse/i }));
    await waitFor(() => {
      expect(container.querySelector('[data-slot="photos-day-count"]')).not.toBeNull();
    });
    const count = container.querySelector('[data-slot="photos-day-count"]');
    await waitFor(() => {
      expect(count?.getAttribute("data-open")).toBe("true");
    });
    expect(count?.className).toContain("m-slide");
    expect(/** @type {HTMLElement} */ (count).style.gridTemplateColumns).toBe("1fr");
    expect(count?.textContent).toBe("2 photos");

    fireEvent.click(screen.getByRole("button", { name: /Expand/i }));
    expect(count?.getAttribute("data-open")).toBe("false");
    expect(/** @type {HTMLElement} */ (count).style.gridTemplateColumns).toBe("0fr");
    expect(/** @type {HTMLElement} */ (count).style.opacity).toBe("0");
  });

  it("crossfades the Select day label out and Day selected in on m-fade", async () => {
    const photos = [
      { name: "p1.jpg", path: "p1.jpg", drive_id: "d1", taken_at: 1_700_000_000 },
    ];
    const { container, rerender } = render(
      <PhotoTimeline
        photos={photos}
        selectMode
        onSelectDay={vi.fn()}
        selectedKeys={new Set()}
      />,
    );

    rerender(
      <PhotoTimeline
        photos={photos}
        selectMode
        onSelectDay={vi.fn()}
        selectedKeys={new Set([photoSelectionKey(photos[0])])}
      />,
    );

    const button = screen.getByRole("button", { name: /Day selected/i });
    const leaving = container.querySelector('[data-leaving="true"]');
    expect(leaving?.textContent).toBe("Select day");
    expect(leaving?.getAttribute("aria-hidden")).toBe("true");
    expect(leaving?.className).toContain("m-fade");
    expect(leaving?.className).toContain("opacity-100");
    const current = button.querySelector('[data-slot="photos-day-select-label"] > span:last-child');
    expect(current?.className).toContain("m-fade");
    expect(current?.className).toContain("opacity-0");

    await waitFor(() => {
      expect(container.querySelector('[data-leaving="true"]')).toBeNull();
    });
    expect(button.textContent).toBe("Day selected");
  });

  it("keeps Select day available while the day is collapsed", () => {
    const onSelectDay = vi.fn();
    const photos = [
      { name: "p1.jpg", path: "p1.jpg", drive_id: "d1", taken_at: 1_700_000_000 },
      { name: "p2.jpg", path: "p2.jpg", drive_id: "d1", taken_at: 1_700_000_000 },
    ];
    render(
      <PhotoTimeline
        photos={photos}
        selectMode
        onSelectDay={onSelectDay}
        selectedKeys={new Set()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Collapse/i }));
    fireEvent.click(screen.getByRole("button", { name: /Select day/i }));
    expect(onSelectDay).toHaveBeenCalled();
    expect(onSelectDay.mock.calls[0][0]).toHaveLength(2);
  });

  it("can collapse a day with the chevron control", () => {
    const photos = [
      { name: "p1.jpg", path: "p1.jpg", drive_id: "d1", taken_at: 1_700_000_000 },
    ];
    render(<PhotoTimeline photos={photos} />);
    expect(screen.getByRole("button", { name: "p1.jpg" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Collapse/i }));
    expect(screen.queryByRole("button", { name: "p1.jpg" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Expand/i }));
    expect(screen.getByRole("button", { name: "p1.jpg" })).toBeInTheDocument();
  });

  it("keeps a gutter inside the day clip so the selected ring is not cut off", () => {
    const photos = [
      { name: "p1.jpg", path: "p1.jpg", drive_id: "d1", taken_at: 1_700_000_000 },
    ];
    const { container } = render(<PhotoTimeline photos={photos} />);
    const grid = container.querySelector("[data-thumb-group]");
    const inner = grid?.parentElement;
    const clip = inner?.parentElement;
    // The height spring clips the day box; the ring gutter has to sit inside
    // that box rather than outside it.
    expect(clip?.className).toContain("overflow-clip");
    expect(clip?.className).toMatch(/\bpx-1\b/);
    expect(clip?.className).toMatch(/-mx-1/);
    expect(inner?.className).toContain("flow-root");
    expect(inner?.className).toMatch(/\bpy-1\b/);
    expect(grid?.className).toMatch(/\bp-1\b/);
    expect(grid?.className).toMatch(/-m-1/);
  });
});

const DAY = 86_400;
/** @param {number} n @param {number} [from] */
function photoList(n, from = 0) {
  return Array.from({ length: n }, (_, i) => ({
    name: `p${from + i}.jpg`,
    path: `p${from + i}.jpg`,
    drive_id: "d1",
    // Five photos a day, newest first.
    taken_at: 1_700_000_000 - Math.floor((from + i) / 5) * DAY,
  }));
}

describe("groupByDay", () => {
  it("keeps the earlier days when a page is added to the end", () => {
    const first = photoList(12);
    const a = groupByDay(first);
    const b = groupByDay([...first, ...photoList(8, 12)], a);
    expect(a.groups).toHaveLength(3);
    expect(b.groups).toHaveLength(4);
    // Days the new page doesn't touch are the same objects; the day it continues is new.
    expect(b.groups[0]).toBe(a.groups[0]);
    expect(b.groups[1]).toBe(a.groups[1]);
    expect(b.groups[2]).not.toBe(a.groups[2]);
    expect(a.groups[2].items).toHaveLength(2);
    expect(b.groups[2].items.map((i) => i.index)).toEqual([10, 11, 12, 13, 14]);
    expect(b.groups[3].items.map((i) => i.index)).toEqual([15, 16, 17, 18, 19]);
    expect(b).toEqual(groupByDay([...first, ...photoList(8, 12)]));
  });

  it("groups the whole list again when earlier photos changed", () => {
    const a = groupByDay(photoList(12));
    const changed = photoList(14);
    const b = groupByDay(changed, a);
    expect(b.groups[0]).not.toBe(a.groups[0]);
    expect(b.groups[0].items[0].photo).toBe(changed[0]);
    expect(b).toEqual(groupByDay(changed));
  });

  it("puts a later photo of an earlier day into that day", () => {
    const first = photoList(5);
    const a = groupByDay(first);
    const late = { ...photoList(1)[0], name: "late.jpg", path: "late.jpg" };
    const b = groupByDay([...first, late], a);
    expect(b.groups).toHaveLength(1);
    expect(b.groups[0].items.at(-1)).toEqual({ photo: late, index: 5 });
  });

  it("groups only the new suffix when given an append signal", () => {
    const first = photoList(12);
    const added = photoList(8, 12);
    const a = groupByDay(first);
    const b = groupByDay([...first, ...added], a, true);
    expect(b).toEqual(groupByDay([...first, ...added]));
    expect(b.groups[0]).toBe(a.groups[0]);
    expect(b.groups[1]).toBe(a.groups[1]);
  });
});

describe("PhotoTimeline next page", () => {
  afterEach(() => {
    // Unmount while the stubs are still there: the timeline's effects use them.
    cleanup();
    vi.unstubAllGlobals();
  });

  function stubObservers() {
    /** @type {((entries: any[]) => void)[]} */
    const callbacks = [];
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(/** @type {any} */ cb) {
          callbacks.push(cb);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.stubGlobal("requestAnimationFrame", (/** @type {() => void} */ cb) => {
      cb();
      return 1;
    });
    return callbacks;
  }

  it("draws an asked-for page's first photos at once and the rest after", async () => {
    const callbacks = stubObservers();
    const onLoadMore = vi.fn();
    const first = photoList(20);
    const { rerender } = render(<PhotoTimeline photos={first} hasMore onLoadMore={onLoadMore} />);
    act(() => callbacks.forEach((cb) => cb([{ isIntersecting: true, target: null }])));
    expect(onLoadMore).toHaveBeenCalledTimes(1);
    rerender(<PhotoTimeline photos={[...first, ...photoList(80, 20)]} hasMore onLoadMore={onLoadMore} />);
    // Up to the 36th new photo (p55), and the rest of its day (p56–p59).
    expect(screen.getByRole("button", { name: "p59.jpg" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "p60.jpg" })).not.toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "p99.jpg" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /^p\d+\.jpg$/ })).toHaveLength(100);
  });

  it("asks once when the sentinel reports the same page repeatedly", () => {
    const callbacks = stubObservers();
    const onLoadMore = vi.fn();
    render(<PhotoTimeline photos={photoList(20)} hasMore onLoadMore={onLoadMore} />);
    act(() => {
      for (const cb of callbacks) {
        cb([{ isIntersecting: true, target: null }]);
        cb([{ isIntersecting: true, target: null }]);
      }
    });
    expect(onLoadMore).toHaveBeenCalledOnce();
  });

  it("selects a whole day while the rest of the page is still to come", () => {
    // The rest waits for an idle moment that never comes here.
    const callbacks = stubObservers();
    vi.stubGlobal("requestIdleCallback", () => 1);
    vi.stubGlobal("cancelIdleCallback", () => {});
    const onSelectDay = vi.fn();
    const first = photoList(20);
    const props = { hasMore: true, onLoadMore: vi.fn(), selectMode: true, selectedKeys: new Set(), onSelectDay };
    const { rerender } = render(<PhotoTimeline photos={first} {...props} />);
    act(() => callbacks.forEach((cb) => cb([{ isIntersecting: true, target: null }])));
    rerender(<PhotoTimeline photos={[...first, ...photoList(80, 20)]} {...props} />);
    expect(screen.queryByRole("button", { name: "p60.jpg" })).not.toBeInTheDocument();
    const day = screen.getByRole("button", { name: "p59.jpg" }).closest("section");
    fireEvent.click(within(/** @type {HTMLElement} */ (day)).getByRole("button", { name: /Select day/i }));
    expect(onSelectDay.mock.calls[0][0].map((/** @type {any} */ p) => p.name)).toEqual([
      "p55.jpg", "p56.jpg", "p57.jpg", "p58.jpg", "p59.jpg",
    ]);
  });
});

describe("PhotoTimeline search groups", () => {
  it("groups results by match reason in a stable order", () => {
    const photos = [
      { name: "shown.jpg", path: "shown.jpg", drive_id: "d1", taken_at: 3, match: "photo" },
      { name: "named.jpg", path: "named.jpg", drive_id: "d1", taken_at: 2, match: "name" },
      { name: "text.jpg", path: "text.jpg", drive_id: "d1", taken_at: 1, match: "content" },
    ];
    const grouping = groupByMatch(photos);
    expect(grouping.groups.map((group) => group.label)).toEqual([
      "Matched by name",
      "Text in photo",
      "What the photo shows",
    ]);
    expect(grouping.groups.map((group) => group.items.length)).toEqual([1, 1, 1]);

    render(
      <PhotoTimeline
        photos={photos}
        groupedByMatch
        selectMode
        selectedKeys={new Set()}
        onSelectDay={vi.fn()}
      />,
    );
    expect(screen.getAllByRole("heading").map((heading) => heading.textContent)).toEqual([
      "Matched by name",
      "Text in photo",
      "What the photo shows",
    ]);
    expect(screen.getAllByRole("button", { name: /Select group/i })).toHaveLength(3);
    expect(screen.queryByRole("button", { name: /Select day/i })).not.toBeInTheDocument();
  });
});

