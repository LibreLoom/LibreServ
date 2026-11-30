import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import SectionCard from "./SectionCard.jsx";

const SECTION = { id: "s_1", label: "About you", help: "Tell us a bit.", afterSection: "continue" };
const OTHERS = [
  { id: "s_1", label: "About you" },
  { id: "s_2", label: "Payment" },
  { id: "s_3", label: "" },
];

function setup(props = {}) {
  const onPatch = vi.fn();
  const onRemove = vi.fn();
  render(
    <SectionCard
      section={SECTION}
      pageNumber={2}
      sections={OTHERS}
      canWrite
      onPatch={onPatch}
      onRemove={onRemove}
      {...props}
    />,
  );
  return { onPatch, onRemove };
}

describe("SectionCard", () => {
  it("shows the page number, title and description when editable", () => {
    setup();
    expect(screen.getByText("Page 2")).toBeInTheDocument();
    expect(screen.getByLabelText("Section title")).toHaveValue("About you");
    expect(screen.getByLabelText("Section description")).toHaveValue("Tell us a bit.");
    expect(screen.getByText("Remove section")).toBeInTheDocument();
  });

  it("patches the title and description", () => {
    const { onPatch } = setup();
    fireEvent.change(screen.getByLabelText("Section title"), { target: { value: "Contact" } });
    expect(onPatch).toHaveBeenCalledWith({ label: "Contact" });
    fireEvent.change(screen.getByLabelText("Section description"), { target: { value: "Hi" } });
    expect(onPatch).toHaveBeenCalledWith({ help: "Hi" });
  });

  it("lists routing options and patches afterSection", () => {
    const { onPatch } = setup();
    fireEvent.click(screen.getByRole("button", { name: /Continue to the next section/ }));
    expect(screen.getByText("Submit the form")).toBeInTheDocument();
    expect(screen.getByText("Go to Untitled section")).toBeInTheDocument();
    expect(screen.queryByText("Go to About you")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("Go to Payment"));
    expect(onPatch).toHaveBeenCalledWith({ afterSection: "s_2" });
  });

  it("calls onRemove", () => {
    const { onRemove } = setup();
    fireEvent.click(screen.getByText("Remove section"));
    expect(onRemove).toHaveBeenCalledTimes(1);
  });

  it("is read-only without write access", () => {
    setup({ canWrite: false, section: { ...SECTION, afterSection: "submit" } });
    expect(screen.getByLabelText("Section title")).toBeDisabled();
    expect(screen.getByLabelText("Section description")).toBeDisabled();
    expect(screen.getByText("Submit the form")).toBeInTheDocument();
    expect(screen.queryByText("Remove section")).not.toBeInTheDocument();
  });
});
