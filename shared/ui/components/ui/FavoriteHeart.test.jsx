import { act, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import FavoriteHeart, { FAVORITE_HEART_PHASES } from "./FavoriteHeart.jsx";
import {
  FAVORITE_SLOW_MS,
  favoritePendingTransform,
  favoriteReturnProgress,
  favoriteReturnStart,
} from "../../motion/favoriteFlight.js";

function heartOf(container) {
  return container.querySelector('[data-slot="favorite-heart"]');
}

function flightOf(container) {
  return container.querySelector(".m-favorite-flight");
}

function mockClock() {
  let now = 0;
  let nextId = 0;
  const frames = new Map();
  vi.stubGlobal("requestAnimationFrame", vi.fn((cb) => {
    nextId += 1;
    frames.set(nextId, cb);
    return nextId;
  }));
  vi.stubGlobal("cancelAnimationFrame", vi.fn((handle) => {
    frames.delete(handle);
  }));
  const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => now);
  return {
    get now() {
      return now;
    },
    /** Run `count` animation frames, each advancing the clock by `stepMs`. */
    advance(count, stepMs = 10) {
      for (let i = 0; i < count; i += 1) {
        now += stepMs;
        const due = [...frames.entries()];
        frames.clear();
        for (const [, cb] of due) cb(now);
      }
    },
    restore() {
      nowSpy.mockRestore();
      vi.unstubAllGlobals();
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
    expect(heart).toHaveAttribute("data-loading", "false");
    expect(heart).toHaveAttribute("aria-hidden", "true");
    expect(heart.querySelectorAll(".m-favorite-flight")).toHaveLength(1);
    expect(heart.querySelectorAll("svg")).toHaveLength(2);
    expect(heart.querySelector(".m-favorite-fill")).not.toBeNull();
  });

  it("shows an unfilled rest heart when no favorite is confirmed", () => {
    const view = render(<FavoriteHeart />);
    expect(heartOf(view.container)).toHaveAttribute("data-filled", "false");
  });

  it("fills optimistically while the backend is still checking", () => {
    const view = render(<FavoriteHeart favorited={false} phase="saving" />);
    expect(heartOf(view.container)).toHaveAttribute("data-phase", "saving");
    expect(heartOf(view.container)).toHaveAttribute("data-filled", "true");
  });

  it("empties optimistically while an unfavorite is still checking", () => {
    const view = render(<FavoriteHeart favorited phase="removing" />);
    expect(heartOf(view.container)).toHaveAttribute("data-phase", "removing");
    expect(heartOf(view.container)).toHaveAttribute("data-filled", "false");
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
  it("hangs in continuous motion while pending, then reverses from the live pose", () => {
    const clock = mockClock();
    try {
      const view = render(<FavoriteHeart favorited={false} phase="saving" />);
      const heart = heartOf(view.container);
      const flight = flightOf(view.container);

      expect(heart).toHaveAttribute("data-jump", "out");
      expect(flight.style.transform).toBe("translate(0px, 0px) rotate(0deg) scale(1, 1)");

      act(() => clock.advance(90)); // 900ms: spring has settled into the hang
      const hangA = flight.style.transform;
      expect(heart).toHaveAttribute("data-jump", "out");
      expect(heart).toHaveAttribute("data-loading", "false");

      act(() => clock.advance(5)); // 950ms: still hanging, still moving
      const hangB = flight.style.transform;
      expect(hangB).not.toBe(hangA);
      expect(hangB).not.toBe("translate(0px, 0px) rotate(0deg) scale(1, 1)");

      // The backend answers before the slow timeout: reverse immediately.
      view.rerender(<FavoriteHeart favorited phase="saved" />);
      expect(heart).toHaveAttribute("data-phase", "saved");
      expect(heart).toHaveAttribute("data-jump", "back");

      act(() => clock.advance(70));
      expect(heart).toHaveAttribute("data-jump", "none");
      expect(heart).toHaveAttribute("data-loading", "false");
      expect(flight.style.transform).toBe("");
    } finally {
      clock.restore();
    }
  });

  it("returns to its spot on a slow request and asks for the spinner beside it", () => {
    const clock = mockClock();
    const onSlowChange = vi.fn();
    try {
      const view = render(
        <FavoriteHeart favorited={false} phase="saving" onSlowChange={onSlowChange} />,
      );
      const heart = heartOf(view.container);
      const flight = flightOf(view.container);
      onSlowChange.mockClear();

      act(() => clock.advance(100)); // 1000ms: slow threshold starts the return
      expect(heart).toHaveAttribute("data-jump", "back");
      expect(heart).toHaveAttribute("data-loading", "false");
      expect(onSlowChange).not.toHaveBeenCalledWith(true);

      act(() => clock.advance(65)); // return lands ~1650ms
      expect(heart).toHaveAttribute("data-jump", "none");
      expect(heart).toHaveAttribute("data-loading", "true");
      expect(flight.style.transform).toBe("");
      expect(onSlowChange).toHaveBeenLastCalledWith(true);

      // It stays beside the resting heart until the backend answers.
      act(() => clock.advance(10));
      expect(heart).toHaveAttribute("data-loading", "true");

      view.rerender(
        <FavoriteHeart favorited phase="saved" onSlowChange={onSlowChange} />,
      );
      expect(heart).toHaveAttribute("data-phase", "saved");
      expect(heart).toHaveAttribute("data-loading", "false");
      expect(heart).toHaveAttribute("data-jump", "none");
      expect(onSlowChange).toHaveBeenLastCalledWith(false);
    } finally {
      clock.restore();
    }
  });

  it("does not flash the spinner when the answer arrives during the timeout return", () => {
    const clock = mockClock();
    const onSlowChange = vi.fn();
    try {
      const view = render(
        <FavoriteHeart favorited={false} phase="saving" onSlowChange={onSlowChange} />,
      );
      const heart = heartOf(view.container);
      onSlowChange.mockClear();

      act(() => clock.advance(100)); // 1000ms: timeout return begins
      expect(heart).toHaveAttribute("data-jump", "back");

      act(() => clock.advance(20)); // 1200ms: still returning
      view.rerender(<FavoriteHeart favorited phase="saved" onSlowChange={onSlowChange} />);
      expect(heart).toHaveAttribute("data-phase", "saved");

      act(() => clock.advance(50));
      expect(heart).toHaveAttribute("data-jump", "none");
      expect(heart).toHaveAttribute("data-loading", "false");
      expect(onSlowChange).not.toHaveBeenCalledWith(true);
    } finally {
      clock.restore();
    }
  });

  it("resumes outward from the live return pose when a retry interrupts it", () => {
    const clock = mockClock();
    try {
      const view = render(<FavoriteHeart favorited={false} phase="saving" />);
      const heart = heartOf(view.container);
      const flight = flightOf(view.container);

      act(() => clock.advance(30)); // 300ms
      view.rerender(<FavoriteHeart favorited phase="saved" />);
      expect(heart).toHaveAttribute("data-jump", "back");

      act(() => clock.advance(5)); // 50ms into the return
      view.rerender(<FavoriteHeart favorited={false} phase="save-rejected" />);
      expect(heart).toHaveAttribute("data-jump", "back");

      const expectedProgress = favoriteReturnProgress(favoriteReturnStart(300, 18), 50);
      view.rerender(<FavoriteHeart favorited={false} phase="saving" />);
      expect(heart).toHaveAttribute("data-jump", "out");
      expect(flight.style.transform).toBe(favoritePendingTransform(0, 18, expectedProgress));
    } finally {
      clock.restore();
    }
  });

  it("leaves an unfavorite in place to fade and still arms the slow spinner", () => {
    vi.useFakeTimers();
    try {
      const onSlowChange = vi.fn();
      const view = render(
        <FavoriteHeart favorited phase="removing" onSlowChange={onSlowChange} />,
      );
      const heart = heartOf(view.container);
      const flight = flightOf(view.container);
      onSlowChange.mockClear();

      expect(heart).toHaveAttribute("data-filled", "false");
      expect(heart).toHaveAttribute("data-jump", "none");
      expect(flight.style.transform).toBe("");

      act(() => vi.advanceTimersByTime(FAVORITE_SLOW_MS - 1));
      expect(heart).toHaveAttribute("data-loading", "false");
      expect(onSlowChange).not.toHaveBeenCalledWith(true);

      act(() => vi.advanceTimersByTime(1));
      expect(heart).toHaveAttribute("data-loading", "true");
      expect(onSlowChange).toHaveBeenLastCalledWith(true);
      // Still no flight: the heart never left its spot.
      expect(heart).toHaveAttribute("data-jump", "none");
      expect(flight.style.transform).toBe("");

      view.rerender(
        <FavoriteHeart favorited={false} phase="removed" onSlowChange={onSlowChange} />,
      );
      expect(heart).toHaveAttribute("data-filled", "false");
      expect(heart).toHaveAttribute("data-loading", "false");
      expect(onSlowChange).toHaveBeenLastCalledWith(false);
      expect(flight.style.transform).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips the flight when motion is off but still arms the slow spinner", () => {
    vi.useFakeTimers();
    document.documentElement.dataset.motion = "off";
    try {
      const onSlowChange = vi.fn();
      const view = render(
        <FavoriteHeart favorited={false} phase="saving" onSlowChange={onSlowChange} />,
      );
      const heart = heartOf(view.container);
      const flight = flightOf(view.container);
      onSlowChange.mockClear();

      expect(heart).toHaveAttribute("data-jump", "none");
      expect(heart).toHaveAttribute("data-loading", "false");
      expect(flight.style.transform).toBe("");

      act(() => vi.advanceTimersByTime(FAVORITE_SLOW_MS - 1));
      expect(heart).toHaveAttribute("data-loading", "false");
      act(() => vi.advanceTimersByTime(1));
      expect(heart).toHaveAttribute("data-loading", "true");
      expect(onSlowChange).toHaveBeenLastCalledWith(true);

      view.rerender(
        <FavoriteHeart favorited phase="saved" onSlowChange={onSlowChange} />,
      );
      expect(heart).toHaveAttribute("data-loading", "false");
      expect(onSlowChange).toHaveBeenLastCalledWith(false);
    } finally {
      delete document.documentElement.dataset.motion;
      vi.useRealTimers();
    }
  });

  it("starts still again when the subject returns to rest", () => {
    const clock = mockClock();
    try {
      const view = render(<FavoriteHeart favorited={false} phase="saving" />);
      const heart = heartOf(view.container);
      const flight = flightOf(view.container);

      act(() => clock.advance(20));
      expect(flight.style.transform).not.toBe("");

      view.rerender(<FavoriteHeart favorited={false} phase="rest" />);
      expect(heart).toHaveAttribute("data-jump", "none");
      expect(heart).toHaveAttribute("data-loading", "false");
      expect(flight.style.transform).toBe("");
    } finally {
      clock.restore();
    }
  });
});
