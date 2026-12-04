import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import RoutesEditor from "./RoutesEditor.jsx";

const sections = [
  { id: "s_1", label: "Details" },
  { id: "s_2", label: "Wrap up" },
];

function setup(props = {}) {
  const onChange = vi.fn();
  const utils = render(
    <RoutesEditor
      options={["a", "b"]}
      routes={{}}
      sections={sections}
      canWrite
      onChange={onChange}
      {...props}
    />,
  );
  return { onChange, ...utils };
}

async function choose(optionLabel, name) {
  fireEvent.click(screen.getByRole("button", { name: new RegExp(`Where ${optionLabel} goes`) }));
  fireEvent.click(await screen.findByRole("option", { name }));
}

describe("RoutesEditor", () => {
  it("renders nothing without sections", () => {
    const { container } = setup({ sections: [] });
    expect(container).toBeEmptyDOMElement();
  });

  it("shows the title and a row per answer", () => {
    setup();
    expect(screen.getByText("Go to a section by answer")).toBeInTheDocument();
    expect(screen.getByText("a")).toBeInTheDocument();
    expect(screen.getByText("b")).toBeInTheDocument();
  });

  it("adds a route to a section", async () => {
    const { onChange } = setup();
    await choose("a", "Details");
    expect(onChange).toHaveBeenCalledWith({ a: "s_1" });
  });

  it("routes an answer to submit and keeps other routes", async () => {
    const { onChange } = setup({ routes: { a: "s_2" } });
    await choose("b", "Submit the form");
    expect(onChange).toHaveBeenCalledWith({ a: "s_2", b: "submit" });
  });

  it("sends null when the last route is cleared", async () => {
    const { onChange } = setup({ routes: { a: "s_1" } });
    await choose("a", "Next section as usual");
    expect(onChange).toHaveBeenCalledWith(null);
  });

  it("removes only the cleared key", async () => {
    const { onChange } = setup({ routes: { a: "s_1", b: "s_2" } });
    await choose("a", "Next section as usual");
    expect(onChange).toHaveBeenCalledWith({ b: "s_2" });
  });
});
