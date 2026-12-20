import { act, fireEvent, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import FavoriteHeart, { FAVORITE_HEART_PHASES } from "./FavoriteHeart.jsx";

function heartOf(container) {
  return container.querySelector('[data-slot="favorite-heart"]');
}

function flightOf(container) {
  return container.querySelector(".m-favorite-flight");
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

describe("FavoriteHeart jump", () => {
  it("waits for the jump to finish before retracing the path when the backend answered early", () => {
    const view = render(<FavoriteHeart favorited={false} phase="saving" />);
    const heart = heartOf(view.container);
    const flight = flightOf(view.container);

    expect(heart).toHaveAttribute("data-jump", "out");

    // The backend confirmed before the outbound animation ended.
    view.rerender(<FavoriteHeart favorited phase="saved" />);
    expect(heart).toHaveAttribute("data-phase", "saved");
    expect(heart).toHaveAttribute("data-jump", "out");

    // Only once the jump lands does the return path start.
    fireEvent.animationEnd(flight);
    expect(heart).toHaveAttribute("data-jump", "back");

    fireEvent.animationEnd(flight);
    expect(heart).toHaveAttribute("data-jump", "none");
  });

  it("parks at the far end while the backend is slow, then takes the path back", () => {
    vi.useFakeTimers();
    try {
      const view = render(<FavoriteHeart favorited={false} phase="saving" />);
      const heart = heartOf(view.container);

      act(() => {
        vi.advanceTimersByTime(1000);
      });
      // The jump has finished, but there is no result yet: hold the far frame.
      expect(heart).toHaveAttribute("data-jump", "out");

      view.rerender(<FavoriteHeart favorited phase="saved" />);
      expect(heart).toHaveAttribute("data-jump", "back");
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts still again when the subject returns to rest", () => {
    const view = render(<FavoriteHeart favorited={false} phase="saving" />);
    const heart = heartOf(view.container);
    expect(heart).toHaveAttribute("data-jump", "out");

    view.rerender(<FavoriteHeart favorited={false} phase="rest" />);
    expect(heart).toHaveAttribute("data-jump", "none");
  });
});
