import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { DateAnswer, DateRangeAnswer, TimeAnswer } from "./WhenInputs.jsx";
import { todayLocal } from "./whenDate.js";

function onPage(node) {
  return <div className="surface-secondary p-4">{node}</div>;
}

describe("todayLocal", () => {
  it("returns YYYY-MM-DD", () => {
    expect(todayLocal()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe("DateAnswer", () => {
  it("emits the picked date", () => {
    const onChange = vi.fn();
    const { container } = render(
      onPage(<DateAnswer question={{ config: {} }} value="" onChange={onChange} />),
    );
    const input = container.querySelector("input");
    expect(input.type).toBe("date");
    fireEvent.change(input, { target: { value: "2026-05-01" } });
    expect(onChange).toHaveBeenCalledWith("2026-05-01");
  });

  it("uses datetime-local and emits date and time when includeTime", () => {
    const onChange = vi.fn();
    const { container } = render(
      onPage(
        <DateAnswer question={{ config: { includeTime: true } }} value="" onChange={onChange} />,
      ),
    );
    const input = container.querySelector("input");
    expect(input.type).toBe("datetime-local");
    fireEvent.change(input, { target: { value: "2026-05-01T09:30" } });
    expect(onChange).toHaveBeenCalledWith("2026-05-01T09:30");
  });

  it("sets min for noPast and max for noFuture", () => {
    const today = todayLocal();
    const { container, rerender } = render(
      onPage(<DateAnswer question={{ config: { noPast: true } }} value="" onChange={() => {}} />),
    );
    expect(container.querySelector("input").min).toBe(today);
    expect(container.querySelector("input").max).toBe("");
    rerender(
      onPage(<DateAnswer question={{ config: { noFuture: true } }} value="" onChange={() => {}} />),
    );
    expect(container.querySelector("input").max).toBe(today);
    expect(container.querySelector("input").min).toBe("");
  });

  it("has no window by default", () => {
    const { container } = render(
      onPage(<DateAnswer question={{ config: {} }} value="" onChange={() => {}} />),
    );
    expect(container.querySelector("input").hasAttribute("min")).toBe(false);
    expect(container.querySelector("input").hasAttribute("max")).toBe(false);
  });
});

describe("TimeAnswer", () => {
  it("emits HH:MM with a one minute step", () => {
    const onChange = vi.fn();
    const { container } = render(onPage(<TimeAnswer question={{}} value="" onChange={onChange} />));
    const input = container.querySelector("input");
    expect(input.type).toBe("time");
    expect(input.step).toBe("60");
    fireEvent.change(input, { target: { value: "14:05" } });
    expect(onChange).toHaveBeenCalledWith("14:05");
  });
});

describe("DateRangeAnswer", () => {
  it("emits an object when either end is set", () => {
    const onChange = vi.fn();
    render(
      onPage(<DateRangeAnswer question={{ config: {} }} value={undefined} onChange={onChange} />),
    );
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-05-01" } });
    expect(onChange).toHaveBeenLastCalledWith({ start: "2026-05-01", end: "" });
  });

  it("keeps the start when the end changes and limits the end to the start", () => {
    const onChange = vi.fn();
    render(
      onPage(
        <DateRangeAnswer
          question={{ config: {} }}
          value={{ start: "2026-05-01", end: "" }}
          onChange={onChange}
        />,
      ),
    );
    expect(/** @type {HTMLInputElement} */ (screen.getByLabelText("To")).min).toBe("2026-05-01");
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2026-05-04" } });
    expect(onChange).toHaveBeenLastCalledWith({ start: "2026-05-01", end: "2026-05-04" });
  });

  it("honors noPast and noFuture on both inputs", () => {
    const today = todayLocal();
    render(
      onPage(
        <DateRangeAnswer
          question={{ config: { noPast: true, noFuture: true } }}
          value={{}}
          onChange={() => {}}
        />,
      ),
    );
    expect(/** @type {HTMLInputElement} */ (screen.getByLabelText("From")).min).toBe(today);
    expect(/** @type {HTMLInputElement} */ (screen.getByLabelText("To")).max).toBe(today);
  });
});
