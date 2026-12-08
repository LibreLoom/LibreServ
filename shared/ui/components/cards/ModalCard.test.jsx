import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, act, fireEvent } from "@testing-library/react";
import ModalCard, { useModalClose, EXIT_ANIMATION_MS, POP_IN_ANIMATION_MS } from "./ModalCard";
import { HEIGHT_MAX_MS } from "../../hooks/useAnimatedHeight.jsx";
import { ShortcutsProvider } from "../../context/ShortcutsContext.jsx";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.style.overflow = "";
});

/**
 * Stub ResizeObserver and pin dialog-measure offsetHeight for height/scroll tests.
 * @returns {{ callbacks: ResizeObserverCallback[], setMeasureHeight: (n: number) => void, bindMeasure: (el: Element | null) => void }}
 */
function stubMeasureHeight(initialHeight = 80) {
  /** @type {ResizeObserverCallback[]} */
  const callbacks = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      /** @param {ResizeObserverCallback} cb */
      constructor(cb) {
        callbacks.push(cb);
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    },
  );
  let measureHeight = initialHeight;
  return {
    callbacks,
    setMeasureHeight(n) {
      measureHeight = n;
    },
    /** @param {Element | null} measure */
    bindMeasure(measure) {
      Object.defineProperty(/** @type {HTMLElement} */ (measure), "offsetHeight", {
        configurable: true,
        get: () => measureHeight,
      });
    },
  };
}

describe("ModalCard", () => {
  it("delays onClose until exit animation finishes", () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    render(
      <ModalCard title="Test modal" onClose={onClose}>
        {({ close }) => (
          <button type="button" onClick={close}>
            Not now
          </button>
        )}
      </ModalCard>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Not now" }));

    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByRole("dialog").closest("[data-slot=dialog-overlay]").querySelector("[data-slot=dialog-scrim]"))
      .toHaveAttribute("data-state", "closed");

    act(() => {
      vi.advanceTimersByTime(EXIT_ANIMATION_MS);
    });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not rebuild a function child when the exit starts", () => {
    vi.useFakeTimers();
    const body = vi.fn(({ close }) => (
      <button type="button" onClick={close}>
        Close me
      </button>
    ));
    render(
      <ModalCard title="Memo body" onClose={() => {}}>
        {body}
      </ModalCard>,
    );

    expect(body).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Close me" }));

    // The exit keeps the body mounted; it must not be rebuilt on the first
    // frame of that exit (the close callback it receives is stable).
    expect(body).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Close me" })).toBeInTheDocument();
  });

  it("does not rebuild a function footer when the scroll flag flips or the exit starts", () => {
    vi.useFakeTimers();
    const footer = vi.fn(() => <span>Footer</span>);
    render(
      <ModalCard title="Memo footer" onClose={() => {}} footer={footer}>
        Body
      </ModalCard>,
    );

    expect(footer).toHaveBeenCalledTimes(1);

    // Opening flips the scroll guard once the entrance has run.
    act(() => {
      vi.advanceTimersByTime(POP_IN_ANIMATION_MS);
    });
    expect(footer).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(footer).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Footer")).toBeInTheDocument();
  });

  it("exposes useModalClose for nested dismiss controls", () => {
    vi.useFakeTimers();
    const onClose = vi.fn();

    function InnerDismiss() {
      const close = useModalClose();
      return (
        <button type="button" onClick={close}>
          Dismiss
        </button>
      );
    }

    render(
      <ModalCard title="Nested" onClose={onClose}>
        <InnerDismiss />
      </ModalCard>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onClose).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(EXIT_ANIMATION_MS);
    });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("animates out when controlled open becomes false without calling onClose again", () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    const { rerender } = render(
      <ModalCard open title="Controlled" onClose={onClose}>
        Body
      </ModalCard>,
    );

    expect(screen.getByRole("dialog")).toBeInTheDocument();

    rerender(
      <ModalCard open={false} title="Controlled" onClose={onClose}>
        Body
      </ModalCard>,
    );

    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByRole("dialog").closest("[data-slot=dialog-overlay]").querySelector("[data-slot=dialog-scrim]"))
      .toHaveAttribute("data-state", "closed");
    expect(onClose).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(EXIT_ANIMATION_MS);
    });

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("stays unmounted while open is false", () => {
    render(
      <ModalCard open={false} title="Hidden" onClose={() => {}}>
        Body
      </ModalCard>,
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("hides scroller overflow as soon as close starts", () => {
    vi.useFakeTimers();
    const { callbacks, setMeasureHeight, bindMeasure } = stubMeasureHeight(500);
    const onClose = vi.fn();
    render(
      <ModalCard title="Close overflow" onClose={onClose}>
        {({ close }) => (
          <button type="button" onClick={close}>
            Done
          </button>
        )}
      </ModalCard>,
    );

    const dialog = screen.getByRole("dialog");
    dialog.style.maxHeight = "200px";
    bindMeasure(dialog.querySelector("[data-slot=dialog-measure]"));
    setMeasureHeight(500);
    act(() => {
      callbacks.forEach((cb) => cb([], /** @type {ResizeObserver} */ ({})));
    });
    act(() => {
      vi.advanceTimersByTime(Math.max(POP_IN_ANIMATION_MS, HEIGHT_MAX_MS));
    });

    const scroller = dialog.querySelector("[data-slot=dialog-scroller]");
    expect(scroller).toHaveClass("overflow-y-auto");

    fireEvent.click(screen.getByRole("button", { name: "Done" }));

    expect(onClose).not.toHaveBeenCalled();
    expect(scroller).toHaveClass("overflow-hidden");
    expect(scroller).not.toHaveClass("overflow-y-auto");
    expect(screen.getByRole("dialog")).toHaveAttribute("data-state", "closed");
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(EXIT_ANIMATION_MS - 1);
    });
    expect(scroller).toHaveClass("overflow-hidden");
    expect(onClose).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("hides scroller overflow when controlled open becomes false", () => {
    vi.useFakeTimers();
    const { callbacks, setMeasureHeight, bindMeasure } = stubMeasureHeight(500);
    const { rerender } = render(
      <ModalCard open title="Controlled overflow" onClose={() => {}}>
        Body
      </ModalCard>,
    );

    const dialog = screen.getByRole("dialog");
    dialog.style.maxHeight = "200px";
    bindMeasure(dialog.querySelector("[data-slot=dialog-measure]"));
    setMeasureHeight(500);
    act(() => {
      callbacks.forEach((cb) => cb([], /** @type {ResizeObserver} */ ({})));
    });
    act(() => {
      vi.advanceTimersByTime(Math.max(POP_IN_ANIMATION_MS, HEIGHT_MAX_MS));
    });

    const scroller = dialog.querySelector("[data-slot=dialog-scroller]");
    expect(scroller).toHaveClass("overflow-y-auto");

    rerender(
      <ModalCard open={false} title="Controlled overflow" onClose={() => {}}>
        Body
      </ModalCard>,
    );

    expect(scroller).toHaveClass("overflow-hidden");
    expect(scroller).not.toHaveClass("overflow-y-auto");
    expect(screen.getByRole("dialog").closest("[data-slot=dialog-overlay]").querySelector("[data-slot=dialog-scrim]"))
      .toHaveAttribute("data-state", "closed");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("keeps overflow hidden after pop-in when content fits (modal can still grow)", () => {
    vi.useFakeTimers();
    render(
      <ModalCard title="Fits" onClose={() => {}}>
        Body
      </ModalCard>,
    );
    const scroller = screen.getByRole("dialog").querySelector("[data-slot=dialog-scroller]");
    expect(scroller).toHaveClass("overflow-hidden");

    act(() => {
      vi.advanceTimersByTime(POP_IN_ANIMATION_MS);
    });

    expect(scroller).toHaveClass("overflow-hidden");
    expect(scroller).not.toHaveClass("overflow-y-auto");
  });

  it("enables overflow-y-auto when content exceeds max-height after pop-in", () => {
    vi.useFakeTimers();
    const { callbacks, setMeasureHeight, bindMeasure } = stubMeasureHeight(500);
    render(
      <ModalCard title="Tall" onClose={() => {}}>
        Body
      </ModalCard>,
    );

    const dialog = screen.getByRole("dialog");
    const scroller = dialog.querySelector("[data-slot=dialog-scroller]");
    dialog.style.maxHeight = "200px";
    bindMeasure(dialog.querySelector("[data-slot=dialog-measure]"));
    setMeasureHeight(500);
    act(() => {
      callbacks.forEach((cb) => cb([], /** @type {ResizeObserver} */ ({})));
    });
    act(() => {
      vi.advanceTimersByTime(Math.max(POP_IN_ANIMATION_MS, HEIGHT_MAX_MS));
    });

    expect(scroller).toHaveClass("overflow-y-auto");
    expect(scroller).toHaveClass("overflow-x-hidden");
  });

  it("hides scroller overflow while height animates to taller content that still fits", () => {
    vi.useFakeTimers();
    const { callbacks, setMeasureHeight, bindMeasure } = stubMeasureHeight(80);

    render(
      <ModalCard title="Growing" onClose={() => {}}>
        Body
      </ModalCard>,
    );

    const dialog = screen.getByRole("dialog");
    dialog.style.maxHeight = "800px";
    const measure = dialog.querySelector("[data-slot=dialog-measure]");
    expect(measure).toBeTruthy();
    bindMeasure(measure);

    act(() => {
      callbacks.forEach((cb) => cb([], /** @type {ResizeObserver} */ ({})));
    });
    act(() => {
      vi.advanceTimersByTime(Math.max(POP_IN_ANIMATION_MS, HEIGHT_MAX_MS));
    });

    const scroller = dialog.querySelector("[data-slot=dialog-scroller]");
    expect(scroller).toHaveClass("overflow-hidden");
    expect(scroller).not.toHaveClass("overflow-y-auto");

    setMeasureHeight(360);
    act(() => {
      callbacks.forEach((cb) => cb([], /** @type {ResizeObserver} */ ({})));
    });
    expect(scroller).toHaveClass("overflow-hidden");
    expect(scroller).not.toHaveClass("overflow-y-auto");

    act(() => {
      vi.advanceTimersByTime(HEIGHT_MAX_MS);
    });
    expect(scroller).toHaveClass("overflow-hidden");
    expect(scroller).not.toHaveClass("overflow-y-auto");
  });

  it("allows overflow-y-auto after settle only when growth hits max-height", () => {
    vi.useFakeTimers();
    const { callbacks, setMeasureHeight, bindMeasure } = stubMeasureHeight(80);

    render(
      <ModalCard title="Cap" onClose={() => {}}>
        Body
      </ModalCard>,
    );

    const dialog = screen.getByRole("dialog");
    dialog.style.maxHeight = "200px";
    bindMeasure(dialog.querySelector("[data-slot=dialog-measure]"));

    act(() => {
      callbacks.forEach((cb) => cb([], /** @type {ResizeObserver} */ ({})));
    });
    act(() => {
      vi.advanceTimersByTime(Math.max(POP_IN_ANIMATION_MS, HEIGHT_MAX_MS));
    });

    const scroller = dialog.querySelector("[data-slot=dialog-scroller]");
    expect(scroller).toHaveClass("overflow-hidden");

    setMeasureHeight(500);
    act(() => {
      callbacks.forEach((cb) => cb([], /** @type {ResizeObserver} */ ({})));
    });
    expect(scroller).toHaveClass("overflow-y-auto");
    // Clipping while the height glides is a CSS variant keyed on the dialog's
    // data-height-animating attribute, not a class the hook toggles.
    expect(scroller).toHaveClass("[[data-height-animating]_&]:overflow-hidden");

    act(() => {
      vi.advanceTimersByTime(HEIGHT_MAX_MS);
    });
    expect(scroller).toHaveClass("overflow-y-auto");
    expect(scroller).toHaveClass("overflow-x-hidden");
  });

  it("keeps overflow hidden when motion is reduced and content fits", () => {
    const original = window.matchMedia;
    window.matchMedia = (query) => ({
      matches: String(query).includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    });
    try {
      render(
        <ModalCard title="Reduced motion" onClose={() => {}}>
          Body
        </ModalCard>,
      );
      const scroller = screen.getByRole("dialog").querySelector("[data-slot=dialog-scroller]");
      expect(scroller).toHaveClass("overflow-hidden");
      expect(scroller).not.toHaveClass("overflow-y-auto");
    } finally {
      window.matchMedia = original;
    }
  });

  it("fades one scrim and never blurs the page behind it", () => {
    render(
      <ModalCard title="Zoom" onClose={() => {}}>
        Body
      </ModalCard>,
    );
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveClass("m-dialog");
    // One transition on the dialog's own layer; nothing nested re-animates it.
    expect(dialog.querySelector("[data-slot=card]")).not.toHaveClass("m-late");
    const overlay = dialog.closest("[data-slot=dialog-overlay]");
    expect(overlay).not.toHaveClass("m-dialog");
    // The scrim fades, and it must stay opacity-only: a backdrop-filter or a
    // scale re-renders the page behind on every frame (perf/motion.spec.js
    // catches the dropped frames).
    const scrim = overlay.querySelector("[data-slot=dialog-scrim]");
    expect(scrim).toHaveClass("m-scrim");
    expect(scrim.className).not.toMatch(/scale-|backdrop-/);
    expect(overlay.querySelector("[data-slot=dialog-blur]")).toBeNull();
  });

  it("applies overlayClassName on the fixed overlay for stacking", () => {
    render(
      <ModalCard title="Stacked" onClose={() => {}} overlayClassName="z-[90]">
        Body
      </ModalCard>,
    );
    expect(screen.getByRole("dialog").closest("[data-slot=dialog-overlay]")).toHaveClass(
      "z-[90]",
    );
  });

  it("measures height from dialog-measure, not the max-height scroller", () => {
    render(
      <ModalCard title="Measure" onClose={() => {}}>
        Body
      </ModalCard>,
    );
    const dialog = screen.getByRole("dialog");
    const scroller = dialog.querySelector("[data-slot=dialog-scroller]");
    const measure = dialog.querySelector("[data-slot=dialog-measure]");
    expect(scroller).toBeTruthy();
    expect(measure).toBeTruthy();
    expect(scroller?.contains(measure)).toBe(true);
    expect(measure).not.toBe(scroller);
    expect(dialog).toHaveClass("m-dialog");
    expect(dialog.className).not.toMatch(/transition-\[/);
  });

  it("uses a viewport-absolute max-height instead of max-h-full", () => {
    render(
      <ModalCard title="Cap" onClose={() => {}}>
        Body
      </ModalCard>,
    );
    const dialog = screen.getByRole("dialog");
    expect(dialog.className).toMatch(/max-h-\[calc\(100dvh-2rem\)\]/);
    expect(dialog.className).toMatch(/sm:max-h-\[calc\(95vh-4rem\)\]/);
    expect(dialog.className).not.toMatch(/\bmax-h-full\b/);
  });

  it("updates width classes when size changes", () => {
    const { rerender } = render(
      <ModalCard size="sm" title="Size test" onClose={() => {}}>
        Body
      </ModalCard>,
    );
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveClass("sm:max-w-md");

    rerender(
      <ModalCard size="lg" title="Size test" onClose={() => {}}>
        Body
      </ModalCard>,
    );
    expect(dialog).toHaveClass("sm:max-w-3xl");

    rerender(
      <ModalCard size="fullscreen" title="Size test" onClose={() => {}}>
        Body
      </ModalCard>,
    );
    expect(dialog).toHaveClass("max-w-[95vw]");
  });

  it("Escape on a nested overlay closes only the top modal", () => {
    vi.useFakeTimers();
    const onBottom = vi.fn();
    const onTop = vi.fn();
    // The parent owns `open`: it clears it when the dialog reports the finished
    // exit, which is what makes the modal stay unmounted afterwards.
    function Harness() {
      const [topOpen, setTopOpen] = useState(true);
      return (
        <>
          <ModalCard title="Bottom" onClose={onBottom}>
            Under
          </ModalCard>
          <ModalCard
            title="Top"
            open={topOpen}
            onClose={() => {
              onTop();
              setTopOpen(false);
            }}
            overlayClassName="z-[90]"
          >
            Over
          </ModalCard>
        </>
      );
    }
    render(<Harness />);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onBottom).not.toHaveBeenCalled();
    expect(onTop).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(EXIT_ANIMATION_MS);
    });

    expect(onTop).toHaveBeenCalledTimes(1);
    expect(onBottom).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "Bottom" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Top" })).not.toBeInTheDocument();
  });
});

describe("ModalCard Ctrl+Enter", () => {
  it("sends the form inside the top dialog", () => {
    const onSubmit = vi.fn((e) => e.preventDefault());
    render(
      <ShortcutsProvider>
        <ModalCard title="Rename">
          <form onSubmit={onSubmit}>
            <textarea aria-label="Note" />
          </form>
        </ModalCard>
      </ShortcutsProvider>,
    );
    fireEvent.keyDown(screen.getByLabelText("Note"), { key: "Enter", ctrlKey: true });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(screen.getByLabelText("Note"), { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});
