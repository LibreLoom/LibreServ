import { afterEach, describe, it, expect, vi } from "vitest";
import { act, render } from "@testing-library/react";
import { useRef } from "react";
import { useSmoothResize } from "./useSmoothResize.js";
import { M3_SPRING, springStateAt } from "../motion/index.js";

afterEach(() => {
  delete (/** @type {any} */ (HTMLElement.prototype)).animate;
  delete document.documentElement.dataset.motion;
  vi.restoreAllMocks();
});

/** @param {(frames: any[], options: any) => any} implementation */
function stubAnimate(implementation) {
  const animate = vi.fn(implementation);
  Object.defineProperty(HTMLElement.prototype, "animate", {
    configurable: true,
    writable: true,
    value: animate,
  });
  return animate;
}

/** Match the hook's px formatting for a spring frame. */
function px(value) {
  return `${Math.round(value * 1000) / 1000}px`;
}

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
  it("does not pin width on mount; pins it when the content changes", async () => {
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
      const { container, rerender } = render(<TestButton label="User" />);
      await flushProbes();
      const btn = container.querySelector("button");
      expect(btn.style.width).toBe("");
      rerender(<TestButton label="User name" />);
      expect(btn.style.width).toBe("60px");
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
      const { container, rerender } = render(<TestButton label="Go Back" />);
      await flushProbes();
      const btn = container.querySelector("button");
      expect(btn.style.width).toBe("");
      rerender(<TestButton label="Go Back home" />);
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

  it("plays the resize spring without touching inline transitions or class state", async () => {
    const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get() {
        // Rendered width tracks natural content width (no layout stretch),
        // so the hook animates x; longer labels measure wider.
        return this.textContent.length * 7;
      },
    });
    const played = [];
    const animate = stubAnimate((frames, options) => {
      const anim = {
        frames,
        options,
        currentTime: 0,
        onfinish: null,
        oncancel: null,
        cancel: vi.fn(),
        pause: vi.fn(),
        play: vi.fn(),
      };
      played.push(anim);
      return anim;
    });
    try {
      const { container, rerender } = render(<TestButton label="User" />);
      await flushProbes();
      const btn = container.querySelector("button");
      expect(btn.style.width).toBe("");
      expect(animate).not.toHaveBeenCalled();

      rerender(<TestButton label="User name" />);
      expect(animate).toHaveBeenCalledTimes(1);
      expect(played[0].frames[0]).toMatchObject({ offset: 0, width: "28px" });
      expect(played[0].frames.at(-1)).toMatchObject({ offset: 1, width: "63px" });
      expect(played[0].options).toMatchObject({
        duration: M3_SPRING.resize.settleMs,
        easing: "linear",
      });
      expect(played[0].pause).toHaveBeenCalledTimes(1);
      // Inline styles carry the target size, never a one-off transition that
      // would override the class-driven press animation forever.
      expect(btn.style.width).toBe("63px");
      expect(btn.style.transition).toBe("");
    } finally {
      if (desc) Object.defineProperty(HTMLElement.prototype, "offsetWidth", desc);
    }
  });

  it("retargets a mid-flight resize from the current spring position and velocity", async () => {
    const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get() {
        return this.textContent.length * 7;
      },
    });
    const played = [];
    const animate = stubAnimate((frames, options) => {
      const anim = {
        frames,
        options,
        currentTime: 0,
        onfinish: null,
        oncancel: null,
        cancel: vi.fn(),
        pause: vi.fn(),
        play: vi.fn(),
      };
      played.push(anim);
      return anim;
    });
    try {
      const { container, rerender } = render(<TestButton label="User" />);
      await flushProbes();
      const btn = container.querySelector("button");

      rerender(<TestButton label="A much longer label here" />);
      const firstTarget = "A much longer label here".length * 7;
      expect(animate).toHaveBeenCalledTimes(1);

      // Interrupt 100ms in, while the width spring is still travelling.
      played[0].currentTime = 100;
      const expected = springStateAt(
        M3_SPRING.resize,
        { from: 28, to: firstTarget, velocity: 0 },
        0.1,
      );
      rerender(<TestButton label="Go" />);

      expect(animate).toHaveBeenCalledTimes(2);
      expect(played[0].cancel).toHaveBeenCalledTimes(1);
      expect(played[1].frames[0]).toMatchObject({ offset: 0, width: px(expected.value) });
      expect(played[1].frames.at(-1)).toMatchObject({ offset: 1, width: "14px" });
      // The second spring starts where the first was on screen, not from the
      // old endpoint or a snapped intermediate width.
      expect(px(expected.value)).not.toBe("28px");
      expect(px(expected.value)).not.toBe(`${firstTarget}px`);
      expect(btn.style.transition).toBe("");
      expect(btn.style.width).toBe("14px");
    } finally {
      if (desc) Object.defineProperty(HTMLElement.prototype, "offsetWidth", desc);
    }
  });

  it("captures every mounting button together without pinning or reflowing it", async () => {
    // Each first capture only reads the rendered width: one batched pass, no
    // max-content swap, no width write. Done one by one, every read would
    // force its own layout; this keeps a page that mounts many buttons to one
    // read pass and no pinned widths until content actually changes.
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
      expect(log).toEqual(["read", "read", "read"]);
    } finally {
      if (desc) Object.defineProperty(HTMLElement.prototype, "offsetWidth", desc);
    }
  });
});
