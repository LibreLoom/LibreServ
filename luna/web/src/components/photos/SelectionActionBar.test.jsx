import { act, render, screen, fireEvent } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { M3_SPRING } from "@libreloom/ui/motion/index.js";
import SelectionActionBar from "./SelectionActionBar.jsx";

function renderBar(props = {}) {
  return render(
    <SelectionActionBar
      visible
      count={0}
      onSelectAll={vi.fn()}
      onTrash={vi.fn()}
      onCancel={vi.fn()}
      {...props}
    />,
  );
}

describe("SelectionActionBar", () => {
  it("renders while visible even with 0 selected", () => {
    renderBar();
    expect(
      screen.getByRole("toolbar", { name: "Actions for selected photos" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("0", { selector: ".sr-only" }),
    ).toBeInTheDocument();
    expect(screen.getByText(/selected$/)).toBeInTheDocument();
  });

  it("renders nothing when not visible", () => {
    renderBar({ visible: false });
    expect(
      screen.queryByRole("toolbar", { name: "Actions for selected photos" }),
    ).not.toBeInTheDocument();
  });

  it("keeps Select all live but disables selection actions at 0 selected", () => {
    renderBar();
    expect(screen.getByRole("button", { name: "Select all" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Trash" })).toBeDisabled();
  });

  it("cancels selection mode with no photos selected", () => {
    const onCancel = vi.fn();
    renderBar({ onCancel });
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(cancel).toBeEnabled();
    fireEvent.click(cancel);
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("enables selection actions once photos are selected", () => {
    renderBar({ count: 3 });
    expect(
      screen.getByText("3", { selector: ".sr-only" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Trash" })).toBeEnabled();
  });

  it("updates the count when the selection changes", () => {
    const { rerender } = renderBar({ count: 2 });
    expect(
      screen.getByText("2", { selector: ".sr-only" }),
    ).toBeInTheDocument();
    rerender(<SelectionActionBar visible count={12} />);
    expect(
      screen.getByText("12", { selector: ".sr-only" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("2", { selector: ".sr-only" }),
    ).not.toBeInTheDocument();
  });

  it("unmounts once visibility is removed (no WAAPI in jsdom)", () => {
    const { rerender } = renderBar();
    expect(
      screen.getByRole("toolbar", { name: "Actions for selected photos" }),
    ).toBeInTheDocument();
    rerender(<SelectionActionBar visible={false} count={0} onSelectAll={vi.fn()} />);
    expect(
      screen.queryByRole("toolbar", { name: "Actions for selected photos" }),
    ).not.toBeInTheDocument();
  });

  it("enters on the M3 Expressive spatial and effects springs", () => {
    const played = [];
    const animate = vi.fn((frames, options) => {
      const animation = {
        frames,
        options,
        currentTime: 0,
        onfinish: null,
        oncancel: null,
        cancel: vi.fn(),
      };
      played.push(animation);
      return /** @type {any} */ (animation);
    });
    const hadAnimate = "animate" in Element.prototype;
    const original = Element.prototype.animate;
    Element.prototype.animate = /** @type {any} */ (animate);
    try {
      renderBar();
      expect(played).toHaveLength(2);
      const spatial = played.find((anim) => anim.frames[0].translate !== undefined);
      const fade = played.find((anim) => anim.frames[0].opacity !== undefined);
      expect(spatial.options).toMatchObject({
        duration: M3_SPRING.spatialDefault.settleMs,
        easing: "linear",
      });
      expect(fade.options).toMatchObject({
        duration: M3_SPRING.effectsDefault.settleMs,
        easing: "linear",
      });
      expect(spatial.frames[0]).toMatchObject({ translate: "0 20px", scale: "0.96" });
      expect(spatial.frames.at(-1)).toMatchObject({ translate: "none", scale: "none" });
      const offsets = spatial.frames.map((frame) =>
        frame.translate === "none" ? 0 : parseFloat(frame.translate.split(" ")[1]),
      );
      expect(Math.min(...offsets)).toBeLessThan(0);
      expect(fade.frames[0]).toMatchObject({ opacity: "0" });
      expect(fade.frames.at(-1)).toMatchObject({ opacity: "1" });
    } finally {
      if (hadAnimate) Element.prototype.animate = original;
      else delete Element.prototype.animate;
    }
  });

  it("retargets mid-flight from the live state and unmounts on its exit", () => {
    const played = [];
    const animate = vi.fn((frames, options) => {
      const animation = {
        frames,
        options,
        currentTime: 0,
        onfinish: null,
        oncancel: null,
        cancel: vi.fn(),
      };
      played.push(animation);
      return /** @type {any} */ (animation);
    });
    const hadAnimate = "animate" in Element.prototype;
    const original = Element.prototype.animate;
    Element.prototype.animate = /** @type {any} */ (animate);
    try {
      const { rerender } = renderBar();
      const [enterSpatial, enterFade] = played;
      enterSpatial.currentTime = 120;
      enterFade.currentTime = 120;

      rerender(<SelectionActionBar visible={false} count={0} onSelectAll={vi.fn()} />);
      expect(enterSpatial.cancel).toHaveBeenCalled();
      expect(enterFade.cancel).toHaveBeenCalled();
      const exitSpatial = played[2];
      const exitFade = played[3];
      expect(exitSpatial.frames[0].translate).not.toBe("0 20px");
      expect(exitSpatial.frames[0].translate).not.toBe("none");
      expect(exitFade.frames[0].opacity).not.toBe("0");
      expect(exitFade.frames[0].opacity).not.toBe("1");
      expect(exitSpatial.frames.at(-1)).toMatchObject({ translate: "0 20px", scale: "0.96" });
      expect(exitFade.frames.at(-1)).toMatchObject({ opacity: "0" });
      expect(
        screen.getByRole("toolbar", { name: "Actions for selected photos" }),
      ).toBeInTheDocument();

      // Re-entering mid-exit retargets the live spring state back to shown.
      exitSpatial.currentTime = 100;
      exitFade.currentTime = 100;
      rerender(<SelectionActionBar visible count={0} onSelectAll={vi.fn()} />);
      expect(exitSpatial.cancel).toHaveBeenCalled();
      const reenterSpatial = played[4];
      const reenterFade = played[5];
      expect(reenterSpatial.frames.at(-1)).toMatchObject({ translate: "none", scale: "none" });
      expect(reenterFade.frames.at(-1)).toMatchObject({ opacity: "1" });

      // A later exit settles both springs and unmounts the bar.
      rerender(<SelectionActionBar visible={false} count={0} onSelectAll={vi.fn()} />);
      const finalSpatial = played[6];
      const finalFade = played[7];
      act(() => {
        finalSpatial.onfinish?.();
        finalFade.onfinish?.();
      });
      expect(
        screen.queryByRole("toolbar", { name: "Actions for selected photos" }),
      ).not.toBeInTheDocument();
    } finally {
      if (hadAnimate) Element.prototype.animate = original;
      else delete Element.prototype.animate;
    }
  });

  it("fires onSelectAll with 0 selected", () => {
    const onSelectAll = vi.fn();
    renderBar({ onSelectAll });
    fireEvent.click(screen.getByRole("button", { name: "Select all" }));
    expect(onSelectAll).toHaveBeenCalled();
  });

  it("offers Favorite with an outline heart when not all selected photos are favorited", () => {
    const onFavorite = vi.fn();
    renderBar({ count: 2, onFavorite });
    const button = screen.getByRole("button", { name: "Favorite" });
    expect(button).toBeEnabled();
    expect(button.querySelector("svg")).toHaveAttribute("fill", "none");
    fireEvent.click(button);
    expect(onFavorite).toHaveBeenCalledOnce();
  });

  it("switches to Unfavorite with a filled heart when all selected photos are favorited", () => {
    const onFavorite = vi.fn();
    renderBar({ count: 2, onFavorite, allFavorited: true });
    const button = screen.getByRole("button", { name: "Unfavorite" });
    expect(button).toBeEnabled();
    expect(button.querySelector("svg")).toHaveAttribute("fill", "currentColor");
    expect(screen.queryByRole("button", { name: "Favorite" })).not.toBeInTheDocument();
    fireEvent.click(button);
    expect(onFavorite).toHaveBeenCalledOnce();
  });
});
