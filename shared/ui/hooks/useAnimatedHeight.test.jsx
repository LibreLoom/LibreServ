import { afterEach, describe, expect, it, vi } from "vitest";
import { useRef } from "react";
import { render, act, renderHook } from "@testing-library/react";
import { HEIGHT_ANIMATING_ATTR, HEIGHT_GLIDE_MAX_PX, HEIGHT_MAX_MS, hasRunningChildHeightAnimation, resolvedMaxHeightPx, useAnimatedHeight } from "./useAnimatedHeight.jsx";
import { M3_SPRING, springStateAt } from "../motion/index.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/**
 * @param {{ enabled?: boolean, innerHeight?: number, maxHeight?: string }} props
 */
function Probe({ enabled = true, innerHeight = 80, maxHeight }) {
  const { outerRef, innerRef, needsVerticalScroll } = useAnimatedHeight(enabled);
  const heightRef = useRef(innerHeight);
  heightRef.current = innerHeight;
  return (
    <div
      ref={outerRef}
      data-testid="outer"
      data-needs-scroll={needsVerticalScroll ? "1" : "0"}
      style={maxHeight ? { maxHeight } : undefined}
    >
      <div
        data-testid="inner"
        ref={(node) => {
          innerRef.current = node;
          if (node) {
            Object.defineProperty(node, "offsetHeight", {
              configurable: true,
              get: () => heightRef.current,
            });
          }
        }}
      />
    </div>
  );
}

describe("useAnimatedHeight", () => {
  it("returns outerRef, innerRef, and needsVerticalScroll", () => {
    const { result } = renderHook(() => useAnimatedHeight());
    expect(result.current).toHaveProperty("outerRef");
    expect(result.current).toHaveProperty("innerRef");
    expect(result.current).toHaveProperty("needsVerticalScroll");
    expect(result.current.outerRef.current).toBeNull();
    expect(result.current.innerRef.current).toBeNull();
    expect(result.current.needsVerticalScroll).toBe(false);
  });

  it("sets an explicit pixel height from the measured inner box", async () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        /** @param {ResizeObserverCallback} cb */
        constructor(cb) {
          this.cb = cb;
        }
        observe() {
          this.cb([], this);
        }
        disconnect() {}
        unobserve() {}
      },
    );

    const { getByTestId } = render(<Probe innerHeight={96} />);
    await act(async () => {
      await new Promise((r) => requestAnimationFrame(r));
    });
    expect(getByTestId("outer").style.height).toBe("96px");
    expect(getByTestId("outer").hasAttribute(HEIGHT_ANIMATING_ATTR)).toBe(false);
    expect(getByTestId("outer").getAttribute("data-needs-scroll")).toBe("0");
  });

  it("updates outer height when ResizeObserver reports a new inner size", async () => {
    /** @type {ResizeObserverCallback[]} */
    const callbacks = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        /** @param {ResizeObserverCallback} cb */
        constructor(cb) {
          callbacks.push(cb);
          this.cb = cb;
        }
        observe() {
          this.cb([], this);
        }
        disconnect() {}
        unobserve() {}
      },
    );

    const { getByTestId, rerender } = render(<Probe innerHeight={64} />);
    await act(async () => {
      await new Promise((r) => requestAnimationFrame(r));
    });
    expect(getByTestId("outer").style.height).toBe("64px");

    rerender(<Probe innerHeight={240} />);
    act(() => {
      callbacks.forEach((cb) => cb([], /** @type {ResizeObserver} */ ({})));
    });
    expect(getByTestId("outer").style.height).toBe("240px");
    expect(getByTestId("outer").getAttribute("data-needs-scroll")).toBe("0");
  });

  it("glides from the height on screen to the new height and flags the outer while it plays", async () => {
    /** @type {ResizeObserverCallback[]} */
    const callbacks = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        /** @param {ResizeObserverCallback} cb */
        constructor(cb) {
          callbacks.push(cb);
          this.cb = cb;
        }
        observe() {
          this.cb([], this);
        }
        disconnect() {}
        unobserve() {}
      },
    );
    /** @type {{ frames: Keyframe[], options: any, onfinish: (() => void) | null, oncancel: (() => void) | null, cancel: () => void, pause: () => void, play: () => void }[]} */
    const played = [];
    HTMLElement.prototype.animate = /** @type {any} */ (function animate(frames, options) {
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
      const { getByTestId, rerender } = render(<Probe innerHeight={64} />);
      await act(async () => {
        await new Promise((r) => requestAnimationFrame(r));
      });
      // First paint pins the height without a glide.
      expect(played).toHaveLength(0);
      expect(getByTestId("outer").hasAttribute(HEIGHT_ANIMATING_ATTR)).toBe(false);

      rerender(<Probe innerHeight={240} />);
      act(() => {
        callbacks.forEach((cb) => cb([], /** @type {ResizeObserver} */ ({})));
      });
      const outer = getByTestId("outer");
      expect(outer.style.height).toBe("240px");
      expect(played).toHaveLength(1);
      expect(played[0].frames[0]).toMatchObject({ offset: 0, height: "64px" });
      expect(played[0].frames.at(-1)).toMatchObject({ offset: 1, height: "240px" });
      expect(played[0].frames.length).toBeGreaterThan(2);
      expect(played[0].options).toMatchObject({ duration: HEIGHT_MAX_MS, easing: "linear" });
      expect(outer.hasAttribute(HEIGHT_ANIMATING_ATTR)).toBe(true);

      // The glide is held on its first keyframe and only starts on the next
      // frame, so a first frame delayed by the content commit still shows the
      // starting height instead of a box most of the way to its target.
      expect(played[0].pause).toHaveBeenCalledTimes(1);
      expect(played[0].play).not.toHaveBeenCalled();
      await act(async () => {
        await new Promise((r) => requestAnimationFrame(r));
      });
      expect(played[0].play).toHaveBeenCalledTimes(1);

      played[0].onfinish?.();
      expect(outer.hasAttribute(HEIGHT_ANIMATING_ATTR)).toBe(false);
    } finally {
      delete (/** @type {any} */ (HTMLElement.prototype)).animate;
    }
  });

  it("shrinks on the critically damped collapse spring without bouncing past the new height", async () => {
    /** @type {ResizeObserverCallback[]} */
    const callbacks = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        /** @param {ResizeObserverCallback} cb */
        constructor(cb) {
          this.cb = cb;
          callbacks.push(cb);
        }
        observe() {
          this.cb([], this);
        }
        disconnect() {}
        unobserve() {}
      },
    );
    /** @type {any[]} */
    const played = [];
    HTMLElement.prototype.animate = /** @type {any} */ (function animate(frames, options) {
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
      const report = () => act(() => callbacks.forEach((cb) => cb([], /** @type {ResizeObserver} */ ({}))));
      const { getByTestId, rerender } = render(<Probe innerHeight={240} />);
      await act(async () => {
        await new Promise((r) => requestAnimationFrame(r));
      });
      expect(played).toHaveLength(0);

      rerender(<Probe innerHeight={80} />);
      report();
      expect(played).toHaveLength(1);
      const heights = played[0].frames.map((frame) => parseFloat(frame.height));
      expect(Math.min(...heights)).toBeGreaterThanOrEqual(80);
      for (let index = 1; index < heights.length; index += 1) {
        expect(heights[index]).toBeLessThanOrEqual(heights[index - 1]);
      }
      expect(played[0].frames[0]).toMatchObject({ offset: 0, height: "240px" });
      expect(played[0].frames.at(-1)).toMatchObject({ offset: 1, height: "80px" });
      expect(played[0].options).toMatchObject({
        duration: M3_SPRING.collapse.settleMs,
        easing: "linear",
      });
      expect(getByTestId("outer").style.height).toBe("80px");
    } finally {
      delete (/** @type {any} */ (HTMLElement.prototype)).animate;
    }
  });

  it("pins without gliding when either end is over the glide height limit, then glides again under it", async () => {
    /** @type {ResizeObserverCallback[]} */
    const callbacks = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        /** @param {ResizeObserverCallback} cb */
        constructor(cb) {
          this.cb = cb;
          callbacks.push(cb);
        }
        observe() {
          this.cb([], this);
        }
        disconnect() {}
        unobserve() {}
      },
    );
    /** @type {{ frames: Keyframe[], options: any, onfinish: (() => void) | null, oncancel: (() => void) | null, cancel: () => void, pause: () => void, play: () => void }[]} */
    const played = [];
    HTMLElement.prototype.animate = /** @type {any} */ (function animate(frames, options) {
      const anim = {
        frames,
        options,
        onfinish: null,
        oncancel: null,
        cancel() {},
        pause: vi.fn(),
        play: vi.fn(),
      };
      played.push(anim);
      return anim;
    });

    try {
      const report = () => act(() => callbacks.forEach((cb) => cb([], /** @type {ResizeObserver} */ ({}))));
      const { getByTestId, rerender } = render(<Probe innerHeight={64} />);
      await act(async () => {
        await new Promise((r) => requestAnimationFrame(r));
      });
      expect(played).toHaveLength(0);

      // Growing past the limit (the virtual listing's spacer): the box pins
      // at the new height and no glide is created.
      rerender(<Probe innerHeight={HEIGHT_GLIDE_MAX_PX + 1000} />);
      report();
      expect(getByTestId("outer").style.height).toBe(`${HEIGHT_GLIDE_MAX_PX + 1000}px`);
      expect(played).toHaveLength(0);
      expect(getByTestId("outer").hasAttribute(HEIGHT_ANIMATING_ATTR)).toBe(false);

      // Shrinking back under the limit from over it: still a pin, no glide.
      rerender(<Probe innerHeight={240} />);
      report();
      expect(getByTestId("outer").style.height).toBe("240px");
      expect(played).toHaveLength(0);

      // Both ends under the limit again: the glide is back.
      rerender(<Probe innerHeight={320} />);
      report();
      expect(played).toHaveLength(1);
      expect(played[0].frames[0]).toMatchObject({ offset: 0, height: "240px" });
      expect(played[0].frames.at(-1)).toMatchObject({ offset: 1, height: "320px" });
      expect(played[0].frames.length).toBeGreaterThan(2);
      expect(played[0].options).toMatchObject({ duration: HEIGHT_MAX_MS, easing: "linear" });
    } finally {
      delete (/** @type {any} */ (HTMLElement.prototype)).animate;
    }
  });

  it("does not measure in the layout effect; the first observer delivery pins the height", () => {
    /** @type {ResizeObserverCallback[]} */
    const callbacks = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        /** @param {ResizeObserverCallback} cb */
        constructor(cb) {
          callbacks.push(cb);
        }
        // The browser delivers the first box asynchronously, after layout.
        observe() {}
        disconnect() {}
        unobserve() {}
      },
    );

    const { getByTestId } = render(<Probe innerHeight={80} />);
    const inner = getByTestId("inner");
    let layoutReads = 0;
    Object.defineProperty(inner, "offsetHeight", {
      configurable: true,
      get: () => {
        layoutReads += 1;
        return 80;
      },
    });

    // Opening the surface must not force a layout of the subtree it just
    // mounted: no read, no pinned height, until the observer answers.
    expect(layoutReads).toBe(0);
    expect(getByTestId("outer").style.height).toBe("");

    act(() => {
      callbacks.forEach((cb) =>
        cb(
          /** @type {any} */ ([{ borderBoxSize: [{ blockSize: 118 }] }]),
          /** @type {ResizeObserver} */ ({}),
        ));
    });

    expect(layoutReads).toBe(0);
    expect(getByTestId("outer").style.height).toBe("118px");
  });

  it("measures once after paint when ResizeObserver is unavailable", async () => {
    vi.stubGlobal("ResizeObserver", undefined);

    const { getByTestId } = render(<Probe innerHeight={72} />);
    expect(getByTestId("outer").style.height).toBe("");

    await act(async () => {
      await new Promise((r) => requestAnimationFrame(r));
    });

    expect(getByTestId("outer").style.height).toBe("72px");
  });

  it("retargets an interrupted glide from its current height and velocity", async () => {
    /** @type {ResizeObserverCallback[]} */
    const callbacks = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        /** @param {ResizeObserverCallback} cb */
        constructor(cb) {
          this.cb = cb;
          callbacks.push(cb);
        }
        observe() {
          this.cb([], this);
        }
        disconnect() {}
        unobserve() {}
      },
    );
    /** @type {{ frames: Keyframe[], options: any, currentTime: number, onfinish: (() => void) | null, oncancel: (() => void) | null, cancel: ReturnType<typeof vi.fn>, pause: ReturnType<typeof vi.fn>, play: ReturnType<typeof vi.fn> }[]} */
    const played = [];
    HTMLElement.prototype.animate = /** @type {any} */ (function animate(frames, options) {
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
      const report = () => act(() => callbacks.forEach((cb) => cb([], /** @type {ResizeObserver} */ ({}))));
      const { getByTestId, rerender } = render(<Probe innerHeight={64} />);
      await act(async () => {
        await new Promise((r) => requestAnimationFrame(r));
      });

      rerender(<Probe innerHeight={240} />);
      report();
      expect(played).toHaveLength(1);

      // Interrupt 100ms into the first glide (64 -> 240).
      played[0].currentTime = 100;
      const expected = springStateAt(
        M3_SPRING.spatialDefault,
        { from: 64, to: 240, velocity: 0 },
        0.1,
      );
      rerender(<Probe innerHeight={320} />);
      report();

      expect(played).toHaveLength(2);
      expect(played[0].cancel).toHaveBeenCalledTimes(1);
      expect(played[1].frames[0]).toMatchObject({
        offset: 0,
        height: `${Math.round(expected.value * 1000) / 1000}px`,
      });
      expect(played[1].frames.at(-1)).toMatchObject({ offset: 1, height: "320px" });
      expect(getByTestId("outer").hasAttribute(HEIGHT_ANIMATING_ATTR)).toBe(true);
    } finally {
      delete (/** @type {any} */ (HTMLElement.prototype)).animate;
    }
  });

  it("uses one overshooting M3 Expressive spring settle time regardless of distance", () => {
    const short = springStateAt(M3_SPRING.spatialDefault, { from: 64, to: 80, velocity: 0 }, 0.2);
    const long = springStateAt(M3_SPRING.spatialDefault, { from: 64, to: 3000, velocity: 0 }, 0.2);
    // A linear spring's normalized progress is distance-independent.
    expect((short.value - 64) / 16).toBeCloseTo((long.value - 64) / 2936, 6);
    expect(HEIGHT_MAX_MS).toBe(M3_SPRING.spatialDefault.settleMs);
    const peak = Math.max(
      ...Array.from({ length: 120 }, (_, index) =>
        springStateAt(M3_SPRING.spatialDefault, { from: 64, to: 240, velocity: 0 }, index * 0.005).value,
      ),
    );
    expect(peak).toBeGreaterThan(240);
  });

  it("rebinds observation when enabled flips back to true", async () => {
    let observeCount = 0;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        /** @param {ResizeObserverCallback} cb */
        constructor(cb) {
          this.cb = cb;
        }
        observe() {
          observeCount += 1;
          this.cb([], this);
        }
        disconnect() {}
        unobserve() {}
      },
    );

    const { rerender, getByTestId } = render(<Probe enabled innerHeight={50} />);
    await act(async () => {
      await new Promise((r) => requestAnimationFrame(r));
    });
    expect(observeCount).toBe(1);
    expect(getByTestId("outer").style.height).toBe("50px");

    rerender(<Probe enabled={false} innerHeight={50} />);
    expect(getByTestId("outer").style.height).toBe("");
    expect(getByTestId("outer").getAttribute("data-needs-scroll")).toBe("0");

    rerender(<Probe enabled innerHeight={50} />);
    await act(async () => {
      await new Promise((r) => requestAnimationFrame(r));
    });
    expect(observeCount).toBe(2);
    expect(getByTestId("outer").style.height).toBe("50px");
  });

  it("clamps outer height to CSS max-height when content exceeds it", async () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        /** @param {ResizeObserverCallback} cb */
        constructor(cb) {
          this.cb = cb;
        }
        observe() {
          this.cb([], this);
        }
        disconnect() {}
        unobserve() {}
      },
    );

    const { getByTestId } = render(<Probe innerHeight={500} maxHeight="300px" />);
    await act(async () => {
      await new Promise((r) => requestAnimationFrame(r));
    });
    expect(getByTestId("outer").style.height).toBe("300px");
    expect(getByTestId("outer").getAttribute("data-needs-scroll")).toBe("1");
  });

  it("sets needsVerticalScroll only when content exceeds max-height", async () => {
    /** @type {ResizeObserverCallback[]} */
    const callbacks = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        /** @param {ResizeObserverCallback} cb */
        constructor(cb) {
          callbacks.push(cb);
          this.cb = cb;
        }
        observe() {
          this.cb([], this);
        }
        disconnect() {}
        unobserve() {}
      },
    );

    const { getByTestId, rerender } = render(
      <Probe innerHeight={120} maxHeight="300px" />,
    );
    await act(async () => {
      await new Promise((r) => requestAnimationFrame(r));
    });
    expect(getByTestId("outer").style.height).toBe("120px");
    expect(getByTestId("outer").getAttribute("data-needs-scroll")).toBe("0");

    rerender(<Probe innerHeight={450} maxHeight="300px" />);
    act(() => {
      callbacks.forEach((cb) => cb([], /** @type {ResizeObserver} */ ({})));
    });
    expect(getByTestId("outer").style.height).toBe("300px");
    expect(getByTestId("outer").getAttribute("data-needs-scroll")).toBe("1");

    rerender(<Probe innerHeight={180} maxHeight="300px" />);
    act(() => {
      callbacks.forEach((cb) => cb([], /** @type {ResizeObserver} */ ({})));
    });
    expect(getByTestId("outer").style.height).toBe("180px");
    expect(getByTestId("outer").getAttribute("data-needs-scroll")).toBe("0");
  });

  it("ignores percentage max-height so parseFloat('100%') cannot lock height at 100px", async () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        /** @param {ResizeObserverCallback} cb */
        constructor(cb) {
          this.cb = cb;
        }
        observe() {
          this.cb([], this);
        }
        disconnect() {}
        unobserve() {}
      },
    );

    const { getByTestId } = render(<Probe innerHeight={312} maxHeight="100%" />);
    await act(async () => {
      await new Promise((r) => requestAnimationFrame(r));
    });
    // Unresolved % must not cap via parseFloat("100%") === 100.
    expect(getByTestId("outer").style.height).toBe("312px");
    expect(getByTestId("outer").getAttribute("data-needs-scroll")).toBe("0");
    expect(resolvedMaxHeightPx(getByTestId("outer"))).toBeNull();
  });

  it("tracks child height transitions directly instead of starting a competing outer glide", async () => {
    /** @type {ResizeObserverCallback[]} */
    const callbacks = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        /** @param {ResizeObserverCallback} cb */
        constructor(cb) {
          this.cb = cb;
          callbacks.push(cb);
        }
        observe() {
          this.cb([], this);
        }
        disconnect() {}
        unobserve() {}
      },
    );
    /** @type {any[]} */
    const played = [];
    HTMLElement.prototype.animate = /** @type {any} */ (function animate(frames, options) {
      const anim = {
        frames,
        options,
        onfinish: null,
        oncancel: null,
        cancel() {},
        pause: vi.fn(),
        play: vi.fn(),
      };
      played.push(anim);
      return anim;
    });

    let now = 1000;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => now);

    try {
      const report = () => act(() => callbacks.forEach((cb) => cb([], /** @type {ResizeObserver} */ ({}))));
      const { getByTestId, rerender } = render(<Probe innerHeight={120} />);
      await act(async () => {
        await new Promise((r) => requestAnimationFrame(r));
      });
      const inner = getByTestId("inner");
      const outer = getByTestId("outer");

      /** @type {any[]} */
      let childAnims = [{ playState: "running", transitionProperty: "grid-template-rows" }];
      inner.getAnimations = /** @type {any} */ (() => childAnims);

      // While a child `.m-expand` grid-row transition is running, outer follows
      // every frame directly with no WAAPI glide.
      rerender(<Probe innerHeight={180} />);
      report();
      expect(outer.style.height).toBe("180px");
      expect(played).toHaveLength(0);
      expect(outer.hasAttribute(HEIGHT_ANIMATING_ATTR)).toBe(false);

      now += 16;
      rerender(<Probe innerHeight={240} />);
      report();
      expect(outer.style.height).toBe("240px");
      expect(played).toHaveLength(0);

      // Final settle frame right after the transition finishes also pins
      // cleanly instead of playing a tiny tail glide.
      now += 16;
      childAnims = [];
      rerender(<Probe innerHeight={242} />);
      report();
      expect(outer.style.height).toBe("242px");
      expect(played).toHaveLength(0);

      // After the settle window, a discrete resize glides normally again, even
      // if an unrelated child transition (like chevron rotation) is running.
      now += 100;
      childAnims = [{ playState: "running", transitionProperty: "rotate" }];
      rerender(<Probe innerHeight={320} />);
      report();
      expect(outer.style.height).toBe("320px");
      expect(played).toHaveLength(1);
      expect(played[0].frames[0]).toMatchObject({ offset: 0, height: "242px" });
      expect(played[0].frames.at(-1)).toMatchObject({ offset: 1, height: "320px" });
      expect(played[0].frames.length).toBeGreaterThan(2);
      expect(played[0].options).toMatchObject({ duration: HEIGHT_MAX_MS, easing: "linear" });
    } finally {
      nowSpy.mockRestore();
      delete (/** @type {any} */ (HTMLElement.prototype)).animate;
    }
  });

  it("detects running child height transitions and nested height keyframes only", () => {
    const el = document.createElement("div");
    expect(hasRunningChildHeightAnimation(el)).toBe(false);

    el.getAnimations = /** @type {any} */ (() => [
      { playState: "running", transitionProperty: "opacity" },
      { playState: "finished", transitionProperty: "grid-template-rows" },
    ]);
    expect(hasRunningChildHeightAnimation(el)).toBe(false);

    el.getAnimations = /** @type {any} */ (() => [
      { playState: "running", transitionProperty: "grid-template-rows" },
    ]);
    expect(hasRunningChildHeightAnimation(el)).toBe(true);

    el.getAnimations = /** @type {any} */ (() => [
      {
        playState: "running",
        effect: { getKeyframes: () => [{ height: "100px" }, { height: "200px" }] },
      },
    ]);
    expect(hasRunningChildHeightAnimation(el)).toBe(true);

    // A nested animated card is detected from its own marker even before its
    // first paused frame starts playing.
    el.getAnimations = /** @type {any} */ (() => []);
    const nested = document.createElement("div");
    nested.setAttribute(HEIGHT_ANIMATING_ATTR, "");
    el.appendChild(nested);
    expect(hasRunningChildHeightAnimation(el)).toBe(true);
  });
});
