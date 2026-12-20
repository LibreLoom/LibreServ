import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import FavoriteHeart, { FAVORITE_HEART_PHASES } from "./FavoriteHeart.jsx";

function heartOf(container) {
  return container.querySelector('[data-slot="favorite-heart"]');
}

describe("FavoriteHeart", () => {
  it("rests still in the confirmed state", () => {
    const view = render(<FavoriteHeart favorited />);
    const heart = heartOf(view.container);

    expect(heart).not.toBeNull();
    expect(heart).toHaveAttribute("data-phase", "rest");
    expect(heart).toHaveAttribute("data-filled", "true");
    expect(heart).toHaveAttribute("aria-hidden", "true");
    expect(heart.querySelectorAll(".m-favorite-glyph")).toHaveLength(1);
    expect(heart.querySelectorAll(".m-favorite-swell")).toHaveLength(1);
    expect(heart.querySelectorAll(".m-favorite-beat")).toHaveLength(1);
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
