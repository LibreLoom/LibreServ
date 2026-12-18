import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import MapZoomControl from "./MapZoomControl.jsx";

const mocks = vi.hoisted(() => ({
  zoomIn: vi.fn(),
  zoomOut: vi.fn(),
}));

vi.mock("react-leaflet", () => ({
  useMap: () => mocks,
}));

describe("MapZoomControl", () => {
  it("calls zoomIn and zoomOut on click", async () => {
    const user = userEvent.setup();
    render(<MapZoomControl />);

    await user.click(screen.getByRole("button", { name: "Zoom in" }));
    await user.click(screen.getByRole("button", { name: "Zoom out" }));

    expect(mocks.zoomIn).toHaveBeenCalledTimes(1);
    expect(mocks.zoomOut).toHaveBeenCalledTimes(1);
  });

  it("positions the pill in the top-left corner", () => {
    const { container } = render(<MapZoomControl />);
    const control = container.querySelector("[data-slot='map-zoom-control']");
    expect(control?.className).toMatch(/\btop-2\b/);
    expect(control?.className).toMatch(/\bleft-2\b/);
  });
});
