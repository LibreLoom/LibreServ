import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import HeaderCard from "@libreloom/ui/components/cards/HeaderCard.jsx";

describe("Card", () => {
  it("fades in quickly only when it is late content", () => {
    const { container } = render(<Card late>body</Card>);
    expect(container.querySelector("[data-slot=card]").className).toMatch(/\bm-late\b/);
  });

  it("resizes with its content immediately by default", () => {
    const { container } = render(
      <Card className="mt-10 mb-4">body</Card>,
    );
    expect(container.querySelector("[data-slot=card-clip]")).toBeNull();
    const card = container.querySelector("[data-slot=card]");
    expect(card.className).toMatch(/mt-10/);
    expect(card.className).toMatch(/mb-4/);
    expect(card.className).toMatch(/rounded-large-element/);
    expect(card.className).toMatch(/surface-secondary/);
    expect(card.className).not.toMatch(/m-late/);
  });

  it("puts layout className on the overflow clip when height animation is opted in", () => {
    const { container } = render(
      <Card noHeightAnim={false} className="mt-10 mb-4">body</Card>,
    );
    const clip = container.querySelector("[data-slot=card-clip]");
    const fill = container.querySelector("[data-slot=card]");
    expect(clip).toBeTruthy();
    expect(clip.className).toMatch(/mt-10/);
    expect(clip.className).toMatch(/mb-4/);
    expect(clip.className).toMatch(/overflow-hidden/);
    expect(clip.className).toMatch(/rounded-large-element/);
    // First paint is still: a card only fades in when it is `late`.
    expect(clip.className).not.toMatch(/m-late/);
    // Surface paint stays on the clip so height resize never flashes square
    // corners through a transparent wrapper.
    expect(clip.className).toMatch(/surface-secondary/);
    expect(fill.className).not.toMatch(/rounded-large-element/);
    expect(fill.className).not.toMatch(/m-late/);
    expect(fill.className).not.toMatch(/mt-10/);
  });
});

describe("HeaderCard", () => {
  it("stays a pill header after Card clip/radius split", () => {
    const { container } = render(<HeaderCard title="Drives" />);
    const clip = container.querySelector("[data-slot=card-clip]");
    expect(clip.className).toMatch(/rounded-pill/);
    expect(clip.className).not.toMatch(/rounded-large-element/);
  });

  it("wraps the title-only header in the combined slot", () => {
    const { container } = render(<HeaderCard title="Drives" />);
    expect(container.querySelector("[data-slot=header-card-combined]")).toBeTruthy();
  });
});
