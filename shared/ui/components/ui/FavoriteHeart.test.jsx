import { act, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import FavoriteHeart, { FAVORITE_HEART_PHASES } from "./FavoriteHeart.jsx";
import {
  FAVORITE_JUMP_MS,
  FAVORITE_RETURN_MS,
  favoriteJumpFrames,
  favoriteReturnFrames,
  favoriteReturnProgress,
} from "../../motion/favoriteFlight.js";

function heartOf(container) {
  return container.querySelector('[data-slot="favorite-heart"]');
}

function mockAnimate() {
  const hadAnimate = Object.prototype.hasOwnProperty.call(Element.prototype, "animate");
  const original = Element.prototype.animate;
  /** @type {any[]} */
  const played = [];
  Element.prototype.animate = /** @type {any} */ (function animate(frames, options) {
    const anim = {
      frames,
      options,
      currentTime: 0,
      playState: "running",
      onfinish: null,
      oncancel: null,
      cancel: vi.fn(() => {
        if (anim.playState === "idle") return;
        anim.playState = "idle";
        anim.oncancel?.();
      }),
      finish() {
        if (anim.playState !== "running") return;
        anim.playState = "finished";
        anim.onfinish?.();
      },
    };
    played.push(anim);
    return anim;
  });
  return {
    played,
    restore() {
      if (hadAnimate) Element.prototype.animate = original;
      else delete Element.prototype.animate;
    },
  };
}

describe("FavoriteHeart", () => {
  it("rests still in the confirmed state", () => {
    const view = render(<FavoriteHeart favorited />);
    const heart = heartOf(view.container);

    expect(heart).not.toBeNull();
    expect(heart).toHaveAttribute("data-phase", "rest");
    expect(heart).toHaveAttribute("data-filled", "true");
    expect(heart).toHaveAttribute("data-jump", "none");
    expect(heart).toHaveAttribute("aria-hidden", "true");
    expect(heart.querySelectorAll(".m-favorite-flight")).toHaveLength(1);
    expect(heart.querySelectorAll("svg")).toHaveLength(1);
  });

  it("shows an unfilled rest heart when no favorite is confirmed", () => {
    const view = render(<FavoriteHeart />);
    expect(heartOf(view.container)).toHaveAttribute("data-filled", "false");
  });

  it("fills optimistically while the backend is still checking", () => {
    const view = render(<FavoriteHeart favorited={false} phase="saving" />);
    expect(heartOf(view.container)).toHaveAttribute("data-phase", "saving");
    expect(heartOf(view.container)).toHaveAttribute("data-filled", "true");
    expect(heartOf(view.container)).toHaveAttribute("data-jump", "out");
  });

  it("empties optimistically while an unfavorite is still checking", () => {
    const view = render(<FavoriteHeart favorited phase="removing" />);
    expect(heartOf(view.container)).toHaveAttribute("data-phase", "removing");
    expect(heartOf(view.container)).toHaveAttribute("data-filled", "false");
    expect(heartOf(view.container)).toHaveAttribute("data-jump", "out");
  });

  it("keeps the confirmed value for rejection phases", () => {
    const failedSave = render(<FavoriteHeart favorited={false} phase="save-rejected" />);
    expect(heartOf(failedSave.container)).toHaveAttribute("data-filled", "false");

    const failedRemove = render(<FavoriteHeart favorited phase="remove-rejected" />);
    expect(heartOf(failedRemove.container)).toHaveAttribute("data-filled", "true");
  });

  it("covers every phase documented for the motion recipes", () => {
    for (const phase of FAVORITE_HEART_PHASES) {
      const view = render(<FavoriteHeart phase={phase} />);
      expect(heartOf(view.container)).toHaveAttribute("data-phase", phase);
      view.unmount();
    }
  });
});

describe("FavoriteHeart M3E flight", () => {
  it("waits for the spring jump to land before returning when the backend answered early", () => {
    const mock = mockAnimate();
    try {
      const view = render(<FavoriteHeart favorited={false} phase="saving" />);
      const heart = heartOf(view.container);

      expect(heart).toHaveAttribute("data-jump", "out");
      expect(mock.played).toHaveLength(1);
      expect(mock.played[0].options).toMatchObject({
        duration: FAVORITE_JUMP_MS,
        easing: "linear",
        fill: "both",
      });
      expect(mock.played[0].frames).toEqual(favoriteJumpFrames(18));

      // The backend confirmed before the outward spring landed.
      view.rerender(<FavoriteHeart favorited phase="saved" />);
      expect(heart).toHaveAttribute("data-phase", "saved");
      expect(heart).toHaveAttribute("data-jump", "out");
      expect(mock.played).toHaveLength(1);

      act(() => mock.played[0].finish());
      expect(heart).toHaveAttribute("data-jump", "back");
      expect(mock.played).toHaveLength(2);
      expect(mock.played[1].options).toMatchObject({
        duration: FAVORITE_RETURN_MS,
        easing: "linear",
        fill: "both",
      });
      expect(mock.played[1].frames).toEqual(favoriteReturnFrames(18));
      expect(mock.played[0].cancel).toHaveBeenCalled();

      act(() => mock.played[1].finish());
      expect(heart).toHaveAttribute("data-jump", "none");
      expect(mock.played[1].cancel).toHaveBeenCalled();
    } finally {
      mock.restore();
    }
  });

  it("holds at the expanded frame while the backend is slow, then takes the path back", () => {
    const mock = mockAnimate();
    try {
      const view = render(<FavoriteHeart favorited={false} phase="saving" />);
      const heart = heartOf(view.container);
      expect(mock.played).toHaveLength(1);

      act(() => mock.played[0].finish());
      // The spring landed, but there is no result yet: stay parked at the hold frame.
      expect(heart).toHaveAttribute("data-jump", "out");
      expect(mock.played).toHaveLength(1);

      view.rerender(<FavoriteHeart favorited phase="saved" />);
      expect(heart).toHaveAttribute("data-jump", "back");
      expect(mock.played).toHaveLength(2);
    } finally {
      mock.restore();
    }
  });

  it("continues outward from the live pose when a new request interrupts the return", () => {
    const mock = mockAnimate();
    try {
      const view = render(<FavoriteHeart favorited={false} phase="saving" />);
      const heart = heartOf(view.container);
      act(() => mock.played[0].finish());

      view.rerender(<FavoriteHeart favorited phase="saved" />);
      expect(heart).toHaveAttribute("data-jump", "back");
      mock.played[1].currentTime = 100;
      const progress = favoriteReturnProgress(100);

      view.rerender(<FavoriteHeart favorited phase="removing" />);
      expect(heart).toHaveAttribute("data-jump", "out");
      expect(mock.played).toHaveLength(3);
      expect(mock.played[1].cancel).toHaveBeenCalled();
      expect(mock.played[2].frames).toEqual(favoriteJumpFrames(18, progress));
    } finally {
      mock.restore();
    }
  });

  it("skips the flight when motion is turned off", () => {
    const mock = mockAnimate();
    document.documentElement.dataset.motion = "off";
    try {
      const view = render(<FavoriteHeart favorited={false} phase="saving" />);
      const heart = heartOf(view.container);
      expect(heart).toHaveAttribute("data-jump", "none");
      expect(mock.played).toHaveLength(0);
    } finally {
      delete document.documentElement.dataset.motion;
      mock.restore();
    }
  });

  it("starts still again when the subject returns to rest", () => {
    const mock = mockAnimate();
    try {
      const view = render(<FavoriteHeart favorited={false} phase="saving" />);
      const heart = heartOf(view.container);
      expect(heart).toHaveAttribute("data-jump", "out");

      view.rerender(<FavoriteHeart favorited={false} phase="rest" />);
      expect(heart).toHaveAttribute("data-jump", "none");
      expect(mock.played[0].cancel).toHaveBeenCalled();
    } finally {
      mock.restore();
    }
  });
});
