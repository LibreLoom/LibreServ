import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import FaceCrop, { FaceStack } from "./FaceCrop.jsx";

const cover = {
  thumb: "/api/v1/photos/thumb?drive_id=d1&path=a.jpg",
  x1: 0.2,
  y1: 0.25,
  x2: 0.4,
  y2: 0.5,
  width: 640,
  height: 480,
};

describe("FaceCrop", () => {
  it("renders a positioned crop for a valid face box", () => {
    const { container } = render(<FaceCrop cover={cover} size={64} alt="Emma" />);
    const img = screen.getByRole("img", { name: "Emma" });
    expect(img).toHaveAttribute("src", cover.thumb);
    expect(img.style.position).toBe("absolute");
    expect(img.style.width).toMatch(/%$/);
    expect(container.firstElementChild).toHaveClass("rounded-full");
  });

  it("falls back to a centered cover when dimensions are missing", () => {
    const { container } = render(
      <FaceCrop cover={{ ...cover, width: undefined, height: undefined }} size={40} />,
    );
    const img = container.querySelector("img");
    expect(img).toHaveClass("object-cover");
    expect(img.style.position).toBe("");
  });

  it("shows a quiet placeholder with no cover and after an image error", () => {
    render(<FaceCrop cover={null} size={48} />);
    expect(screen.queryByRole("img")).not.toBeInTheDocument();

    const { container } = render(<FaceCrop cover={cover} size={48} alt="Face" />);
    fireEvent.error(screen.getByRole("img", { name: "Face" }));
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(container.querySelector("img")).toBeNull();
  });

  it("draws a decorative stack for unnamed groups", () => {
    const { container } = render(<FaceStack cover={cover} size={64} />);
    const stack = container.firstElementChild;
    expect(stack).toHaveAttribute("aria-hidden", "true");
    expect(container.querySelectorAll("img")).toHaveLength(1);
  });
});
