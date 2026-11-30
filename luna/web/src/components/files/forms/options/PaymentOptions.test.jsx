import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import PaymentOptions from "./PaymentOptions.jsx";

function setup(config = {}, props = {}) {
  const onPatch = vi.fn();
  render(
    <div className="surface-primary p-4">
      <PaymentOptions
        question={{ id: "q1", type: "payment", config }}
        canWrite
        keySaved
        isHttps
        onPatch={onPatch}
        {...props}
      />
    </div>,
  );
  return onPatch;
}

describe("PaymentOptions", () => {
  it("writes the amount mode", () => {
    const onPatch = setup({});
    fireEvent.click(screen.getByRole("radio", { name: "From a calculated value" }));
    expect(onPatch).toHaveBeenCalledWith({ config: { amountMode: "formula" } });
  });

  it("patches a fixed amount as whole minor units and clears it when empty", () => {
    const onPatch = setup({ amountMode: "fixed", amountMinor: 500, currency: "usd" });
    const input = screen.getByLabelText("Amount");
    expect(input).toHaveValue("5.00");
    fireEvent.change(input, { target: { value: "19.99" } });
    expect(onPatch).toHaveBeenCalledWith({ config: { amountMinor: 1999 } });
    fireEvent.change(input, { target: { value: "" } });
    expect(onPatch).toHaveBeenLastCalledWith({ config: { amountMinor: null } });
    expect(screen.queryByLabelText("Formula")).toBeNull();
  });

  it("never patches a float, a negative, zero or too many decimals", () => {
    const onPatch = setup({ amountMode: "fixed", currency: "usd" });
    const input = screen.getByLabelText("Amount");
    for (const bad of ["12.345", "-3", "0", "abc", "1e3"]) {
      fireEvent.change(input, { target: { value: bad } });
    }
    expect(onPatch).not.toHaveBeenCalled();
    expect(screen.getByText("Enter an amount like 12.50.")).toBeTruthy();
    fireEvent.change(input, { target: { value: "0" } });
    expect(screen.getByText("Enter an amount above zero.")).toBeTruthy();
  });

  it("takes whole yen only", () => {
    const onPatch = setup({ amountMode: "fixed", currency: "jpy" });
    const input = screen.getByLabelText("Amount");
    fireEvent.change(input, { target: { value: "12.5" } });
    expect(onPatch).not.toHaveBeenCalled();
    expect(screen.getByText("This currency has no cents. Enter a whole number.")).toBeTruthy();
    fireEvent.change(input, { target: { value: "500" } });
    expect(onPatch).toHaveBeenCalledWith({ config: { amountMinor: 500 } });
  });

  it("flags a stored amount that is not valid money", () => {
    setup({ amountMode: "fixed", currency: "usd", amountMinor: -4 });
    expect(screen.getByLabelText("Amount")).toHaveValue("");
    expect(screen.getByText("Enter an amount above zero.")).toBeTruthy();
  });

  it("keeps the typed amount when the currency changes if it survives, and clears it if not", () => {
    const onPatch = setup({ amountMode: "fixed", currency: "usd", amountMinor: 1250 });
    fireEvent.click(screen.getByRole("button", { name: /Currency/ }));
    fireEvent.click(screen.getByText("JPY"));
    expect(onPatch).toHaveBeenCalledWith({ config: { currency: "jpy", amountMinor: null } });
  });

  it("switching the amount type leaves the other type's value alone", () => {
    const onPatch = setup({ amountMode: "fixed", amountMinor: 500, amountFormula: "{q_a}" });
    fireEvent.click(screen.getByRole("radio", { name: "From a calculated value" }));
    expect(onPatch).toHaveBeenCalledWith({ config: { amountMode: "formula" } });
  });

  it("shows the formula input and its error in formula mode", () => {
    const onPatch = setup({ amountMode: "formula" }, { formulaError: "Unknown question in formula." });
    expect(screen.queryByLabelText("Amount")).toBeNull();
    fireEvent.change(screen.getByLabelText("Formula"), { target: { value: "{qty} * 2" } });
    expect(onPatch).toHaveBeenCalledWith({ config: { amountFormula: "{qty} * 2" } });
    expect(screen.getByText("Unknown question in formula.")).toBeTruthy();
  });

  it("writes a lowercase currency", () => {
    const onPatch = setup({ currency: "usd" });
    fireEvent.click(screen.getByRole("button", { name: /Currency/ }));
    fireEvent.click(screen.getByText("EUR"));
    expect(onPatch).toHaveBeenCalledWith({ config: { currency: "eur" } });
  });

  it("patches the publishable key", () => {
    const onPatch = setup({});
    fireEvent.change(screen.getByLabelText("Publishable key"), { target: { value: "pk_test_123" } });
    expect(onPatch).toHaveBeenCalledWith({ config: { publishableKey: "pk_test_123" } });
  });

  it("warns when the form is not opened over https", () => {
    setup({}, { isHttps: false });
    expect(screen.getByText("Payments only work when this form is opened over https.")).toBeTruthy();
    expect(screen.queryByText("Save your Stripe key in the form settings first.")).toBeNull();
  });

  it("warns when the Stripe key is not saved", () => {
    setup({}, { keySaved: false });
    expect(screen.getByText("Save your Stripe key in the form settings first.")).toBeTruthy();
    expect(screen.queryByText(/opened over https/)).toBeNull();
  });
});
