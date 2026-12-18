import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import SegmentedControl from "./SegmentedControl.jsx";
import * as haptics from "../../utils/haptics.js";

describe("SegmentedControl", () => {
  let hapticSpy;

  beforeEach(() => {
    hapticSpy = vi.spyOn(haptics, "haptic").mockImplementation(() => {});
  });

  afterEach(() => {
    hapticSpy.mockRestore();
  });

  const OPTIONS = [
    { value: "library", label: "Library" },
    { value: "favorites", label: "Favorites" },
    { value: "places", label: "Places" },
    { value: "albums", label: "Albums" },
  ];

  it("enforces equal column widths with repeat(N, minmax(0, 1fr)) to keep indicator centered", () => {
    const { container } = render(
      <SegmentedControl options={OPTIONS} value="library" onChange={vi.fn()} />
    );

    const radiogroup = container.querySelector('[data-slot="segmented-control"]');
    expect(radiogroup).toHaveStyle({
      gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
    });

    const indicator = /** @type {HTMLElement} */ (
      container.querySelector('[data-slot="segmented-control-indicator"]')
    );
    // The indicator moves with the `translate` property, not `transform`, so
    // the browser can run it on the compositor. jsdom serializes the division
    // in the width calc as a multiplication by 0.25.
    expect(indicator.style.width).toBe("calc(0.25 * (100% - 6px))");
    expect(indicator.style.getPropertyValue("translate")).toBe("0% 0");
  });

  it("updates indicator translate when active segment changes", () => {
    const { container, rerender } = render(
      <SegmentedControl options={OPTIONS} value="favorites" onChange={vi.fn()} />
    );

    let indicator = /** @type {HTMLElement} */ (
      container.querySelector('[data-slot="segmented-control-indicator"]')
    );
    expect(indicator.style.getPropertyValue("translate")).toBe("100% 0");

    rerender(
      <SegmentedControl options={OPTIONS} value="places" onChange={vi.fn()} />
    );
    indicator = /** @type {HTMLElement} */ (
      container.querySelector('[data-slot="segmented-control-indicator"]')
    );
    expect(indicator.style.getPropertyValue("translate")).toBe("200% 0");
  });

  it("emits selection haptic and calls onChange when selecting an option", () => {
    const onChange = vi.fn();
    render(<SegmentedControl options={OPTIONS} value="library" onChange={onChange} />);

    const placesBtn = screen.getByRole("radio", { name: "Places" });
    fireEvent.click(placesBtn);

    expect(hapticSpy).toHaveBeenCalledWith("selection");
    expect(onChange).toHaveBeenCalledWith("places");
  });

  it("emits error haptic and calls onDisabledClick when disabled option is clicked", () => {
    const onChange = vi.fn();
    const onDisabledClick = vi.fn();
    const optionsWithDisabled = [
      { value: "a", label: "A" },
      { value: "b", label: "B", disabled: true },
    ];
    render(
      <SegmentedControl
        options={optionsWithDisabled}
        value="a"
        onChange={onChange}
        onDisabledClick={onDisabledClick}
      />
    );

    const disabledBtn = screen.getByRole("radio", { name: "B" });
    fireEvent.click(disabledBtn);

    expect(hapticSpy).toHaveBeenCalledWith("error");
    expect(onDisabledClick).toHaveBeenCalledWith("b");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("applies min-w-0 and truncate to buttons and labels", () => {
    render(<SegmentedControl options={OPTIONS} value="library" onChange={vi.fn()} />);

    const btn = screen.getByRole("radio", { name: "Favorites" });
    expect(btn).toHaveClass("min-w-0");

    const label = btn.querySelector("span");
    expect(label).toHaveClass("truncate", "text-center", "w-full");
  });

  it("sizes fit segments to their labels and measures the selected one", () => {
    const { container, rerender } = render(
      <SegmentedControl layout="fit" options={OPTIONS} value="library" onChange={vi.fn()} />
    );

    const track = /** @type {HTMLElement} */ (
      container.querySelector('[data-slot="segmented-control"]')
    );
    expect(track).toHaveClass("inline-flex");
    expect(track.style.gridTemplateColumns).toBe("");
    for (const button of screen.getAllByRole("radio")) expect(button).toHaveClass("shrink-0");

    // jsdom has no layout: give every button a size, then change the selection
    // so the layout effect measures the segment that is picked now.
    for (const button of screen.getAllByRole("radio")) {
      Object.defineProperty(button, "offsetLeft", { configurable: true, value: 100 });
      Object.defineProperty(button, "offsetWidth", { configurable: true, value: 76 });
    }
    rerender(<SegmentedControl layout="fit" options={OPTIONS} value="favorites" onChange={vi.fn()} />);

    const indicator = /** @type {HTMLElement} */ (
      container.querySelector('[data-slot="segmented-control-indicator"]')
    );
    expect(indicator).toHaveClass("m-indicator-fit");
    expect(indicator.style.left).toBe("100px");
    expect(indicator.style.width).toBe("76px");
  });

  it("moves the selection with the arrow keys", () => {
    const onChange = vi.fn();
    render(<SegmentedControl options={OPTIONS} value="places" onChange={onChange} />);
    const library = screen.getByRole("radio", { name: "Library" });

    fireEvent.keyDown(library, { key: "ArrowRight" });
    expect(onChange).toHaveBeenLastCalledWith("favorites");
    expect(screen.getByRole("radio", { name: "Favorites" })).toHaveFocus();

    fireEvent.keyDown(library, { key: "ArrowLeft" });
    expect(onChange).toHaveBeenLastCalledWith("albums");

    fireEvent.keyDown(library, { key: "End" });
    expect(onChange).toHaveBeenLastCalledWith("albums");

    fireEvent.keyDown(library, { key: "Home" });
    expect(onChange).toHaveBeenLastCalledWith("library");
  });
});
