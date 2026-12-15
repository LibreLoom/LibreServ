import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import PageNotice from "./PageNotice";

describe("PageNotice", () => {
  it("renders children in a status container", () => {
    render(<PageNotice>Something went right</PageNotice>);
    expect(screen.getByRole("status")).toHaveTextContent("Something went right");
  });

  it("draws a server path string with PathTrail", () => {
    const { container } = render(
      <PageNotice variant="error">{"Open Settings -> About -> Advanced."}</PageNotice>,
    );
    expect(container.querySelector('[data-slot="path-trail"]')).toBeInTheDocument();
    expect(container.textContent).not.toContain("->");
  });

  it("spaces direct content blocks consistently", () => {
    render(
      <PageNotice variant="error">
        <p>Could not load your backups.</p>
        <button type="button">Try again</button>
      </PageNotice>,
    );
    expect(screen.getByRole("status")).toHaveClass("space-y-3");
  });

  it("is its own opaque surface with the status tint layered on top", () => {
    const { container } = render(<PageNotice variant="error">Error message</PageNotice>);
    const card = container.querySelector("[data-slot=page-notice]");
    expect(card.className).toContain("surface-primary");
    expect(card.className).toContain("from-error/20");
    expect(card.className).toContain("border-error/50");
    // Text keeps the surface's color: no status-colored text, no bg override.
    expect(card.className).not.toMatch(/\btext-error\b/);
    expect(card.className).not.toMatch(/\bbg-error\//);
  });

  it("uses the requested surface for every variant", () => {
    for (const variant of /** @type {const} */ (["error", "warning", "info"])) {
      const { container, unmount } = render(
        <PageNotice variant={variant} surface="secondary">On a card</PageNotice>,
      );
      expect(container.querySelector("[data-slot=page-notice]").className).toContain("surface-secondary");
      unmount();
    }
  });
});
