import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { LayoutBlock, PageNav, PageProgress, SectionHeader } from "./ResponderBlocks.jsx";

function onPage(ui) {
  return render(<div className="surface-primary p-4">{ui}</div>);
}

describe("LayoutBlock", () => {
  it("renders text with whitespace preserved", () => {
    const { container } = onPage(<LayoutBlock block={{ type: "text", label: "a\nb" }} />);
    const p = container.querySelector('[data-layout-block="text"]');
    expect(p.textContent).toBe("a\nb");
    expect(p.className).toContain("whitespace-pre-wrap");
  });

  it("renders a heading", () => {
    onPage(<LayoutBlock block={{ type: "heading", label: "Part one" }} />);
    expect(screen.getByRole("heading", { level: 2, name: "Part one" })).toBeInTheDocument();
  });

  it("renders a divider", () => {
    const { container } = onPage(<LayoutBlock block={{ type: "divider" }} />);
    expect(container.querySelector("hr").className).toContain("border-accent");
  });

  it("renders an image through renderImage", () => {
    const renderImage = vi.fn((p) => <img src={`/x/${p}`} alt="Cake" />);
    onPage(<LayoutBlock block={{ type: "image", image: "p.png", imageAlt: "Cake" }} renderImage={renderImage} />);
    expect(renderImage).toHaveBeenCalledWith("p.png");
    expect(screen.getByAltText("Cake")).toBeInTheDocument();
  });

  it("renders a sandboxed video and skips bad links", () => {
    const { container, unmount } = onPage(
      <LayoutBlock block={{ type: "video", config: { url: "https://youtu.be/abcdefghijk" } }} />,
    );
    const frame = container.querySelector("iframe");
    expect(frame.getAttribute("src")).toContain("youtube-nocookie.com/embed/abcdefghijk");
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-same-origin allow-presentation");
    expect(frame.getAttribute("title")).toBeTruthy();
    unmount();
    const bad = onPage(<LayoutBlock block={{ type: "video", config: { url: "https://evil.example/x" } }} />);
    expect(bad.container.querySelector("iframe")).toBeNull();
  });
});

describe("SectionHeader", () => {
  it("shows title and description", () => {
    onPage(<SectionHeader title="About you" description="Tell us more." />);
    expect(screen.getByRole("heading", { name: "About you" })).toBeInTheDocument();
    expect(screen.getByText("Tell us more.")).toBeInTheDocument();
  });
});

describe("PageProgress", () => {
  it("shows the page count", () => {
    onPage(<PageProgress current={2} total={4} />);
    expect(screen.getByText("Page 2 of 4")).toBeInTheDocument();
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "2");
  });

  it("hides for a single page", () => {
    onPage(<PageProgress current={1} total={1} />);
    expect(screen.queryByText(/Page 1/)).toBeNull();
  });
});

describe("PageNav", () => {
  it("calls back and next", () => {
    const onBack = vi.fn();
    const onNext = vi.fn();
    onPage(<PageNav canBack onBack={onBack} onNext={onNext} />);
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(onBack).toHaveBeenCalled();
    expect(onNext).toHaveBeenCalled();
  });

  it("submits with default and custom text", () => {
    const onSubmit = vi.fn();
    const first = onPage(<PageNav isLast onSubmit={onSubmit} />);
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    first.unmount();
    onPage(<PageNav isLast submitText="Send answers" onSubmit={onSubmit} />);
    expect(screen.getByRole("button", { name: "Send answers" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
  });
});
