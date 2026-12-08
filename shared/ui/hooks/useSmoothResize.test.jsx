import { describe, it, expect, vi } from "vitest";
import { act, render } from "@testing-library/react";
import { useRef } from "react";
import { useSmoothResize } from "./useSmoothResize.js";
import { M3_EASING, M3_TIME } from "../motion/index.js";

function TestButton({ label }) {
  const ref = useRef(null);
  useSmoothResize(ref, { x: true });
  return (
    <button ref={ref} type="button" style={{ display: "inline-flex" }}>
      {label}
    </button>
  );
}

/** First measurements run together in a microtask after the commit. */
const flushProbes = () => act(async () => {});

describe("useSmoothResize", () => {
  it("assigns a pixel width to a content-sized element", async () => {
    // jsdom has no layout engine (offsetWidth is always 0), which the hook
    // treats as "element hidden" and skips pinning. Mock a real size.
    const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get() {
        return 60;
      },
    });
    try {
      const { container } = render(<TestButton label="User" />);
      await flushProbes();
      const btn = container.querySelector("button");
      expect(btn.style.width).toMatch(/^\d+px$/);
    } finally {
      if (desc) Object.defineProperty(HTMLElement.prototype, "offsetWidth", desc);
    }
  });

  it("does not pin width when the layout stretches the element (grid/flex)", async () => {
    // jsdom has no layout engine (offsetWidth is always 0), so simulate the
    // rendered width being wider than the natural max-content width — the
    // signal for a grid/flex-stretched element. The hook must leave width
    // alone instead of pinning a px value that would collapse the button.
    const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get() {
        // While the hook is probing with width:max-content, report the
        // natural content width; otherwise report a wider stretched width.
        return this.style.width === "max-content" ? 60 : 200;
      },
    });
    try {
      const { container } = render(<TestButton label="Go Back" />);
      await flushProbes();
      const btn = container.querySelector("button");
      expect(btn.style.width).toBe("");
    } finally {
      if (desc) Object.defineProperty(HTMLElement.prototype, "offsetWidth", desc);
    }
  });

  it("does not re-measure when the element's content is unchanged", async () => {
    // A re-render for unrelated reasons (parent state churn, a reload) must
    // not re-probe the element: probing swaps width to max-content and back,
    // which cancels an in-flight width transition and snaps the element to
    // its target size instead of animating it. Count offsetWidth reads —
    // unchanged content must trigger none.
    let reads = 0;
    const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get() {
        reads += 1;
        return this.style.width === "max-content" ? 60 : 40;
      },
    });
    try {
      const { rerender } = render(<TestButton label="User" />);
      await flushProbes();
      const readsAfterMount = reads;
      expect(readsAfterMount).toBeGreaterThan(0);
      rerender(<TestButton label="User" />);
      expect(reads).toBe(readsAfterMount);
    } finally {
      if (desc) Object.defineProperty(HTMLElement.prototype, "offsetWidth", desc);
    }
  });

  it("re-measures when the element's content changes", async () => {
    let reads = 0;
    const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get() {
        reads += 1;
        return this.style.width === "max-content" ? 60 : 40;
      },
    });
    try {
      const { rerender } = render(<TestButton label="User" />);
      await flushProbes();
      const readsAfterMount = reads;
      expect(readsAfterMount).toBeGreaterThan(0);
      rerender(<TestButton label="A much longer label" />);
      expect(reads).toBeGreaterThan(readsAfterMount);
    } finally {
      if (desc) Object.defineProperty(HTMLElement.prototype, "offsetWidth", desc);
    }
  });

  it("restores the class transition after rapid successive content changes", async () => {
    // Regression: two content changes within the 260ms restore window used to
    // leave the element permanently stuck on the inline `transition: width …`
    // (the second probe captured the FIRST probe's inline transition as the
    // value to "restore"), overriding class transitions like transition-all
    // and killing every hover/active animation on the element forever.
    vi.useFakeTimers();
    const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get() {
        // Rendered width tracks natural content width (no layout stretch),
        // so the hook animates x; longer labels measure wider.
        return this.textContent.length * 7;
      },
    });
    try {
      const { container, rerender } = render(<TestButton label="User" />);
      await flushProbes();
      const btn = container.querySelector("button");
      expect(btn.style.transition).toBe("");

      // First content change starts the width animation and arms the restore.
      rerender(<TestButton label="A much longer label here" />);
      // Second content change lands before the 260ms restore fired.
      rerender(<TestButton label="User" />);
      // Mid-animation the inline width transition is legitimately applied…
      expect(btn.style.transition).toBe(
        `width ${M3_TIME.resize}ms ${M3_EASING.emphasizedDecelerate}`,
      );
      // …but once it settles it must return to the baseline (""), not stay stuck.
      vi.advanceTimersByTime(300);
      expect(btn.style.transition).toBe("");
    } finally {
      if (desc) Object.defineProperty(HTMLElement.prototype, "offsetWidth", desc);
      vi.useRealTimers();
    }
  });

  it("measures every button of a page switch together, not one by one", async () => {
    // Each first measurement reads, writes max-content, reads, then writes
    // back. Done one by one, every read after a write forces a layout. All
    // first measurements of a commit read first, then write, so reads and
    // writes no longer alternate per button.
    const log = [];
    const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get() {
        log.push(this.style.width === "max-content" ? "measure" : "read");
        return 60;
      },
    });
    try {
      render(
        <>
          <TestButton label="One" />
          <TestButton label="Two" />
          <TestButton label="Three" />
        </>,
      );
      expect(log).toEqual([]);
      await flushProbes();
      expect(log).toEqual(["read", "read", "read", "measure", "measure", "measure"]);
    } finally {
      if (desc) Object.defineProperty(HTMLElement.prototype, "offsetWidth", desc);
    }
  });
});
