import { afterEach, describe, expect, it, vi } from "vitest";
import { render, act } from "@testing-library/react";
import { useSpringExpand } from "./useSpringExpand.js";
import { M3_SPRING } from "../motion/index.js";

afterEach(() => {
  delete (/** @type {any} */ (HTMLElement.prototype)).animate;
  vi.unstubAllGlobals();
});

function Probe({ open, innerHeight = 100 }) {
  const { outerRef, innerRef } = useSpringExpand(open);
  return (
    <div ref={outerRef} data-testid="outer">
      <div
        ref={(node) => {
          innerRef.current = node;
          if (node) {
            Object.defineProperty(node, "offsetHeight", {
              configurable: true,
              get: () => innerHeight,
            });
          }
        }}
      />
    </div>
  );
}

function stubAnimate() {
  const played = [];
  HTMLElement.prototype.animate = /** @type {any} */ (function animate(frames, options) {
    const animation = {
      frames,
      options,
      currentTime: 0,
      onfinish: null,
      oncancel: null,
      cancel: vi.fn(),
      pause: vi.fn(),
      play: vi.fn(),
    };
    played.push(animation);
    return animation;
  });
  return played;
}

describe("useSpringExpand", () => {
  it("pins the initial open or closed height without animating first paint", async () => {
    const played = stubAnimate();
    const { getByTestId, rerender } = render(<Probe open={false} innerHeight={100} />);
    await act(async () => {
      await new Promise((r) => requestAnimationFrame(r));
    });
    expect(getByTestId("outer").style.height).toBe("0px");
    expect(played).toHaveLength(0);

    rerender(<Probe open innerHeight={100} />);
    expect(played).toHaveLength(1);
    expect(played[0].frames[0]).toMatchObject({ offset: 0, height: "0px" });
    expect(played[0].frames.at(-1)).toMatchObject({ offset: 1, height: "100px" });
  });

  it("opens on the overshooting spatial default spring", async () => {
    const played = stubAnimate();
    const { getByTestId, rerender } = render(<Probe open={false} innerHeight={100} />);
    expect(getByTestId("outer").style.height).toBe("0px");

    rerender(<Probe open innerHeight={100} />);
    expect(played).toHaveLength(1);
    const heights = played[0].frames.map((frame) => parseFloat(frame.height));
    expect(Math.max(...heights)).toBeGreaterThan(100);
    expect(played[0].options).toMatchObject({
      duration: M3_SPRING.spatialDefault.settleMs,
      easing: "linear",
    });
    expect(played[0].pause).toHaveBeenCalledTimes(1);
    expect(getByTestId("outer").style.height).toBe("100px");
  });

  it("closes to zero on the critically damped collapse spring with no rebound", () => {
    const played = stubAnimate();
    const { getByTestId, rerender } = render(<Probe open innerHeight={100} />);
    expect(getByTestId("outer").style.height).toBe("");
    expect(played).toHaveLength(0);

    rerender(<Probe open={false} innerHeight={100} />);
    expect(played).toHaveLength(1);
    const heights = played[0].frames.map((frame) => parseFloat(frame.height));
    expect(Math.min(...heights)).toBeGreaterThanOrEqual(0);
    for (let index = 1; index < heights.length; index += 1) {
      expect(heights[index]).toBeLessThanOrEqual(heights[index - 1]);
    }
    expect(played[0].options).toMatchObject({
      duration: M3_SPRING.collapse.settleMs,
      easing: "linear",
    });
    expect(played[0].frames[0]).toMatchObject({ offset: 0, height: "100px" });
    expect(played[0].frames.at(-1)).toMatchObject({ offset: 1, height: "0px" });
    expect(getByTestId("outer").style.height).toBe("0px");
  });
});
