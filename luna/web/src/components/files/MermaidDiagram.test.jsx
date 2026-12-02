import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import MermaidDiagram from "./MermaidDiagram.jsx";

const mermaid = vi.hoisted(() => ({
  initialize: vi.fn(),
  render: vi.fn(),
}));

vi.mock("mermaid", () => ({ default: mermaid }));

describe("MermaidDiagram", () => {
  beforeEach(() => {
    mermaid.initialize.mockClear();
    mermaid.render.mockReset();
    mermaid.render.mockResolvedValue({ svg: '<svg data-testid="mermaid-svg"></svg>' });
  });

  afterEach(() => {
    document.documentElement.classList.remove("dark");
  });

  it("renders the diagram with Mermaid's strict security mode", async () => {
    render(<MermaidDiagram chart={"flowchart TD\n  A --> B"} />);

    expect(await screen.findByTestId("mermaid-svg")).toBeInTheDocument();
    expect(mermaid.initialize).toHaveBeenCalledWith(
      expect.objectContaining({
        startOnLoad: false,
        securityLevel: "strict",
        theme: "base",
      }),
    );
    expect(screen.getByRole("img", { name: "Flowchart" })).toBeInTheDocument();
  });

  it("shows the source and a notice when the diagram cannot be parsed", async () => {
    mermaid.render.mockRejectedValueOnce(new Error("Parse error"));

    render(<MermaidDiagram chart={"flowchart TD\n  A -->"} />);

    expect(await screen.findByText("This diagram could not be shown.")).toBeInTheDocument();
    expect(screen.getByText(/flowchart TD/)).toBeInTheDocument();
  });

  it("re-renders when the app theme flips", async () => {
    // The SVG cache outlives a test, so this one needs a diagram no other test draws.
    render(<MermaidDiagram chart={"flowchart TD\n  T1 --> T2"} />);
    await screen.findByTestId("mermaid-svg");
    expect(mermaid.render).toHaveBeenCalledTimes(1);

    document.documentElement.classList.add("dark");

    await waitFor(() => expect(mermaid.render).toHaveBeenCalledTimes(2));
  });

  it("shows a loading state until the diagram is ready", async () => {
    /** @type {(value: { svg: string }) => void} */
    let release;
    mermaid.render.mockImplementationOnce(
      () => new Promise((resolve) => {
        release = resolve;
      }),
    );

    render(<MermaidDiagram chart={"flowchart TD\n  C --> D"} />);

    expect(screen.getByRole("status")).toHaveTextContent("Drawing diagram…");
    await waitFor(() => expect(release).toBeTypeOf("function"));
    release({ svg: '<svg data-testid="mermaid-svg"></svg>' });
    expect(await screen.findByTestId("mermaid-svg")).toBeInTheDocument();
  });
});
