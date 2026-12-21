import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import PhotoInfoPanel from "./PhotoInfoPanel.jsx";

const photo = {
  name: "print.jpg",
  kind: "image",
  path: "/print.jpg",
};

describe("PhotoInfoPanel", () => {
  it("leaves a gutter on every side so the outline is not clipped", () => {
    const { container } = render(
      <PhotoInfoPanel open photo={photo} onClose={() => {}} />,
    );
    const aside = container.querySelector('[data-slot="photo-info-panel"]');
    expect(aside).not.toBeNull();
    expect(aside.className).toMatch(/\boverflow-hidden\b/);
    expect(aside.className).toMatch(/w-\[22\.5rem\]/);

    const shell = aside.firstElementChild;
    // Padding on all sides, including the left. Right-only padding let the
    // ring paint outside the clipping aside.
    expect(shell.className).toMatch(/\bp-3\b/);
    expect(shell.className).not.toMatch(/\bpr-3\b/);
    expect(shell.className).not.toMatch(/\bpy-3\b/);

    const card = shell.firstElementChild;
    expect(card.className).toMatch(/\bring-2\b/);
    expect(card.className).toMatch(/\brounded-large-element\b/);
  });

  it("renders the taken date in the same monospace font as camera details", () => {
    render(
      <PhotoInfoPanel
        open
        photo={{
          ...photo,
          taken_at: 1708107060,
          camera_make: "SONY",
          camera_model: "ILCE-1",
        }}
        onClose={() => {}}
      />,
    );

    const takenHeading = screen.getByRole("heading", { name: "Taken" });
    const cameraHeading = screen.getByRole("heading", { name: "Camera" });
    expect(takenHeading.nextElementSibling?.className).toContain("font-mono");
    expect(cameraHeading.nextElementSibling?.className).toContain("font-mono");
  });
});
