import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { RatingInput, ScaleInput, SliderInput } from "./ScaleInputs.jsx";

describe("RatingInput", () => {
  const q = { config: { max: 5 } };

  it("renders max stars with labels and selects on click", () => {
    const onChange = vi.fn();
    render(<RatingInput question={q} value="" onChange={onChange} />);
    expect(screen.getAllByRole("radio")).toHaveLength(5);
    fireEvent.click(screen.getByLabelText("3 of 5 stars"));
    expect(onChange).toHaveBeenCalledWith(3);
  });

  it("clears when the selected star is clicked again", () => {
    const onChange = vi.fn();
    render(<RatingInput question={q} value={3} onChange={onChange} />);
    expect(screen.getByLabelText("3 of 5 stars")).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByLabelText("3 of 5 stars"));
    expect(onChange).toHaveBeenCalledWith("");
  });

  it("changes with the arrow keys and stays in range", () => {
    const onChange = vi.fn();
    render(<RatingInput question={q} value={5} onChange={onChange} />);
    const star = screen.getByLabelText("5 of 5 stars");
    fireEvent.keyDown(star, { key: "ArrowLeft" });
    expect(onChange).toHaveBeenLastCalledWith(4);
    fireEvent.keyDown(star, { key: "ArrowRight" });
    expect(onChange).toHaveBeenLastCalledWith(5);
  });

  it("defaults to 5 stars", () => {
    render(<RatingInput question={{}} value="" onChange={() => {}} />);
    expect(screen.getAllByRole("radio")).toHaveLength(5);
  });
});

describe("ScaleInput", () => {
  const q = { config: { min: 1, max: 5, minLabel: "Bad", maxLabel: "Great" } };

  it("renders chips and end labels, and selects on click", () => {
    const onChange = vi.fn();
    render(<ScaleInput question={q} value={2} onChange={onChange} />);
    expect(screen.getAllByRole("radio")).toHaveLength(5);
    expect(screen.getByText("Bad")).toBeInTheDocument();
    expect(screen.getByText("Great")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "2" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("radio", { name: "4" }));
    expect(onChange).toHaveBeenCalledWith(4);
  });

  it("clears on re-click and moves with arrow keys", () => {
    const onChange = vi.fn();
    render(<ScaleInput question={q} value={2} onChange={onChange} />);
    fireEvent.click(screen.getByRole("radio", { name: "2" }));
    expect(onChange).toHaveBeenLastCalledWith("");
    fireEvent.keyDown(screen.getByRole("radio", { name: "2" }), { key: "ArrowRight" });
    expect(onChange).toHaveBeenLastCalledWith(3);
    fireEvent.keyDown(screen.getByRole("radio", { name: "2" }), { key: "ArrowLeft" });
    expect(onChange).toHaveBeenLastCalledWith(1);
  });
});

describe("SliderInput", () => {
  const q = { config: { min: 0, max: 10, step: 2 } };

  it("shows Not set and the end labels before it is touched", () => {
    render(<SliderInput question={q} value={undefined} onChange={() => {}} />);
    expect(screen.getByText("Not set")).toBeInTheDocument();
    expect(screen.getByText("0")).toBeInTheDocument();
    expect(screen.getByText("10")).toBeInTheDocument();
    expect(screen.queryByText("Clear")).not.toBeInTheDocument();
  });

  it("reports a number when moved", () => {
    const onChange = vi.fn();
    render(<SliderInput question={q} value={undefined} onChange={onChange} />);
    const input = screen.getByRole("slider");
    expect(input).toHaveAttribute("step", "2");
    fireEvent.change(input, { target: { value: "6" } });
    expect(onChange).toHaveBeenCalledWith(6);
  });

  it("shows the value and clears it", () => {
    const onChange = vi.fn();
    render(<SliderInput question={q} value={6} onChange={onChange} />);
    expect(screen.getByTestId("slider-value")).toHaveTextContent("6");
    fireEvent.click(screen.getByText("Clear"));
    expect(onChange).toHaveBeenCalledWith("");
  });
});
