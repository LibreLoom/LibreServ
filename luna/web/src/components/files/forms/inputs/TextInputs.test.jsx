import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { LongTextAnswer, TextAnswer } from "./TextInputs.jsx";

// The shared test setup runs the contrast check after every test, so each
// render below is also checked for text that matches its backdrop.

describe("TextAnswer", () => {
  it("passes typed text to onChange and uses the placeholder", () => {
    const onChange = vi.fn();
    render(<TextAnswer id="a" question={{ type: "short_text", config: { placeholder: "Your name" } }} value="" onChange={onChange} />);
    fireEvent.change(screen.getByPlaceholderText("Your name"), { target: { value: "Ada" } });
    expect(onChange).toHaveBeenCalledWith("Ada");
  });

  it("uses the right input type for phone, url and email", () => {
    for (const [type, attr] of [["phone", "tel"], ["url", "url"], ["email", "email"]]) {
      const { container, unmount } = render(<TextAnswer question={{ type, config: {} }} value="" onChange={() => {}} />);
      expect(container.querySelector("input")).toHaveAttribute("type", attr);
      unmount();
    }
  });

  it("applies the mask to typed text", () => {
    const onChange = vi.fn();
    render(<TextAnswer question={{ type: "short_text", config: { mask: "(999) 999-9999" } }} value="" onChange={onChange} />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "5551234567" } });
    expect(onChange).toHaveBeenCalledWith("(555) 123-4567");
  });

  it("shows a live counter", () => {
    render(<TextAnswer question={{ type: "short_text", config: { maxLength: 80 } }} value="hello world!" onChange={() => {}} />);
    expect(screen.getByText("12 / 80")).toBeInTheDocument();
  });

  it("toggles password visibility", () => {
    const { container } = render(<TextAnswer question={{ type: "password", config: {} }} value="pw" onChange={() => {}} />);
    expect(container.querySelector("input")).toHaveAttribute("type", "password");
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(container.querySelector("input")).toHaveAttribute("type", "text");
    expect(screen.getByRole("button", { name: "Hide" })).toBeInTheDocument();
  });

  it("renders a textarea when multiline", () => {
    const { container } = render(<TextAnswer question={{ type: "short_text", config: { multiline: true } }} value="" onChange={() => {}} />);
    expect(container.querySelector("textarea")).not.toBeNull();
  });

  it("shows an error and disables", () => {
    render(<TextAnswer question={{ type: "short_text", config: {} }} value="" onChange={() => {}} disabled error="Fill this in." />);
    expect(screen.getByText("Fill this in.")).toBeInTheDocument();
    expect(screen.getByRole("textbox")).toBeDisabled();
  });
});

describe("LongTextAnswer", () => {
  it("passes typed text to onChange", () => {
    const onChange = vi.fn();
    render(<LongTextAnswer question={{ config: {} }} value="" onChange={onChange} />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "line one\nline two" } });
    expect(onChange).toHaveBeenCalledWith("line one\nline two");
  });

  it("shows the counter and placeholder", () => {
    render(<LongTextAnswer question={{ config: { maxLength: 200, placeholder: "Tell us more" } }} value="abc" onChange={() => {}} />);
    expect(screen.getByText("3 / 200")).toBeInTheDocument();
    expect(screen.getByPlaceholderText("Tell us more")).toBeInTheDocument();
  });
});
