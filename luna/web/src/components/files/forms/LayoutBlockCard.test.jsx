import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import LayoutBlockCard, { WidthToggle, videoEmbedUrl } from "./LayoutBlockCard.jsx";

function setup(block, extra = {}) {
  const props = {
    onPatch: vi.fn(),
    onPickImage: vi.fn(),
    onRemove: vi.fn(),
    renderImage: (p) => <img src={`/x/${p}`} alt="" />,
    canWrite: true,
    ...extra,
  };
  render(
    <div className="surface-secondary p-4">
      <LayoutBlockCard block={{ id: "b1", ...block }} {...props} />
    </div>
  );
  return props;
}

describe("LayoutBlockCard", () => {
  it("edits text", () => {
    const p = setup({ type: "text", label: "Hi" });
    fireEvent.change(screen.getByLabelText("Text"), { target: { value: "Hello" } });
    expect(p.onPatch).toHaveBeenCalledWith({ label: "Hello" });
  });

  it("edits a heading", () => {
    const p = setup({ type: "heading", label: "A" });
    fireEvent.change(screen.getByLabelText("Heading"), { target: { value: "B" } });
    expect(p.onPatch).toHaveBeenCalledWith({ label: "B" });
  });

  it("shows the divider line", () => {
    setup({ type: "divider" });
    expect(screen.getByText("A line between parts of the form.")).toBeTruthy();
  });

  it("handles image actions", () => {
    const p = setup({ type: "image", image: "a.png", imageAlt: "" });
    fireEvent.click(screen.getByRole("button", { name: /Choose picture/ }));
    expect(p.onPickImage).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Remove picture/ }));
    expect(p.onPatch).toHaveBeenCalledWith({ image: "" });
    fireEvent.change(screen.getByLabelText("Describe the picture"), { target: { value: "Cat" } });
    expect(p.onPatch).toHaveBeenCalledWith({ imageAlt: "Cat" });
  });

  it("validates a video link", () => {
    const p = setup({ type: "video", config: { url: "http://youtube.com/watch?v=abcdefghijk" } });
    expect(screen.getByText("Paste a YouTube or Vimeo link.")).toBeTruthy();
    expect(screen.getByRole("alert")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Video link"), { target: { value: "https://youtu.be/abcdefghijk" } });
    expect(p.onPatch).toHaveBeenCalledWith({ config: { url: "https://youtu.be/abcdefghijk" } });
  });

  it("shows no error for an empty video link", () => {
    setup({ type: "video", config: { url: "" } });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("removes the block", () => {
    const p = setup({ type: "divider" });
    fireEvent.click(screen.getByRole("button", { name: /Remove$/ }));
    expect(p.onRemove).toHaveBeenCalled();
  });
});

describe("WidthToggle", () => {
  it("switches width", () => {
    const onChange = vi.fn();
    render(
      <div className="surface-secondary p-4">
        <WidthToggle width="full" onChange={onChange} />
      </div>
    );
    fireEvent.click(screen.getByText("Half width"));
    expect(onChange).toHaveBeenCalledWith("half");
  });
});

describe("videoEmbedUrl", () => {
  it("maps supported links", () => {
    expect(videoEmbedUrl("https://youtu.be/abcdefghijk")).toBe("https://www.youtube-nocookie.com/embed/abcdefghijk");
    expect(videoEmbedUrl("https://www.youtube.com/watch?v=abcdefghijk")).toBe(
      "https://www.youtube-nocookie.com/embed/abcdefghijk"
    );
    expect(videoEmbedUrl("https://vimeo.com/123456789")).toBe("https://player.vimeo.com/video/123456789");
  });
  it("rejects http and garbage", () => {
    expect(videoEmbedUrl("http://youtu.be/abcdefghijk")).toBeNull();
    expect(videoEmbedUrl("not a url")).toBeNull();
    expect(videoEmbedUrl("https://example.com/watch?v=abcdefghijk")).toBeNull();
  });
});
