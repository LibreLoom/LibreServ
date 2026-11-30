import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import MessageBody from "./MessageBody.jsx";

describe("MessageBody", () => {
  it("shows the plain text when the message has no html", () => {
    render(
      <div className="surface-primary">
        <MessageBody text={"Thanks for the call.\nSee you Friday."} />
      </div>,
    );
    expect(screen.getByText(/Thanks for the call/)).toBeInTheDocument();
  });

  it("puts html in a sandboxed frame and says web images are not loaded", () => {
    render(
      <div className="surface-primary">
        <MessageBody html="<p>Thanks for the call.</p>" text="Thanks for the call." />
      </div>,
    );
    const frame = screen.getByTitle("Message");
    expect(frame.tagName).toBe("IFRAME");
    expect(frame).toHaveAttribute("sandbox", "");
    expect(screen.getByText("Images from the web are not loaded.")).toBeInTheDocument();
  });
});
