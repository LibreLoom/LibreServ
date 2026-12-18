import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import MessageBody from "./MessageBody.jsx";

const WEB_IMAGE = {
  html: '<p>Your receipt</p><img data-remote-src="https://mailer.example/open.gif" alt="">',
  text: "Your receipt",
};

function renderBody(props) {
  return render(
    <div className="surface-primary">
      <MessageBody {...props} />
    </div>,
  );
}

describe("MessageBody", () => {
  it("shows the plain text when the message has no html", () => {
    renderBody({ text: "Thanks for the call.\nSee you Friday." });
    expect(screen.getByText(/Thanks for the call/)).toBeInTheDocument();
  });

  it("puts html in a sandboxed frame", () => {
    renderBody({ html: "<p>Thanks for the call.</p>", text: "Thanks for the call." });
    const frame = screen.getByTitle("Message");
    expect(frame.tagName).toBe("IFRAME");
    expect(frame).toHaveAttribute("sandbox", "");
    expect(screen.queryByRole("button", { name: /load images/i })).toBeNull();
    expect(screen.queryByText(/from the web/)).toBeNull();
  });

  it("puts a content policy in front of the message so nothing loads from the web", () => {
    renderBody({ html: "<p>Hi</p>" });
    const doc = screen.getByTitle("Message").getAttribute("srcdoc");
    expect(doc.indexOf("Content-Security-Policy")).toBeLessThan(doc.indexOf("<p>Hi</p>"));
    expect(doc).toContain("default-src 'none'");
    expect(doc).toContain('img-src data:"');
  });

  it("keeps a web image hidden until the reader asks for it", () => {
    renderBody(WEB_IMAGE);
    expect(screen.getByText("1 image from the web is hidden.")).toBeInTheDocument();
    const doc = screen.getByTitle("Message").getAttribute("srcdoc");
    expect(doc).toContain('img-src data:"');
    expect(doc).not.toContain(' src="https://mailer.example/open.gif"');
  });

  it("loads the pictures and names only their origins", () => {
    renderBody(WEB_IMAGE);
    fireEvent.click(screen.getByRole("button", { name: /load images/i }));

    const frame = screen.getByTitle("Message");
    expect(frame).toHaveAttribute("sandbox", "");
    const doc = frame.getAttribute("srcdoc");
    expect(doc).toContain('src="https://mailer.example/open.gif"');
    expect(doc).toContain("img-src data: https://mailer.example");
    expect(doc).toContain('referrerpolicy="no-referrer"');
    expect(doc).not.toContain("data-remote-src");
    expect(screen.getByText("1 image from the web is loaded.")).toBeInTheDocument();
  });

  it("goes back to hiding the pictures", () => {
    renderBody(WEB_IMAGE);
    fireEvent.click(screen.getByRole("button", { name: /load images/i }));
    fireEvent.click(screen.getByRole("button", { name: /hide images/i }));

    const doc = screen.getByTitle("Message").getAttribute("srcdoc");
    expect(doc).toContain('img-src data:"');
    expect(doc).not.toContain(' src="https://mailer.example/open.gif"');
    expect(screen.getByText("1 image from the web is hidden.")).toBeInTheDocument();
  });

  it("refuses an address that is not a web address", () => {
    renderBody({ html: '<img data-remote-src="javascript:alert(1)">' });
    fireEvent.click(screen.getByRole("button", { name: /load images/i }));

    const doc = screen.getByTitle("Message").getAttribute("srcdoc");
    expect(doc).not.toContain("javascript:");
    expect(doc).toContain('img-src data:"');
    expect(doc).not.toContain("<img src=");
  });
});
