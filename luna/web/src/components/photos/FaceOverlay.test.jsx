import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import FaceOverlay from "./FaceOverlay.jsx";

describe("FaceOverlay", () => {
  it("renders nothing for an empty or invalid set", () => {
    const { container } = render(
      <FaceOverlay
        faces={[
          null,
          { id: "bad", x1: 0.5, y1: 0.5, x2: 0.2, y2: 0.8 },
          { id: "nan", x1: Number.NaN, y1: 0, x2: 0.2, y2: 0.2 },
        ]}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("places named and unnamed boxes and reports the face clicked", () => {
    const onSelect = vi.fn();
    const named = {
      id: "f1",
      box: { x1: 0.1, y1: 0.2, x2: 0.4, y2: 0.7 },
      person: { id: "p1", name: "Emma" },
    };
    const unnamed = { face_uid: "f2", x1: 0.5, y1: 0.1, x2: 0.9, y2: 0.5 };
    render(<FaceOverlay faces={[named, unnamed]} onSelect={onSelect} />);
    const emma = screen.getByRole("button", { name: "Emma, in this photo" });
    expect(parseFloat(emma.style.left)).toBeCloseTo(10, 5);
    expect(parseFloat(emma.style.top)).toBeCloseTo(20, 5);
    expect(parseFloat(emma.style.width)).toBeCloseTo(30, 5);
    expect(parseFloat(emma.style.height)).toBeCloseTo(50, 5);
    fireEvent.click(emma);
    expect(onSelect).toHaveBeenCalledWith(named);
    fireEvent.click(screen.getByRole("button", { name: "Name this face" }));
    expect(onSelect).toHaveBeenCalledWith(unnamed);
  });
});
