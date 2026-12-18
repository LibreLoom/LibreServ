import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import MarkdownPreview from "./MarkdownPreview.jsx";

vi.mock("mermaid", () => ({
  default: {
    initialize: vi.fn(),
    render: vi.fn().mockResolvedValue({ svg: '<svg data-testid="mermaid-svg"></svg>' }),
  },
}));

describe("MarkdownPreview", () => {
  it("renders a mermaid fence as a diagram instead of code", async () => {
    render(
      <MarkdownPreview
        name="notes.md"
        text={"```mermaid\nflowchart TD\n  A --> B\n```"}
      />,
    );

    expect(await screen.findByTestId("mermaid-svg")).toBeInTheDocument();
    expect(screen.queryByText(/flowchart TD/)).not.toBeInTheDocument();
  });

  it("keeps other fences as code blocks", () => {
    render(<MarkdownPreview name="notes.md" text={"```js\nconst a = 1;\n```"} />);

    expect(screen.getByText("const a = 1;")).toBeInTheDocument();
    expect(document.querySelector('[data-slot="mermaid-diagram"]')).not.toBeInTheDocument();
  });

  it("still renders inline code", () => {
    render(<MarkdownPreview name="notes.md" text={"Run `npm` from here."} />);

    expect(screen.getByText("npm")).toBeInTheDocument();
  });

  it("keeps adjacent emphasis lines on separate lines", () => {
    const { container } = render(
      <MarkdownPreview name="notes.md" text={"*hi*\n*hi*"} />,
    );

    expect(container.querySelectorAll("em")).toHaveLength(2);
    expect(container.querySelector("p br")).toBeInTheDocument();
  });
});
