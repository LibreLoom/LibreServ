import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import PhotoThumb from "./PhotoThumb.jsx";
import { resetSelectMode, setSelectMode } from "./selectModeStore.js";

const photo = { name: "print.jpg", kind: "image" };

function renderThumb(extra = {}) {
  const onOpen = vi.fn();
  const shown = { ...photo, ...extra };
  const view = render(<PhotoThumb photo={shown} onOpen={onOpen} />);
  const button = view.getByRole("button", { name: "print.jpg" });
  return { button, onOpen };
}

describe("PhotoThumb focus", () => {
  it("drops focus when a photo is opened with a click", () => {
    const { button, onOpen } = renderThumb();
    button.focus();
    fireEvent.click(button, { detail: 1 });
    expect(onOpen).toHaveBeenCalledWith(photo, button);
    expect(document.activeElement).not.toBe(button);
  });

  it("keeps focus when a photo is opened from the keyboard", () => {
    const { button, onOpen } = renderThumb();
    button.focus();
    fireEvent.click(button, { detail: 0 });
    expect(onOpen).toHaveBeenCalledWith(photo, button);
    expect(document.activeElement).toBe(button);
  });

  it("uses a single keyboard ring", () => {
    const { button } = renderThumb();
    expect(button.className).toMatch(/\bno-focus-outline\b/);
    expect(button.className).toMatch(/focus-visible:ring-2/);
  });
});

describe("PhotoThumb press", () => {
  it("sinks deeper the longer it is held, and fades the image in", () => {
    const { button } = renderThumb({ thumb: "blob:test" });
    // Hold-responsive press recipe: keyframed to a 90% cap, then springs back.
    expect(button.className).toMatch(/\bm-press-photo\b/);
    expect(button.querySelector("img")?.className).toMatch(/m-fade/);
  });
});

describe("PhotoThumb private", () => {
  it("shows a lock on a private photo and names it in the button", () => {
    const view = render(<PhotoThumb photo={{ name: "id.jpg", kind: "image", private: true }} />);
    expect(view.getByRole("button", { name: "id.jpg, private" })).toBeInTheDocument();
    expect(view.getByLabelText("Private")).toBeInTheDocument();
  });

  it("shows no lock on an ordinary photo", () => {
    const view = render(<PhotoThumb photo={photo} />);
    expect(view.queryByLabelText("Private")).toBeNull();
  });
});

describe("PhotoThumb loading", () => {
  const thumb = "/api/v1/photos/thumb?drive_id=d1&path=a.jpg";

  it("offers the grid-sized lunad thumbnail through srcset", () => {
    const view = render(<PhotoThumb photo={{ ...photo, thumb }} sizes="17vw" />);
    const img = view.container.querySelector("img");
    expect(img.getAttribute("src")).toBe(thumb);
    expect(img.getAttribute("srcset")).toBe(`${thumb}&size=s 270w, ${thumb} 480w`);
    expect(img.getAttribute("sizes")).toBe("17vw");
  });

  it("leaves other thumbnails as they are", () => {
    const view = render(<PhotoThumb photo={{ ...photo, thumb: "data:image/png;base64,AA" }} sizes="17vw" />);
    const img = view.container.querySelector("img");
    expect(img.hasAttribute("srcset")).toBe(false);
  });
});

describe("PhotoThumb skeleton", () => {
  const thumb = "/api/v1/photos/thumb?drive_id=d1&path=slow.jpg";

  it("shows the skeleton immediately and removes it once the image loads", () => {
    vi.useFakeTimers();
    try {
      const view = render(<PhotoThumb photo={{ ...photo, thumb }} />);
      const querySkeleton = () => view.container.querySelector('[data-slot="photo-thumb-skeleton"]');
      const skeleton = querySkeleton();
      expect(skeleton).not.toBeNull();
      expect(skeleton.className).toContain("m-skeleton");
      expect(skeleton).toHaveAttribute("aria-hidden", "true");

      const img = view.container.querySelector("img");
      fireEvent.load(img);
      // Stays behind the image while its fade covers it.
      expect(querySkeleton()).not.toBeNull();
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(querySkeleton()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops the skeleton when the thumbnail fails to load", () => {
    const view = render(<PhotoThumb photo={{ ...photo, thumb }} />);
    expect(view.container.querySelector('[data-slot="photo-thumb-skeleton"]')).not.toBeNull();

    const img = view.container.querySelector("img");
    fireEvent.error(img);
    expect(view.container.querySelector('[data-slot="photo-thumb-skeleton"]')).toBeNull();
  });

  it("shows no skeleton for a photo without a thumbnail", () => {
    const view = render(<PhotoThumb photo={photo} />);
    expect(view.container.querySelector('[data-slot="photo-thumb-skeleton"]')).toBeNull();
    expect(view.getByText("Photo")).toBeInTheDocument();
  });
});

describe("PhotoThumb waits until it nears the screen", () => {
  const thumb = "/api/v1/photos/thumb?drive_id=d1&path=a.jpg";

  it("asks for the thumbnail only once the cell is near the screen", async () => {
    /** @type {((entries: any[]) => void) | null} */
    let notify = null;
    const observe = vi.fn();
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(cb, opts) {
          // The near tier (a px margin), not the ahead one.
          if (opts?.rootMargin?.endsWith("px 0px")) notify = cb;
        }
        observe = observe;
        unobserve() {}
        disconnect() {}
      },
    );
    vi.resetModules();
    try {
      const { default: FreshThumb } = await import("./PhotoThumb.jsx");
      const view = render(<FreshThumb photo={{ ...photo, thumb }} sizes="17vw" />);
      const img = view.container.querySelector("img");
      expect(img.hasAttribute("src")).toBe(false);
      expect(img.hasAttribute("data-thumb-pending")).toBe(true);
      expect(observe).toHaveBeenCalledWith(img);

      act(() => notify?.([{ target: img, isIntersecting: true }]));
      expect(img.getAttribute("src")).toBe(thumb);
      expect(img.getAttribute("srcset")).toBe(`${thumb}&size=s 270w, ${thumb} 480w`);
      expect(img.hasAttribute("data-thumb-pending")).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});


describe("PhotoThumb loaded flag on the gated path", () => {
  it("does not carry the previous photo's flag to a recycled cell", async () => {
    /** @type {((entries: any[]) => void) | null} */
    let notify = null;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(cb, opts) {
          if (opts?.rootMargin?.endsWith("px 0px")) notify = cb;
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.resetModules();
    try {
      const { default: FreshThumb } = await import("./PhotoThumb.jsx");
      const first = { ...photo, thumb: "/first.jpg" };
      const second = { ...photo, name: "second.jpg", thumb: "/second.jpg" };
      const view = render(<FreshThumb photo={first} />);
      const img = view.container.querySelector("img");
      act(() => notify?.([{ target: img, isIntersecting: true }]));
      fireEvent.load(img);
      expect(img.dataset.thumbLoaded).toBe("1");

      view.rerender(<FreshThumb photo={second} />);
      act(() => notify?.([{ target: img, isIntersecting: true }]));
      expect(img.getAttribute("src")).toBe("/second.jpg");
      expect(img.dataset.thumbLoaded).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});

describe("PhotoThumb long press", () => {
  it("keeps a touch long-press selected when contextmenu and click follow", () => {
    vi.useFakeTimers();
    try {
      const onLongPress = vi.fn();
      function Harness() {
        const [selected, setSelected] = useState(false);
        return (
          <PhotoThumb
            photo={photo}
            selected={selected}
            onLongPress={(p) => {
              onLongPress(p);
              setSelected((value) => !value);
            }}
          />
        );
      }
      const view = render(<Harness />);
      const button = view.getByRole("button", { name: "print.jpg" });

      fireEvent.pointerDown(button, { pointerType: "touch", button: 0 });
      act(() => {
        vi.advanceTimersByTime(450);
      });
      expect(onLongPress).toHaveBeenCalledTimes(1);
      expect(button).toHaveAttribute("aria-pressed", "true");

      fireEvent.contextMenu(button);
      fireEvent.pointerUp(button, { pointerType: "touch", button: 0 });
      fireEvent.click(button, { detail: 1 });

      expect(onLongPress).toHaveBeenCalledTimes(1);
      expect(button).toHaveAttribute("aria-pressed", "true");
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts an early touch contextmenu and the timer as one long press", () => {
    vi.useFakeTimers();
    try {
      const onLongPress = vi.fn();
      function Harness() {
        const [selected, setSelected] = useState(false);
        return (
          <PhotoThumb
            photo={photo}
            selected={selected}
            onLongPress={(p) => {
              onLongPress(p);
              setSelected((value) => !value);
            }}
          />
        );
      }
      const view = render(<Harness />);
      const button = view.getByRole("button", { name: "print.jpg" });

      fireEvent.pointerDown(button, { pointerType: "touch", button: 0 });
      fireEvent.contextMenu(button);
      act(() => {
        vi.advanceTimersByTime(450);
      });
      fireEvent.pointerUp(button, { pointerType: "touch", button: 0 });
      fireEvent.click(button, { detail: 1 });

      expect(onLongPress).toHaveBeenCalledTimes(1);
      expect(button).toHaveAttribute("aria-pressed", "true");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not toggle again when contextmenu follows a touch selection in select mode", () => {
    setSelectMode(true);
    try {
      const onToggle = vi.fn();
      const onLongPress = vi.fn();
      const view = render(
        <PhotoThumb
          photo={photo}
          onToggle={onToggle}
          onLongPress={onLongPress}
          onDragSelectStart={vi.fn()}
        />,
      );
      const button = view.getByRole("button", { name: "print.jpg" });

      fireEvent.pointerDown(button, { pointerType: "touch", button: 0 });
      fireEvent.contextMenu(button);
      fireEvent.pointerUp(button, { pointerType: "touch", button: 0 });
      fireEvent.click(button, { detail: 1 });

      expect(onToggle).toHaveBeenCalledTimes(1);
      expect(onLongPress).not.toHaveBeenCalled();
    } finally {
      resetSelectMode();
    }
  });

  it("still toggles from a mouse right-click and opens on the next click", () => {
    const onOpen = vi.fn();
    const onLongPress = vi.fn();
    const view = render(<PhotoThumb photo={photo} onOpen={onOpen} onLongPress={onLongPress} />);
    const button = view.getByRole("button", { name: "print.jpg" });

    fireEvent.pointerDown(button, { pointerType: "mouse", button: 2 });
    fireEvent.contextMenu(button);
    fireEvent.pointerUp(button, { pointerType: "mouse", button: 2 });
    expect(onLongPress).toHaveBeenCalledTimes(1);

    fireEvent.click(button, { detail: 1 });
    expect(onOpen).toHaveBeenCalledWith(photo, button);
  });
});

describe("PhotoThumb favorite", () => {
  it("shows a heart on a favorited photo and names it in the button", () => {
    const view = render(<PhotoThumb photo={{ name: "beach.jpg", kind: "image", favorited: true }} />);
    expect(view.getByTestId("photo-favorite-badge")).toBeInTheDocument();
    expect(view.getByRole("button", { name: "beach.jpg, favorite" })).toBeInTheDocument();
  });

  it("shows no heart on a photo that is not a favorite", () => {
    const view = render(<PhotoThumb photo={{ name: "beach.jpg", kind: "image" }} />);
    expect(view.queryByTestId("photo-favorite-badge")).toBeNull();
  });
});

describe("PhotoThumb search match", () => {
  it.each([
    ["name", "Matched by name"],
    ["content", "Text in photo"],
    ["meaning", "Matched by meaning"],
    ["photo", "What the photo shows"],
    ["filter", "Matched by place, date, or filters"],
  ])("labels a %s match in plain language", (match, label) => {
    render(<PhotoThumb photo={{ name: "print.jpg", kind: "image", match }} />);
    expect(screen.getByTestId("photo-match-reason")).toHaveTextContent(label);
  });

  it("shows a short excerpt and underlines matched words for a text match", () => {
    render(
      <PhotoThumb
        photo={{
          name: "receipt.jpg",
          kind: "image",
          match: "content",
          snippet: [
            { text: "…the ", hit: false },
            { text: "Grocer", hit: true },
            { text: " total 12.50…", hit: false },
          ],
        }}
      />,
    );
    const snippet = screen.getByTestId("photo-match-snippet");
    expect(snippet).toHaveTextContent("…the Grocer total 12.50…");
    expect(screen.getByText("Grocer")).toHaveClass("underline");
  });

  it("adds nothing to normal browsing", () => {
    render(<PhotoThumb photo={{ name: "beach.jpg", kind: "image" }} />);
    expect(screen.queryByTestId("photo-match-reason")).toBeNull();
    expect(screen.queryByTestId("photo-match-snippet")).toBeNull();
  });
});
