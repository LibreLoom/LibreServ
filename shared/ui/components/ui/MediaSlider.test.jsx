import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import MediaSlider from "./MediaSlider.jsx";

function renderSlider() {
  const onChange = vi.fn();
  const onDrag = vi.fn();
  render(
    <div className="surface-secondary">
      <MediaSlider
        label="Seek video"
        slot="video-scrubber"
        max={100}
        value={95}
        step={5}
        valueText="1:35 of 1:40"
        onChange={onChange}
        onDrag={onDrag}
        formatPreview={(time) => `${time}s`}
      />
    </div>,
  );
  const slider = screen.getByRole("slider", { name: "Seek video" });
  vi.spyOn(slider, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 0, 200, 32));
  return { slider, onChange, onDrag };
}

describe("MediaSlider", () => {
  it("previews without seeking and stops dragging on cancellation", () => {
    const { slider, onChange, onDrag } = renderSlider();
    fireEvent.pointerMove(slider, { pointerId: 1, clientX: 110 });
    expect(screen.getByText("50s")).toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.pointerDown(slider, { pointerId: 1, button: 0, clientX: 110 });
    expect(onChange).toHaveBeenCalledWith(50);
    fireEvent.pointerMove(slider, { pointerId: 2, clientX: 10 });
    expect(onChange).toHaveBeenCalledTimes(1);
    fireEvent.pointerCancel(slider, { pointerId: 1 });
    expect(onDrag).toHaveBeenLastCalledWith(null);
    expect(screen.queryByText("50s")).toBeNull();
    fireEvent.pointerMove(slider, { pointerId: 1, clientX: 90 });
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("clamps keyboard changes and exposes the formatted value", () => {
    const { slider, onChange } = renderSlider();
    expect(slider).toHaveAttribute("aria-valuetext", "1:35 of 1:40");
    fireEvent.keyDown(slider, { key: "PageUp" });
    expect(onChange).toHaveBeenLastCalledWith(100);
    fireEvent.keyDown(slider, { key: "ArrowDown" });
    expect(onChange).toHaveBeenLastCalledWith(90);
  });
});
