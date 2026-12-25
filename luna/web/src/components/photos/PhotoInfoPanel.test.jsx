import { describe, expect, it } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import PhotoInfoPanel from "./PhotoInfoPanel.jsx";
import { explainFocalMm, explainIso } from "../../lib/cameraMeta.js";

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

  it("paints the kind and favorite chips on the panel sheet", () => {
    render(
      <PhotoInfoPanel
        open
        photo={{ ...photo, favorited: true }}
        onClose={() => {}}
      />,
    );

    for (const label of ["Photo", "Favorite"]) {
      const chip = screen.getByText(label).closest("span");
      expect(chip).not.toBeNull();
      expect(chip.className).toMatch(/\brounded-chip\b/);
      expect(chip.className).toMatch(/\bsurface-primary\b/);
    }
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

  it("explains ISO and focal length chips on hover", async () => {
    const user = userEvent.setup();
    render(
      <PhotoInfoPanel
        open
        photo={{ ...photo, iso: 640, focal_mm: 232 }}
        onClose={() => {}}
      />,
    );

    const isoChip = screen.getByRole("button", { name: "ISO 640" });
    await user.hover(isoChip);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      /Moderate sensitivity to light.*Normal daylight ISO is 100 to 200\./,
    );

    await user.unhover(isoChip);
    const focalChip = screen.getByRole("button", { name: "232 mm" });
    await user.hover(focalChip);
    await waitFor(() => {
      expect(screen.getByRole("tooltip")).toHaveTextContent(
        /Strongly zoomed-in lens, about 10x zoom/,
      );
    });
  });

  it("pins camera number hints on tap and handles small phone focal lengths", async () => {
    const user = userEvent.setup();
    render(
      <PhotoInfoPanel
        open
        photo={{ ...photo, iso: 100, focal_mm: 6.8 }}
        onClose={() => {}}
      />,
    );

    await user.click(screen.getByRole("button", { name: "6.8 mm" }));
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      /phones or small sensors.*1x or ultra-wide/,
    );
  });
});

describe("explainIso", () => {
  it("maps each ISO range to a plain-language explanation", () => {
    expect(explainIso(50)).toMatch(/Very low sensitivity to light/);
    expect(explainIso(100)).toMatch(/Normal daylight sensitivity to light/);
    expect(explainIso(200)).toMatch(/Normal daylight sensitivity to light/);
    expect(explainIso(400)).toMatch(/Slightly raised sensitivity to light/);
    expect(explainIso(640)).toMatch(/Moderate sensitivity to light/);
    expect(explainIso(1600)).toMatch(/Moderately high sensitivity to light/);
    expect(explainIso(3200)).toMatch(/High sensitivity to light/);
    expect(explainIso(6400)).toMatch(/Very high sensitivity to light/);
  });
});

describe("explainFocalMm", () => {
  it("maps focal lengths to approximate zoom without mislabeling phone lenses", () => {
    expect(explainFocalMm(6.8)).toMatch(/phones or small sensors/);
    expect(explainFocalMm(16)).toMatch(/Ultra-wide lens, about 0\.7x zoom/);
    expect(explainFocalMm(24)).toMatch(/Standard wide lens, about 1x zoom on a full-size camera sensor\./);
    expect(explainFocalMm(28)).toMatch(/Standard wide lens, about 1\.2x zoom/);
    expect(explainFocalMm(50)).toMatch(/Everyday lens, about 2x zoom/);
    expect(explainFocalMm(85)).toMatch(/Zoomed-in lens, about 3\.5x zoom/);
    expect(explainFocalMm(120)).toMatch(/Zoomed-in lens, about 5x zoom/);
    expect(explainFocalMm(232)).toMatch(/Strongly zoomed-in lens, about 10x zoom/);
  });
});
