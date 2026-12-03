import { useRef } from "react";
import { render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useFlipList } from "./useFlip.js";

afterEach(() => {
  delete document.documentElement.dataset.motion;
  delete Element.prototype.animate;
  vi.restoreAllMocks();
});

/** @param {string[]} items */
function List({ items, layout, revision }) {
  const ref = useRef(null);
  useFlipList(ref, revision);
  return (
    <div ref={ref} data-testid="list">
      {items.map((item) => (
        <div
          key={item}
          data-flip-key={item}
          data-testid={`item-${item}`}
          ref={(node) => {
            if (!node) return;
            const rect = layout[item] || { left: 0, top: 0, width: 10, height: 10 };
            node.getBoundingClientRect = () => ({
              ...rect,
              right: rect.left + rect.width,
              bottom: rect.top + rect.height,
              x: rect.left,
              y: rect.top,
              toJSON: () => {},
            });
          }}
        />
      ))}
    </div>
  );
}

/** @param {(keyframes: any, options: any) => any} implementation */
function stubAnimate(implementation) {
  const animate = vi.fn(implementation);
  Object.defineProperty(Element.prototype, "animate", {
    configurable: true,
    writable: true,
    value: animate,
  });
  return animate;
}

describe("useFlipList", () => {
  it("records positions on the first render without animating first paint", () => {
    const animate = stubAnimate(() => ({ cancel: () => {} }));

    const layout = {
      a: { left: 0, top: 0, width: 10, height: 10 },
      b: { left: 0, top: 20, width: 10, height: 10 },
    };

    render(<List items={["a", "b"]} layout={layout} revision="ab" />);
    expect(animate).not.toHaveBeenCalled();
  });

  it("animates the distance a row moved when the order changes", () => {
    const animations = [];
    const animate = stubAnimate((keyframes, options) => {
      animations.push({ keyframes, options });
      return { cancel: () => {} };
    });

    const layout = {
      a: { left: 0, top: 0, width: 10, height: 10 },
      b: { left: 0, top: 20, width: 10, height: 10 },
    };

    const { rerender } = render(<List items={["a", "b"]} layout={layout} revision="ab" />);
    animations.length = 0;

    rerender(<List items={["b", "a"]} layout={layout} revision="ba" />);

    expect(animate).toHaveBeenCalledTimes(2);
    const translations = animations.map((entry) => entry.keyframes[0].translate);
    expect(translations).toEqual(expect.arrayContaining(["0px -20px", "0px 20px"]));
    expect(animations[0].options).toMatchObject({ fill: "none" });
  });

  it("does not animate when motion is off", () => {
    const animate = stubAnimate(() => ({ cancel: () => {} }));
    const layout = {
      a: { left: 0, top: 0, width: 10, height: 10 },
      b: { left: 0, top: 20, width: 10, height: 10 },
    };

    const { rerender } = render(<List items={["a", "b"]} layout={layout} revision="ab" />);
    document.documentElement.dataset.motion = "off";
    animate.mockClear();

    rerender(<List items={["b", "a"]} layout={layout} revision="ba" />);
    expect(animate).not.toHaveBeenCalled();
  });
});
