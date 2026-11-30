import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { AgreeInput, MatrixInput, RankingInput, ToggleInput } from "./ChoiceInputs.jsx";

// The contrast check installed by the test setup runs after every render, so
// rendering on the page surface is the contrast test.
function page(node) {
  return render(<div className="surface-primary p-4">{node}</div>);
}

const ranking = { id: "q1", type: "ranking", label: "Rank", config: { options: ["Red", "Green", "Blue"] } };
const matrix = {
  id: "q2",
  type: "matrix",
  label: "Rate",
  config: { rows: ["Food", "Service"], columns: ["Bad", "Good"] },
};

describe("AgreeInput", () => {
  it("reports the checkbox change", () => {
    const onChange = vi.fn();
    page(<AgreeInput question={{ id: "a", label: "I agree" }} value={false} onChange={onChange} id="a" />);
    fireEvent.click(screen.getByLabelText("I agree"));
    expect(onChange).toHaveBeenCalledWith(true);
  });
});

describe("ToggleInput", () => {
  it("shows On/Off and flips", () => {
    const onChange = vi.fn();
    page(<ToggleInput question={{ id: "t", label: "Subscribe" }} value={false} onChange={onChange} id="t" />);
    expect(screen.getByText("Off")).toBeTruthy();
    fireEvent.click(screen.getByRole("switch"));
    expect(onChange).toHaveBeenCalledWith(true);
  });
});

describe("RankingInput", () => {
  it("is unanswered until kept, then reports the order", () => {
    const onChange = vi.fn();
    page(<RankingInput question={ranking} value={undefined} onChange={onChange} id="r" />);
    expect(screen.getByText("Order these from first to last.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Keep this order" }));
    expect(onChange).toHaveBeenCalledWith(["Red", "Green", "Blue"]);
  });

  it("moves an option down and sends the full array", () => {
    const onChange = vi.fn();
    page(<RankingInput question={ranking} value={["Red", "Green", "Blue"]} onChange={onChange} id="r" />);
    expect(screen.queryByText("Keep this order")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Move Red down" }));
    expect(onChange).toHaveBeenCalledWith(["Green", "Red", "Blue"]);
  });

  it("moves an option up and disables the ends", () => {
    const onChange = vi.fn();
    page(<RankingInput question={ranking} value={["Red", "Green", "Blue"]} onChange={onChange} id="r" />);
    expect(screen.getByRole("button", { name: "Move Red up" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Move Blue down" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Move Blue up" }));
    expect(onChange).toHaveBeenCalledWith(["Red", "Blue", "Green"]);
  });
});

describe("MatrixInput", () => {
  it("labels each row as a radiogroup and reports a pick", () => {
    const onChange = vi.fn();
    page(<MatrixInput question={matrix} value={{}} onChange={onChange} id="m" />);
    expect(screen.getAllByRole("radiogroup")).toHaveLength(2);
    expect(screen.getByRole("radiogroup", { name: "Food" })).toBeTruthy();
    fireEvent.click(screen.getAllByRole("radio", { name: "Good" })[0]);
    expect(onChange).toHaveBeenCalledWith({ Food: "Good" });
  });

  it("keeps other rows' picks", () => {
    const onChange = vi.fn();
    page(<MatrixInput question={matrix} value={{ Food: "Bad" }} onChange={onChange} id="m" />);
    fireEvent.click(screen.getAllByRole("radio", { name: "Good" })[1]);
    expect(onChange).toHaveBeenCalledWith({ Food: "Bad", Service: "Good" });
  });
});
