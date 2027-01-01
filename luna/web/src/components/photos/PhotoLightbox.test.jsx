import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter } from "react-router-dom";
import { ShortcutsProvider } from "@libreloom/ui/context/ShortcutsContext.jsx";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import PhotoLightbox, { computeMaxZoom } from "./PhotoLightbox.jsx";
import { __resetBodyScrollLockForTests } from "../../utils/bodyScrollLock.js";

const photos = [
  {
    drive_id: "d1",
    path: "one.jpg",
    name: "one.jpg",
    kind: "image",
  },
  {
    drive_id: "d1",
    path: "two.jpg",
    name: "two.jpg",
    kind: "image",
  },
];

afterEach(() => {
  __resetBodyScrollLockForTests();
});

function renderLightbox(props = {}) {
  return render(
    <MemoryRouter>
      <ShortcutsProvider>
        <PhotoLightbox
          photos={photos}
          index={0}
          onClose={vi.fn()}
          onIndexChange={vi.fn()}
          {...props}
        />
      </ShortcutsProvider>
    </MemoryRouter>,
  );
}

describe("PhotoLightbox scroll lock", () => {
  it("locks document scroll while open and restores on unmount", () => {
    const { unmount } = renderLightbox();

    expect(screen.getByRole("dialog", { name: "one.jpg" })).toBeInTheDocument();
    expect(document.documentElement.hasAttribute("data-scroll-lock")).toBe(true);

    unmount();
    expect(document.documentElement.hasAttribute("data-scroll-lock")).toBe(false);
  });

  it("keeps page scroll locked if body.style.overflow is cleared (ModalCard pattern)", () => {
    renderLightbox();
    expect(document.documentElement.hasAttribute("data-scroll-lock")).toBe(true);

    // ModalCard clears inline overflow when its overlay stack empties.
    document.body.style.overflow = "hidden";
    document.body.style.overflow = "";

    expect(document.documentElement.hasAttribute("data-scroll-lock")).toBe(true);
    expect(screen.getByRole("dialog", { name: "one.jpg" })).toBeInTheDocument();
  });

  it("still navigates photos with arrow keys while scroll is locked", () => {
    const onIndexChange = vi.fn();
    renderLightbox({ onIndexChange });

    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(onIndexChange).toHaveBeenCalledWith(1);
  });
});

describe("PhotoLightbox guest mode", () => {
  it("hides favorite, album, share, trash, and folder actions", () => {
    renderLightbox({ mode: "guest" });
    expect(screen.queryByLabelText(/Favorite/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Add to album/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/^Share$/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Move to trash/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Open folder/i)).not.toBeInTheDocument();
    expect(screen.getByLabelText("Close")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Download/i })).toBeInTheDocument();
  });

  it("keeps download available for guests", () => {
    renderLightbox({ mode: "guest", downloadSrc: "/public/dl" });
    const link = screen.getByRole("link", { name: /Download/i });
    expect(link).toHaveAttribute("href", "/public/dl");
  });
});

describe("PhotoLightbox layout", () => {
  it("keeps the action strip under the photo so the details panel can fill the height beside it", async () => {
    renderLightbox();
    const dialog = screen.getByRole("dialog", { name: "one.jpg" });
    const stage = dialog.querySelector('[data-slot="photo-lightbox-stage"]');
    const actions = dialog.querySelector('[data-slot="photo-lightbox-actions"]');

    fireEvent.click(screen.getByRole("button", { name: "Photo details" }));
    const panel = await screen.findByRole("complementary", { name: "Photo details" });

    expect(actions.parentElement).toBe(stage.parentElement);
    expect(panel.parentElement).toBe(stage.parentElement.parentElement);
    expect(actions.parentElement).not.toBe(panel.parentElement);
  });
});

describe("PhotoLightbox filename motion", () => {
  function stage() {
    return /** @type {HTMLElement} */ (document.querySelector('[data-slot="photo-lightbox-stage"]'));
  }

  function labels() {
    return /** @type {HTMLElement[]} */ (Array.from(
      document.querySelectorAll('[data-slot="photo-lightbox-filename"] [data-filename-pane]'),
    ));
  }

  function labelFor(name) {
    return labels().find((el) => el.textContent === name);
  }

  it("lets only the current filename receive pointer events and text selection", () => {
    renderLightbox();
    const one = labelFor("one.jpg");
    const two = labelFor("two.jpg");

    expect(one).not.toHaveClass("pointer-events-none");
    expect(one).not.toHaveClass("select-none");
    expect(two).toHaveClass("pointer-events-none");
    expect(two).toHaveClass("select-none");
  });

  it("slides and crossfades each filename in lockstep with the carousel drag", () => {
    renderLightbox();
    const el = stage();
    const trackEl = /** @type {HTMLElement} */ (el.querySelector('[data-slot="photo-lightbox-track"]'));
    const step = (trackEl.clientWidth || window.innerWidth || 1) + 12;
    const one = labelFor("one.jpg");
    const two = labelFor("two.jpg");

    expect(one.style.opacity).toBe("1");
    expect(two.style.opacity).toBe("0");
    expect(two.getAttribute("aria-hidden")).toBe("true");

    // A quarter of a pane step: both filenames move a quarter of their own
    // low-amplitude travel and share the same progress as the photo.
    fireEvent.touchStart(el, { changedTouches: [{ identifier: 1, clientX: 500, clientY: 200 }] });
    fireEvent.touchMove(el, {
      changedTouches: [{ identifier: 1, clientX: 500 - step / 4, clientY: 200 }],
    });

    expect(one.style.transform).toBe("translate3d(-3px, 0px, 0px)");
    expect(one.style.opacity).toBe("0.75");
    expect(two.style.transform).toBe("translate3d(9px, 0px, 0px)");
    expect(two.style.opacity).toBe("0.25");
  });

  it("does not reveal the next filename during the settle overshoot", () => {
    vi.useFakeTimers();
    try {
      const three = [
        ...photos,
        { drive_id: "d1", path: "three.jpg", name: "three.jpg", kind: "image" },
      ];
      function Harness() {
        const [idx, setIdx] = useState(0);
        return (
          <MemoryRouter>
            <ShortcutsProvider>
              <PhotoLightbox
                photos={three}
                index={idx}
                onClose={vi.fn()}
                onIndexChange={setIdx}
              />
            </ShortcutsProvider>
          </MemoryRouter>
        );
      }
      render(<Harness />);
      const el = stage();
      fireEvent.touchStart(el, { changedTouches: [{ identifier: 1, clientX: 700, clientY: 200 }] });
      fireEvent.touchMove(el, { changedTouches: [{ identifier: 1, clientX: 100, clientY: 200 }] });
      fireEvent.touchEnd(el, { changedTouches: [{ identifier: 1, clientX: 100, clientY: 200 }] });

      let maxThirdOpacity = 0;
      for (let elapsed = 0; elapsed < 400; elapsed += 10) {
        act(() => { vi.advanceTimersByTime(10); });
        const third = labelFor("three.jpg");
        if (third) maxThirdOpacity = Math.max(maxThirdOpacity, parseFloat(third.style.opacity || "0"));
      }
      expect(maxThirdOpacity).toBe(0);

      act(() => { vi.advanceTimersByTime(1500); });
      expect(labelFor("two.jpg")?.style.opacity).toBe("1");
    } finally {
      vi.useRealTimers();
    }
  });

  it("settles the filename on the destination with the photo", () => {
    vi.useFakeTimers();
    try {
      function Harness() {
        const [idx, setIdx] = useState(0);
        return (
          <MemoryRouter>
            <ShortcutsProvider>
              <PhotoLightbox
                photos={photos}
                index={idx}
                onClose={vi.fn()}
                onIndexChange={setIdx}
              />
            </ShortcutsProvider>
          </MemoryRouter>
        );
      }
      render(<Harness />);
      const el = stage();
      const one = labelFor("one.jpg");
      const two = labelFor("two.jpg");

      fireEvent.touchStart(el, { changedTouches: [{ identifier: 1, clientX: 700, clientY: 200 }] });
      fireEvent.touchMove(el, { changedTouches: [{ identifier: 1, clientX: 100, clientY: 200 }] });
      fireEvent.touchEnd(el, { changedTouches: [{ identifier: 1, clientX: 100, clientY: 200 }] });

      act(() => { vi.advanceTimersByTime(80); });
      const oneMid = parseFloat(one.style.opacity);
      const twoMid = parseFloat(two.style.opacity);
      expect(oneMid).toBeGreaterThan(0);
      expect(oneMid).toBeLessThan(1);
      expect(twoMid).toBeGreaterThan(0);
      expect(twoMid).toBeLessThan(1);

      act(() => { vi.advanceTimersByTime(1500); });
      expect(two.style.opacity).toBe("1");
      expect(two.style.transform).toBe("translate3d(0px, 0px, 0px)");
      expect(one.style.opacity).toBe("0");
      expect(two.getAttribute("aria-hidden")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("PhotoLightbox fullscreen animations", () => {
  it("applies the unified fullscreen enter animation on open", () => {
    renderLightbox();
    const dialog = screen.getByRole("dialog", { name: "one.jpg" });
    expect(dialog).toHaveClass("m-layer");
      expect(dialog).toHaveAttribute("data-state", "open");
  });

  it("animates out with fullscreen exit class and invokes onClose after the exit on Close click", () => {
    vi.useFakeTimers();
    try {
      const onClose = vi.fn();
      renderLightbox({ onClose });

      const dialog = screen.getByRole("dialog", { name: "one.jpg" });
      expect(dialog).toHaveClass("m-layer");
      expect(dialog).toHaveAttribute("data-state", "open");

      fireEvent.click(screen.getByLabelText("Close"));

      expect(dialog).toHaveAttribute("data-state", "closed");
      expect(onClose).not.toHaveBeenCalled();

      // Scroll lock must remain held while exit animation is playing
      expect(document.documentElement.hasAttribute("data-scroll-lock")).toBe(true);

      vi.advanceTimersByTime(200);
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("animates out with fullscreen exit class and invokes onClose after the exit on Escape", () => {
    vi.useFakeTimers();
    try {
      const onClose = vi.fn();
      renderLightbox({ onClose });

      const dialog = screen.getByRole("dialog", { name: "one.jpg" });
      expect(dialog).toHaveClass("m-layer");
      expect(dialog).toHaveAttribute("data-state", "open");

      fireEvent.keyDown(window, { key: "Escape" });

      expect(dialog).toHaveAttribute("data-state", "closed");
      expect(onClose).not.toHaveBeenCalled();

      vi.advanceTimersByTime(200);
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("animates out with the fullscreen exit class when opened from a grid tile", () => {
    vi.useFakeTimers();
    try {
      const onClose = vi.fn();
      const originEl = document.createElement("div");
      originEl.getBoundingClientRect = () => ({
        left: 10,
        top: 10,
        width: 100,
        height: 100,
        right: 110,
        bottom: 110,
        x: 10,
        y: 10,
        toJSON: () => ({}),
      });
      renderLightbox({ onClose, originEl });

      const dialog = screen.getByRole("dialog", { name: "one.jpg" });
      fireEvent.click(screen.getByLabelText("Close"));

      expect(dialog).toHaveAttribute("data-state", "closed");
      expect(dialog).toHaveClass("m-layer");
      expect(onClose).not.toHaveBeenCalled();

      vi.advanceTimersByTime(200);
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("animates out when open prop switches to false", () => {
    vi.useFakeTimers();
    try {
      const onClose = vi.fn();
      const { rerender } = render(
        <MemoryRouter>
          <PhotoLightbox
            photos={photos}
            index={0}
            open={true}
            onClose={onClose}
            onIndexChange={vi.fn()}
          />
        </MemoryRouter>,
      );

      const dialog = screen.getByRole("dialog", { name: "one.jpg" });
      expect(dialog).toHaveClass("m-layer");
      expect(dialog).toHaveAttribute("data-state", "open");

      rerender(
        <MemoryRouter>
          <PhotoLightbox
            photos={photos}
            index={0}
            open={false}
            onClose={onClose}
            onIndexChange={vi.fn()}
          />
        </MemoryRouter>,
      );

      expect(dialog).toHaveAttribute("data-state", "closed");
      expect(onClose).not.toHaveBeenCalled();

      vi.advanceTimersByTime(200);
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the lightbox open if it reopens before the exit finishes", () => {
    vi.useFakeTimers();
    try {
      const onClose = vi.fn();
      const onIndexChange = vi.fn();
      const view = (open, index) => (
        <MemoryRouter>
          <ShortcutsProvider>
            <PhotoLightbox photos={photos} index={index} open={open} onClose={onClose} onIndexChange={onIndexChange} />
          </ShortcutsProvider>
        </MemoryRouter>
      );
      const { rerender } = render(view(true, 0));
      rerender(view(false, 0));
      expect(screen.getByRole("dialog")).toHaveAttribute("data-state", "closed");
      rerender(view(true, 1));
      act(() => { vi.advanceTimersByTime(200); });

      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByRole("dialog", { name: "two.jpg" })).toHaveAttribute("data-state", "open");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("PhotoLightbox swipe navigation", () => {
  function stage() {
    return document.querySelector('[data-slot="photo-lightbox-stage"]');
  }

  it("ignores another finger lifting and settles a cancelled swipe without navigating", () => {
    const onIndexChange = vi.fn();
    renderLightbox({ onIndexChange });
    const el = stage();
    fireEvent.touchStart(el, { changedTouches: [{ identifier: 1, clientX: 500, clientY: 200 }] });
    fireEvent.touchMove(el, { changedTouches: [{ identifier: 1, clientX: 10, clientY: 200 }] });
    fireEvent.touchEnd(el, { changedTouches: [{ identifier: 2, clientX: 10, clientY: 200 }] });
    fireEvent.touchCancel(el, { changedTouches: [{ identifier: 1, clientX: 10, clientY: 200 }] });

    expect(onIndexChange).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "one.jpg" })).toBeInTheDocument();
  });

  function swipe(el, from, to) {
    fireEvent.touchStart(el, { changedTouches: [{ clientX: from, clientY: 200 }] });
    fireEvent.touchMove(el, { changedTouches: [{ clientX: (from + to) / 2, clientY: 200 }] });
    fireEvent.touchMove(el, { changedTouches: [{ clientX: to, clientY: 200 }] });
    fireEvent.touchEnd(el, { changedTouches: [{ clientX: to, clientY: 200 }] });
  }

  // Same gesture with the fake clock ticking between moves, so the velocity
  // tracker sees a real fling.
  function flick(el, from, to) {
    fireEvent.touchStart(el, { changedTouches: [{ clientX: from, clientY: 200 }] });
    act(() => { vi.advanceTimersByTime(30); });
    fireEvent.touchMove(el, { changedTouches: [{ clientX: (from + to) / 2, clientY: 200 }] });
    act(() => { vi.advanceTimersByTime(30); });
    fireEvent.touchMove(el, { changedTouches: [{ clientX: to, clientY: 200 }] });
    act(() => { vi.advanceTimersByTime(20); });
    fireEvent.touchEnd(el, { changedTouches: [{ clientX: to, clientY: 200 }] });
  }

  it("advances to the next photo on a committed left swipe", () => {
    vi.useFakeTimers();
    try {
      const onIndexChange = vi.fn();
      renderLightbox({ onIndexChange });
      swipe(stage(), 700, 100);
      act(() => { vi.advanceTimersByTime(1500); });
      expect(onIndexChange).toHaveBeenCalledWith(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("goes back on a committed right swipe", () => {
    vi.useFakeTimers();
    try {
      const onIndexChange = vi.fn();
      renderLightbox({ index: 1, onIndexChange });
      swipe(stage(), 100, 700);
      act(() => { vi.advanceTimersByTime(1500); });
      expect(onIndexChange).toHaveBeenCalledWith(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("snaps back without navigating on a short swipe", () => {
    vi.useFakeTimers();
    try {
      const onIndexChange = vi.fn();
      renderLightbox({ onIndexChange });
      swipe(stage(), 300, 250);
      act(() => { vi.advanceTimersByTime(1500); });
      expect(onIndexChange).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not navigate past the last photo", () => {
    vi.useFakeTimers();
    try {
      const onIndexChange = vi.fn();
      renderLightbox({ index: 1, onIndexChange });
      swipe(stage(), 500, 100);
      act(() => { vi.advanceTimersByTime(1500); });
      expect(onIndexChange).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a slow long swipe advances only one photo", () => {
    vi.useFakeTimers();
    try {
      const four = [
        ...photos,
        { drive_id: "d1", path: "three.jpg", name: "three.jpg", kind: "image" },
        { drive_id: "d1", path: "four.jpg", name: "four.jpg", kind: "image" },
      ];
      const onIndexChange = vi.fn();
      renderLightbox({ photos: four, onIndexChange });
      const el = stage();
      fireEvent.touchStart(el, { changedTouches: [{ identifier: 1, clientX: 1000, clientY: 200 }] });
      for (const x of [750, 500, 250, 0]) {
        act(() => { vi.advanceTimersByTime(250); });
        fireEvent.touchMove(el, { changedTouches: [{ identifier: 1, clientX: x, clientY: 200 }] });
      }
      fireEvent.touchEnd(el, { changedTouches: [{ identifier: 1, clientX: 0, clientY: 200 }] });

      expect(onIndexChange).toHaveBeenCalledTimes(1);
      expect(onIndexChange).toHaveBeenLastCalledWith(1);
      act(() => { vi.advanceTimersByTime(1500); });
    } finally {
      vi.useRealTimers();
    }
  });

  it("a really fast fling can skip more than one photo", () => {
    vi.useFakeTimers();
    try {
      const four = [
        ...photos,
        { drive_id: "d1", path: "three.jpg", name: "three.jpg", kind: "image" },
        { drive_id: "d1", path: "four.jpg", name: "four.jpg", kind: "image" },
      ];
      const onIndexChange = vi.fn();
      renderLightbox({ photos: four, onIndexChange });
      const el = stage();
      fireEvent.touchStart(el, { changedTouches: [{ identifier: 1, clientX: 1000, clientY: 200 }] });
      act(() => { vi.advanceTimersByTime(50); });
      fireEvent.touchMove(el, { changedTouches: [{ identifier: 1, clientX: 650, clientY: 200 }] });
      act(() => { vi.advanceTimersByTime(50); });
      fireEvent.touchMove(el, { changedTouches: [{ identifier: 1, clientX: 300, clientY: 200 }] });
      fireEvent.touchEnd(el, { changedTouches: [{ identifier: 1, clientX: 300, clientY: 200 }] });

      expect(onIndexChange).toHaveBeenLastCalledWith(2);
      act(() => { vi.advanceTimersByTime(1500); });
    } finally {
      vi.useRealTimers();
    }
  });

  it("commits at release and never re-centers the previous pane", () => {
    vi.useFakeTimers();
    try {
      const four = [
        ...photos,
        { drive_id: "d1", path: "three.jpg", name: "three.jpg", kind: "image" },
        { drive_id: "d1", path: "four.jpg", name: "four.jpg", kind: "image" },
      ];
      let domAtEmit = null;
      let firstPaneAtEmit = null;
      function Harness() {
        const [idx, setIdx] = useState(1);
        return (
          <MemoryRouter>
            <PhotoLightbox
              photos={four}
              index={idx}
              onClose={vi.fn()}
              onIndexChange={(i) => {
                const trackEl = /** @type {HTMLElement} */ (
                  stage().querySelector('[data-slot="photo-lightbox-track"]')
                );
                // The commit fires at release, mid-flight: the DOM still holds
                // the drag position under the pre-shift pane window.
                domAtEmit = trackEl.style.transform;
                firstPaneAtEmit = trackEl.querySelector("img")?.getAttribute("src");
                setIdx(i);
              }}
            />
          </MemoryRouter>
        );
      }
      render(<Harness />);
      const trackEl = /** @type {HTMLElement} */ (
        stage().querySelector('[data-slot="photo-lightbox-track"]')
      );
      const step = (trackEl.clientWidth || window.innerWidth || 1) + 12;

      swipe(stage(), 700, 100);
      // Emit happens synchronously at touchend — the DOM shows the release
      // position (px), and the pane window has not shifted yet.
      expect(domAtEmit).toMatch(/^translate3d\(-?\d+(\.\d+)?px, 0px, 0px\)$/);
      expect(firstPaneAtEmit).toContain("one.jpg");

      act(() => { vi.advanceTimersByTime(1500); });
      // Landed on pane 2: window re-anchored to [1,2,3], so -step centers it.
      expect(trackEl.style.transform).toBe(`translate3d(${-step}px, 0px, 0px)`);
      expect(trackEl.querySelector("img")?.getAttribute("src")).toContain("two.jpg");
    } finally {
      vi.useRealTimers();
    }
  });

  it("advances once per swipe — chained mid-spring swipes stack", () => {
    vi.useFakeTimers();
    try {
      const four = [
        ...photos,
        { drive_id: "d1", path: "three.jpg", name: "three.jpg", kind: "image" },
        { drive_id: "d1", path: "four.jpg", name: "four.jpg", kind: "image" },
      ];
      const onIndexChange = vi.fn();
      function Harness() {
        const [idx, setIdx] = useState(0);
        return (
          <MemoryRouter>
            <PhotoLightbox
              photos={four}
              index={idx}
              onClose={vi.fn()}
              onIndexChange={(i) => {
                onIndexChange(i);
                setIdx(i);
              }}
            />
          </MemoryRouter>
        );
      }
      render(<Harness />);

      // First swipe commits to 1; a second swipe mid-spring must chain onto
      // the pending destination — not fall back to the stale anchor.
      swipe(stage(), 700, 100);
      expect(onIndexChange).toHaveBeenLastCalledWith(1);
      act(() => { vi.advanceTimersByTime(120); });
      flick(stage(), 700, 300);
      act(() => { vi.advanceTimersByTime(1500); });

      expect(onIndexChange).toHaveBeenLastCalledWith(2);
      const trackEl = /** @type {HTMLElement} */ (
        stage().querySelector('[data-slot="photo-lightbox-track"]')
      );
      const step = (trackEl.clientWidth || window.innerWidth || 1) + 12;
      expect(trackEl.style.transform).toBe(`translate3d(${-step}px, 0px, 0px)`);
      expect(screen.getByRole("dialog", { name: "three.jpg" })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a slow long drag crosses panes under the finger but commits only one photo", () => {
    vi.useFakeTimers();
    try {
      const four = [
        ...photos,
        { drive_id: "d1", path: "three.jpg", name: "three.jpg", kind: "image" },
        { drive_id: "d1", path: "four.jpg", name: "four.jpg", kind: "image" },
      ];
      const onIndexChange = vi.fn();
      function Harness() {
        const [idx, setIdx] = useState(0);
        return (
          <MemoryRouter>
            <PhotoLightbox
              photos={four}
              index={idx}
              onClose={vi.fn()}
              onIndexChange={(i) => {
                onIndexChange(i);
                setIdx(i);
              }}
            />
          </MemoryRouter>
        );
      }
      render(<Harness />);
      const el = stage();
      const trackEl = /** @type {HTMLElement} */ (
        el.querySelector('[data-slot="photo-lightbox-track"]')
      );

      // ~2.8 pane-widths: the window grows under the finger instead of
      // dead-stopping at the first neighbor like the old mounted-edge clamp.
      fireEvent.touchStart(el, { changedTouches: [{ identifier: 1, clientX: 3000, clientY: 200 }] });
      fireEvent.touchMove(el, { changedTouches: [{ identifier: 1, clientX: 1500, clientY: 200 }] });
      fireEvent.touchMove(el, { changedTouches: [{ identifier: 1, clientX: 100, clientY: 200 }] });
      expect(trackEl.children.length).toBe(4);
      expect(trackEl.querySelector('img[alt="four.jpg"]')).toBeNull();

      // Releasing slowly commits only the adjacent photo, never skips ahead.
      fireEvent.touchEnd(el, { changedTouches: [{ identifier: 1, clientX: 100, clientY: 200 }] });
      expect(onIndexChange).toHaveBeenLastCalledWith(1);

      act(() => { vi.advanceTimersByTime(1500); });
      const step = (trackEl.clientWidth || window.innerWidth || 1) + 12;
      expect(trackEl.style.transform).toBe(`translate3d(${-step}px, 0px, 0px)`);
      expect(screen.getByRole("dialog", { name: "two.jpg" })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a backward chained swipe shifts the window without teleporting the track", () => {
    vi.useFakeTimers();
    try {
      const four = [
        ...photos,
        { drive_id: "d1", path: "three.jpg", name: "three.jpg", kind: "image" },
        { drive_id: "d1", path: "four.jpg", name: "four.jpg", kind: "image" },
      ];
      const transforms = /** @type {string[]} */ ([]);
      function Harness() {
        const [idx, setIdx] = useState(2);
        return (
          <MemoryRouter>
            <PhotoLightbox
              photos={four}
              index={idx}
              onClose={vi.fn()}
              onIndexChange={(i) => {
                transforms.push(trackTransform());
                setIdx(i);
              }}
            />
          </MemoryRouter>
        );
      }
      function trackTransform() {
        const el = /** @type {HTMLElement} */ (
          stage().querySelector('[data-slot="photo-lightbox-track"]')
        );
        return el.style.transform;
      }
      render(<Harness />);
      const trackEl = /** @type {HTMLElement} */ (
        stage().querySelector('[data-slot="photo-lightbox-track"]')
      );
      const step = (trackEl.clientWidth || window.innerWidth || 1) + 12;

      // Swipe right (back) past the anchor: the commit render prepends pane 0,
      // shifting every pane's DOM-x — the compensation effect must keep the
      // track's translate continuous, never jumping to a calc() prop write.
      swipe(stage(), 100, 900);
      expect(transforms.length).toBeGreaterThan(0);
      for (const t of transforms) {
        expect(t).toMatch(/^translate3d\(-?\d+(\.\d+)?px, 0px, 0px\)$/);
        expect(t).not.toContain("calc");
      }
      act(() => { vi.advanceTimersByTime(1500); });
      // Landed on pane 1: window [0,2], translate = -step centers it.
      expect(trackEl.style.transform).toBe(`translate3d(${-step}px, 0px, 0px)`);
      expect(screen.getByRole("dialog", { name: "two.jpg" })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rapid Next clicks chain — each click advances without waiting for the spring", () => {
    vi.useFakeTimers();
    try {
      const four = [
        ...photos,
        { drive_id: "d1", path: "three.jpg", name: "three.jpg", kind: "image" },
        { drive_id: "d1", path: "four.jpg", name: "four.jpg", kind: "image" },
      ];
      const onIndexChange = vi.fn();
      function Harness() {
        const [idx, setIdx] = useState(0);
        return (
          <MemoryRouter>
            <PhotoLightbox
              photos={four}
              index={idx}
              onClose={vi.fn()}
              onIndexChange={(i) => {
                onIndexChange(i);
                setIdx(i);
              }}
            />
          </MemoryRouter>
        );
      }
      render(<Harness />);

      const next = () => screen.getByRole("button", { name: "Next" });
      fireEvent.click(next());
      expect(onIndexChange).toHaveBeenLastCalledWith(1);
      // Second click lands mid-spring — it must retarget, not queue.
      act(() => { vi.advanceTimersByTime(60); });
      fireEvent.click(next());
      expect(onIndexChange).toHaveBeenLastCalledWith(2);
      act(() => { vi.advanceTimersByTime(60); });
      fireEvent.click(next());
      expect(onIndexChange).toHaveBeenLastCalledWith(3);

      act(() => { vi.advanceTimersByTime(2000); });
      expect(screen.getByRole("dialog", { name: "four.jpg" })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("springs the track and re-anchors on the new photo when index changes", () => {
    vi.useFakeTimers();
    try {
      const { rerender } = render(
        <MemoryRouter>
          <PhotoLightbox photos={photos} index={0} onClose={vi.fn()} onIndexChange={vi.fn()} />
        </MemoryRouter>,
      );
      const trackEl = /** @type {HTMLElement} */ (
        stage().querySelector('[data-slot="photo-lightbox-track"]')
      );

      rerender(
        <MemoryRouter>
          <PhotoLightbox photos={photos} index={1} onClose={vi.fn()} onIndexChange={vi.fn()} />
        </MemoryRouter>,
      );

      // Spring in flight: rAF writes a live px offset toward the next pane.
      act(() => { vi.advanceTimersByTime(80); });
      expect(trackEl.style.transform).toMatch(/-\d+(\.\d+)?px/);

      act(() => { vi.advanceTimersByTime(1500); });
      // Settled: re-anchored so pane 1 sits centered — one full slide step back.
      const step = (trackEl.clientWidth || window.innerWidth || 1) + 12;
      expect(trackEl.style.transform).toBe(`translate3d(${-step}px, 0px, 0px)`);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("PhotoLightbox pinch zoom", () => {
  function stage() {
    return document.querySelector('[data-slot="photo-lightbox-stage"]');
  }
  function currentPane() {
    return /** @type {HTMLElement} */ (document.querySelector("[data-current-photo]"));
  }
  function touch(id, x, y) {
    return { identifier: id, clientX: x, clientY: y };
  }
  function pinch(el, a0, b0, a1, b1) {
    fireEvent.touchStart(el, {
      changedTouches: [touch(1, a0[0], a0[1]), touch(2, b0[0], b0[1])],
    });
    fireEvent.touchMove(el, {
      changedTouches: [touch(1, a1[0], a1[1]), touch(2, b1[0], b1[1])],
    });
    fireEvent.touchEnd(el, {
      changedTouches: [touch(1, a1[0], a1[1]), touch(2, b1[0], b1[1])],
    });
  }
  function tap(el, x, y) {
    fireEvent.touchStart(el, { changedTouches: [touch(1, x, y)] });
    fireEvent.touchEnd(el, { changedTouches: [touch(1, x, y)] });
  }

  it("centers the newly selected photo when a pinch interrupts a swipe", () => {
    function Harness() {
      const [index, setIndex] = useState(0);
      return (
        <MemoryRouter>
          <PhotoLightbox photos={photos} index={index} onIndexChange={setIndex} onClose={vi.fn()} />
        </MemoryRouter>
      );
    }
    render(<Harness />);
    const el = stage();
    const track = currentPane().parentElement;
    const step = (track.clientWidth || window.innerWidth || 1) + 12;
    fireEvent.touchStart(el, { changedTouches: [touch(1, 800, 200)] });
    fireEvent.touchMove(el, { changedTouches: [touch(1, 100, 200)] });
    fireEvent.touchEnd(el, { changedTouches: [touch(1, 100, 200)] });
    expect(screen.getByRole("dialog", { name: "two.jpg" })).toBeInTheDocument();

    pinch(el, [200, 300], [300, 300], [150, 300], [350, 300]);
    expect(track.style.transform).toBe(`translate3d(${-step}px, 0px, 0px)`);
    expect(currentPane().style.transform).toContain("scale(2)");
  });

  it("pinches out to zoom anchored on the fingers' midpoint, without navigating", () => {
    const onIndexChange = vi.fn();
    renderLightbox({ onIndexChange });
    // Fingers spread 100px -> 200px around the same midpoint (250, 300).
    pinch(stage(), [200, 300], [300, 300], [150, 300], [350, 300]);
    expect(currentPane().style.transform).toContain("scale(2)");
    expect(currentPane().style.transform).toContain("translate3d(-250px, -300px, 0px)");
    expect(onIndexChange).not.toHaveBeenCalled();
  });

  it("pinching in past fit resists, then springs back to fit on release", () => {
    vi.useFakeTimers();
    try {
      renderLightbox();
      const el = stage();
      fireEvent.touchStart(el, { changedTouches: [touch(1, 200, 300), touch(2, 400, 300)] });
      fireEvent.touchMove(el, { changedTouches: [touch(1, 225, 300), touch(2, 325, 300)] });
      // Half the opening distance: soft scale below 1, not yet sprung back.
      expect(currentPane().style.transform).toContain("scale(0.825)");
      fireEvent.touchEnd(el, { changedTouches: [touch(1, 225, 300), touch(2, 325, 300)] });
      act(() => { vi.advanceTimersByTime(1500); });
      expect(currentPane().style.transform).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });

  it("pinching far out settles at the maximum zoom on release while keeping the midpoint pinned", () => {
    vi.useFakeTimers();
    try {
      renderLightbox();
      pinch(stage(), [200, 300], [300, 300], [-350, 300], [850, 300]);
      expect(currentPane().style.transform).toContain("scale(10.5)");
      expect(currentPane().style.transform).toContain("translate3d(-2375px, -2850px, 0px)");
      act(() => { vi.advanceTimersByTime(1500); });
      expect(currentPane().style.transform).toContain("scale(10)");
      // Midpoint (250, 300) stays pinned at (250, 300) instead of shrinking toward (0, 0).
      expect(currentPane().style.transform).toContain("translate3d(-2250px, -2700px, 0px)");
    } finally {
      vi.useRealTimers();
    }
  });

  it("ctrl+wheel overshoot settles back to the maximum zoom on pause", () => {
    vi.useFakeTimers();
    try {
      renderLightbox();
      const el = stage();
      for (let i = 0; i < 12; i += 1) {
        fireEvent.wheel(el, { deltaY: -100, ctrlKey: true, clientX: 250, clientY: 300 });
      }
      expect(currentPane().style.transform).toMatch(/scale\(10\.\d+\)/);
      act(() => { vi.advanceTimersByTime(1500); });
      expect(currentPane().style.transform).toContain("scale(10)");
      expect(currentPane().style.transform).not.toContain("scale(10.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("while zoomed, one finger pans the photo instead of swiping to the next", () => {
    const onIndexChange = vi.fn();
    renderLightbox({ onIndexChange });
    const el = stage();
    pinch(el, [200, 300], [300, 300], [150, 300], [350, 300]);
    fireEvent.touchStart(el, { changedTouches: [touch(1, 400, 400)] });
    fireEvent.touchMove(el, { changedTouches: [touch(1, 500, 450)] });
    fireEvent.touchEnd(el, { changedTouches: [touch(1, 500, 450)] });
    expect(currentPane().style.transform).toContain("translate3d(-150px, -250px, 0px)");
    expect(onIndexChange).not.toHaveBeenCalled();
  });

  it("lifting one finger mid-pinch hands over to a pan on the other finger", () => {
    const onIndexChange = vi.fn();
    renderLightbox({ onIndexChange });
    const el = stage();
    fireEvent.touchStart(el, { changedTouches: [touch(1, 200, 300), touch(2, 300, 300)] });
    fireEvent.touchMove(el, { changedTouches: [touch(1, 150, 300), touch(2, 350, 300)] });
    fireEvent.touchEnd(el, { changedTouches: [touch(2, 350, 300)] });
    fireEvent.touchMove(el, { changedTouches: [touch(1, 200, 350)] });
    fireEvent.touchEnd(el, { changedTouches: [touch(1, 200, 350)] });
    expect(currentPane().style.transform).toContain("translate3d(-200px, -250px, 0px)");
    expect(onIndexChange).not.toHaveBeenCalled();
  });

  it("double-tap zooms in at the tap and double-taps back out to fit", () => {
    vi.useFakeTimers();
    try {
      const onIndexChange = vi.fn();
      renderLightbox({ onIndexChange });
      const el = stage();
      tap(el, 400, 300);
      tap(el, 400, 300);
      act(() => { vi.advanceTimersByTime(1500); });
      expect(currentPane().style.transform).toContain("scale(2.5)");
      tap(el, 400, 300);
      tap(el, 400, 300);
      act(() => { vi.advanceTimersByTime(1500); });
      expect(currentPane().style.transform).toBe("");
      expect(onIndexChange).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("double-click zooms in at the click for pointer users", () => {
    vi.useFakeTimers();
    try {
      renderLightbox();
      fireEvent.doubleClick(stage(), { clientX: 400, clientY: 300 });
      act(() => { vi.advanceTimersByTime(1500); });
      expect(currentPane().style.transform).toContain("scale(2.5)");
    } finally {
      vi.useRealTimers();
    }
  });

  it("trackpad pinch (ctrl+wheel) zooms at the cursor; plain wheel does not", () => {
    renderLightbox();
    const el = stage();
    fireEvent.wheel(el, { deltaY: -100, clientX: 512, clientY: 384 });
    expect(currentPane().style.transform).toBe("");
    fireEvent.wheel(el, { deltaY: -100, ctrlKey: true, clientX: 512, clientY: 384 });
    expect(currentPane().style.transform).toMatch(/scale\(1\.22/);
  });

  it("pans a zoomed photo with wheel and two-axis trackpad scrolling", () => {
    const onIndexChange = vi.fn();
    renderLightbox({ onIndexChange });
    const el = stage();
    pinch(el, [200, 300], [300, 300], [150, 300], [350, 300]);

    expect(fireEvent.wheel(el, { deltaY: 2, deltaMode: 1 })).toBe(false);
    expect(currentPane().style.transform).toBe("translate3d(-250px, -332px, 0px) scale(2)");
    fireEvent.wheel(el, { deltaY: 12, shiftKey: true });
    expect(currentPane().style.transform).toBe("translate3d(-262px, -332px, 0px) scale(2)");
    fireEvent.wheel(el, { deltaX: -8, shiftKey: true });
    expect(currentPane().style.transform).toBe("translate3d(-254px, -332px, 0px) scale(2)");
    fireEvent.wheel(el, { deltaX: 4.5, deltaY: -10 });
    expect(currentPane().style.transform).toBe("translate3d(-258.5px, -322px, 0px) scale(2)");
    fireEvent.wheel(el, { deltaX: -10000, deltaY: -10000 });
    expect(currentPane().style.transform).toBe("translate3d(0px, 0px, 0px) scale(2)");
    expect(onIndexChange).not.toHaveBeenCalled();
  });

  it("scales max zoom with photo resolution and devicePixelRatio while keeping a 10x floor and 64x ceiling", () => {
    const origDpr = window.devicePixelRatio;
    try {
      Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 1 });
      // Missing dimensions fall back to the baseline 10x cap.
      expect(computeMaxZoom({ drive_id: "d1", path: "a.jpg", name: "a.jpg" }, null, { x: 0, y: 0, w: 400, h: 300 })).toBe(10);
      // Small image stays at the 10x floor.
      expect(computeMaxZoom({ width: 600, height: 400 }, null, { x: 0, y: 0, w: 600, h: 400 })).toBe(10);
      // High-res image hits the 64x ceiling at 1x DPR (nativeRatio 10 * 8 = 80).
      expect(computeMaxZoom({ width: 4000, height: 3000 }, null, { x: 0, y: 0, w: 400, h: 300 })).toBe(64);

      // HiDPI screens divide by devicePixelRatio to target the same physical pixel density.
      Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 2 });
      expect(computeMaxZoom({ width: 4000, height: 3000 }, null, { x: 0, y: 0, w: 400, h: 300 })).toBe(40);
    } finally {
      Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: origDpr });
    }
  });

  it("lets high-resolution photos pinch past 10x", () => {
    vi.useFakeTimers();
    const origDpr = window.devicePixelRatio;
    try {
      Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 1 });
      const highResPhotos = [
        { drive_id: "d1", path: "hi.jpg", name: "hi.jpg", kind: "image", width: 8192, height: 6144 },
      ];
      renderLightbox({ photos: highResPhotos });
      // Default jsdom pane is 1024x768, so nativeRatio = 8, maxZoom = 64.
      pinch(stage(), [200, 300], [300, 300], [-750, 300], [1250, 300]);
      // Finger spread 100 -> 2000 gives 20x, which is well under the 64x cap.
      expect(currentPane().style.transform).toContain("scale(20)");
      act(() => { vi.advanceTimersByTime(1500); });
      expect(currentPane().style.transform).toContain("scale(20)");
    } finally {
      Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: origDpr });
      vi.useRealTimers();
    }
  });

  it("navigating while zoomed resets to the fitted next photo", () => {
    const onIndexChange = vi.fn();
    renderLightbox({ onIndexChange });
    pinch(stage(), [200, 300], [300, 300], [150, 300], [350, 300]);
    expect(currentPane().style.transform).toContain("scale(2)");
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(onIndexChange).toHaveBeenCalledWith(1);
    const panes = /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll("[data-zoom-pane]"));
    for (const pane of panes) expect(pane.style.transform).toBe("");
  });
});

describe("PhotoLightbox keys", () => {
  afterEach(() => __resetBodyScrollLockForTests());

  it("favorites with F and trashes with Delete", async () => {
    const onFavorite = vi.fn(async () => {});
    const onTrash = vi.fn();
    renderLightbox({ onFavorite, onTrash });
    await act(async () => {
      fireEvent.keyDown(window, { key: "f" });
      await Promise.resolve();
    });
    expect(onFavorite).toHaveBeenCalledWith(photos[0]);
    fireEvent.keyDown(window, { key: "Delete" });
    expect(onTrash).toHaveBeenCalledWith(photos[0]);
  });

  it("leaves favorite and trash alone for a guest", () => {
    const onFavorite = vi.fn();
    const onTrash = vi.fn();
    renderLightbox({ onFavorite, onTrash, mode: "guest" });
    fireEvent.keyDown(window, { key: "f" });
    fireEvent.keyDown(window, { key: "Delete" });
    expect(onFavorite).not.toHaveBeenCalled();
    expect(onTrash).not.toHaveBeenCalled();
  });

  it("lists its keys in the shortcuts sheet", async () => {
    renderLightbox();
    fireEvent.keyDown(window, { key: "?", shiftKey: true });
    const sheet = await screen.findByRole("dialog", { name: "Keyboard shortcuts" });
    expect(sheet).toHaveTextContent("Next photo");
    expect(sheet).toHaveTextContent("Favorite or unfavorite");
  });
});

describe("PhotoLightbox favorite heart", () => {
  it("keeps the heart expanded until the backend promise settles, then resettles", async () => {
    /** @type {(value?: unknown) => void} */
    let confirm = () => {};
    const onFavorite = vi.fn(
      () => new Promise((resolve) => {
        confirm = resolve;
      }),
    );
    renderLightbox({ onFavorite });
    const button = screen.getByRole("button", { name: "Favorite" });
    const heart = button.querySelector('[data-slot="favorite-heart"]');

    fireEvent.click(button);
    expect(onFavorite).toHaveBeenCalledWith(photos[0]);
    expect(heart).toHaveAttribute("data-phase", "saving");
    expect(heart).toHaveAttribute("data-filled", "true");
    expect(button).toHaveAttribute("aria-busy", "true");

    // A second press while the backend is checking does not start another request.
    fireEvent.click(button);
    expect(onFavorite).toHaveBeenCalledTimes(1);

    await act(async () => {
      confirm();
      await Promise.resolve();
    });
    expect(heart).toHaveAttribute("data-phase", "saved");
    expect(button).not.toHaveAttribute("aria-busy");
  });

  it("recoils to the confirmed state when the backend refuses the favorite", async () => {
    /** @type {(reason?: unknown) => void} */
    let refuse = () => {};
    const onFavorite = vi.fn(
      () => new Promise((_resolve, reject) => {
        refuse = reject;
      }),
    );
    renderLightbox({ onFavorite });
    const button = screen.getByRole("button", { name: "Favorite" });
    const heart = button.querySelector('[data-slot="favorite-heart"]');

    fireEvent.click(button);
    await act(async () => {
      refuse(new Error("no"));
      await Promise.resolve();
    });
    expect(heart).toHaveAttribute("data-phase", "save-rejected");
    expect(heart).toHaveAttribute("data-filled", "false");
    expect(button).not.toHaveAttribute("aria-busy");
  });
});

describe("PhotoLightbox focus", () => {
  it("focuses Close, keeps Tab inside, and returns focus to the opener", () => {
    const root = document.createElement("div");
    root.id = "root";
    document.body.append(root);
    const opener = document.createElement("button");
    opener.textContent = "thumb";
    root.append(opener);
    opener.focus();

    const { unmount } = renderLightbox();
    const close = screen.getByRole("button", { name: "Close" });
    expect(close).toHaveFocus();
    // The photos behind the lightbox is out of reach.
    expect(root).toHaveAttribute("inert");

    // Tab from the last control wraps to the first instead of leaving.
    const dialog = screen.getByRole("dialog", { name: "one.jpg" });
    const focusable = /** @type {NodeListOf<HTMLElement>} */ (dialog.querySelectorAll("a[href], button:not([disabled])"));
    focusable[focusable.length - 1].focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(dialog.contains(document.activeElement)).toBe(true);

    unmount();
    expect(root).not.toHaveAttribute("inert");
    expect(opener).toHaveFocus();
    root.remove();
  });
});

describe("PhotoLightbox video playback", () => {
  const videos = [
    {
      drive_id: "d1",
      path: "clip.mp4",
      name: "clip.mp4",
      kind: "video",
    },
    {
      drive_id: "d1",
      path: "next.mp4",
      name: "next.mp4",
      kind: "video",
    },
  ];

  function setupVideo(video) {
    let paused = true;
    let curTime = 20;
    let muted = false;
    Object.defineProperty(video, "duration", { configurable: true, get: () => 120 });
    Object.defineProperty(video, "paused", { configurable: true, get: () => paused });
    Object.defineProperty(video, "ended", { configurable: true, get: () => false });
    Object.defineProperty(video, "currentTime", {
      configurable: true,
      get: () => curTime,
      set: (v) => {
        curTime = v;
      },
    });
    Object.defineProperty(video, "muted", {
      configurable: true,
      get: () => muted,
      set: (v) => {
        muted = Boolean(v);
      },
    });
    video.play = vi.fn(() => {
      paused = false;
      fireEvent.play(video);
      return Promise.resolve();
    });
    video.pause = vi.fn(() => {
      paused = true;
      fireEvent.pause(video);
    });
  }

  it("plays and pauses with Space even when Close holds initial focus", () => {
    const onClose = vi.fn();
    renderLightbox({ photos: videos, onClose });
    const close = screen.getByRole("button", { name: "Close" });
    expect(close).toHaveFocus();

    const video = /** @type {HTMLVideoElement} */ (document.querySelector("[data-current-photo] video"));
    setupVideo(video);
    fireEvent.canPlay(video);

    fireEvent.keyDown(close, { key: " ", code: "Space" });
    expect(video.play).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(close, { key: " ", code: "Space" });
    expect(video.pause).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("supports k, m, j, and l video shortcuts and yields to an open modal above it", () => {
    renderLightbox({ photos: videos });
    const video = /** @type {HTMLVideoElement} */ (document.querySelector("[data-current-photo] video"));
    setupVideo(video);
    fireEvent.canPlay(video);

    fireEvent.keyDown(window, { key: "k" });
    expect(video.play).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: "m" });
    expect(video.muted).toBe(true);

    fireEvent.keyDown(window, { key: "j" });
    expect(video.currentTime).toBe(10);

    fireEvent.keyDown(window, { key: "l" });
    expect(video.currentTime).toBe(20);

    // Another modal stacked on top owns Space instead of toggling the video underneath.
    const topModal = document.createElement("div");
    topModal.setAttribute("role", "dialog");
    topModal.setAttribute("aria-modal", "true");
    const modalBtn = document.createElement("button");
    topModal.append(modalBtn);
    document.body.append(topModal);
    try {
      fireEvent.keyDown(modalBtn, { key: " ", code: "Space" });
      expect(video.pause).not.toHaveBeenCalled();
    } finally {
      topModal.remove();
    }
  });

  it("ignores stage touch swipe when dragging inside video controls", () => {
    const onIndexChange = vi.fn();
    renderLightbox({ photos: videos, onIndexChange });
    const video = /** @type {HTMLVideoElement} */ (document.querySelector("[data-current-photo] video"));
    setupVideo(video);
    fireEvent.canPlay(video);

    const scrubber = screen.getByRole("slider", { name: "Seek video" });
    fireEvent.touchStart(scrubber, { changedTouches: [{ identifier: 1, clientX: 500, clientY: 200 }] });
    fireEvent.touchMove(scrubber, { changedTouches: [{ identifier: 1, clientX: 100, clientY: 200 }] });
    fireEvent.touchEnd(scrubber, { changedTouches: [{ identifier: 1, clientX: 100, clientY: 200 }] });

    expect(onIndexChange).not.toHaveBeenCalled();
  });
});

describe("PhotoLightbox inline editor", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("lazy-loads PhotoEditorInline on Edit and guards dirty edits on Escape", async () => {
    const onClose = vi.fn();
    const realCreateObjectURL = URL.createObjectURL;
    const realRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:photo-lightbox-inline-editor");
    URL.revokeObjectURL = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Blob(["fake"], { type: "image/jpeg" }), { status: 200 })),
    );
    class MockImage {
      constructor() {
        this.naturalWidth = 800;
        this.naturalHeight = 600;
        this.width = 800;
        this.height = 600;
        this.onload = null;
        this.onerror = null;
      }
      set src(_value) {
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal("Image", MockImage);

    try {
      render(
        <MemoryRouter>
          <ShortcutsProvider>
            <ToastProvider>
              <PhotoLightbox
                photos={photos}
                index={0}
                canEdit
                onClose={onClose}
                onIndexChange={vi.fn()}
              />
            </ToastProvider>
          </ShortcutsProvider>
        </MemoryRouter>,
      );

      fireEvent.click(screen.getByRole("button", { name: "Edit photo" }));

      expect(await screen.findByText("800 x 600")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

      fireEvent.click(await screen.findByRole("radio", { name: "Crop" }));
      fireEvent.click(screen.getByRole("button", { name: "Rotate right" }));
      expect(screen.getByText("600 x 800")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();

      fireEvent.keyDown(window, { key: "Escape" });
      expect(await screen.findByText("Discard your edits?")).toBeInTheDocument();
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      URL.createObjectURL = realCreateObjectURL;
      URL.revokeObjectURL = realRevokeObjectURL;
    }
  });
});
