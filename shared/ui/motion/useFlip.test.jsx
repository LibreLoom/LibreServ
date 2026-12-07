import { useRef } from "react";
import { render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useFlipList } from "./useFlip.js";

afterEach(() => {
  delete document.documentElement.dataset.motion;
  delete Element.prototype.animate;
  vi.restoreAllMocks();
});

/**
 * A list whose boxes follow the DOM. Each row is 10x10 at `index * 20`, read
 * from its position in the parent at the moment of the read, so reordering
 * the items really moves them (a stub keyed by item would never move).
 *
 * @param {{ items: string[], revision: unknown, probe?: { reads: number } }} props
 */
function List({ items, revision, probe }) {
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
            node.getBoundingClientRect = () => {
              if (probe) probe.reads += 1;
              const index = node.parentElement
                ? Array.prototype.indexOf.call(node.parentElement.children, node)
                : 0;
              const left = 0;
              const top = index * 20;
              return {
                left,
                top,
                width: 10,
                height: 10,
                right: left + 10,
                bottom: top + 10,
                x: left,
                y: top,
                toJSON: () => {},
              };
            };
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

    render(<List items={["a", "b"]} revision="ab" />);
    expect(animate).not.toHaveBeenCalled();
  });

  it("animates the distance a row moved when the order changes", () => {
    const animations = [];
    const animate = stubAnimate((keyframes, options) => {
      animations.push({ keyframes, options });
      return { cancel: () => {} };
    });

    const { rerender } = render(<List items={["a", "b"]} revision="ab" />);
    animations.length = 0;

    rerender(<List items={["b", "a"]} revision="ba" />);

    expect(animate).toHaveBeenCalledTimes(2);
    const translations = animations.map((entry) => entry.keyframes[0].translate);
    expect(translations).toEqual(expect.arrayContaining(["0px -20px", "0px 20px"]));
    expect(animations[0].options).toMatchObject({ fill: "none" });
  });

  it("reads every row's box before it starts the first animation", () => {
    // Starting an animation invalidates style, so a box read after it makes the
    // browser lay the list out again. The hook must finish measuring first.
    const probe = { reads: 0 };
    const readsAtAnimate = [];
    stubAnimate(() => {
      readsAtAnimate.push(probe.reads);
      return { cancel: () => {} };
    });

    const { rerender } = render(<List items={["a", "b", "c"]} revision="abc" probe={probe} />);
    probe.reads = 0;

    rerender(<List items={["c", "b", "a"]} revision="cba" probe={probe} />);

    expect(readsAtAnimate.length).toBeGreaterThan(0);
    expect(new Set(readsAtAnimate)).toEqual(new Set([3]));
    expect(probe.reads).toBe(3);
  });

  it("does not animate when motion is off", () => {
    const animate = stubAnimate(() => ({ cancel: () => {} }));

    const { rerender } = render(<List items={["a", "b"]} revision="ab" />);
    document.documentElement.dataset.motion = "off";
    animate.mockClear();

    rerender(<List items={["b", "a"]} revision="ba" />);
    expect(animate).not.toHaveBeenCalled();
  });
});
