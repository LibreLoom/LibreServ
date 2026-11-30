import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import PhotoIndexStatus from "./PhotoIndexStatus.jsx";

function renderStatus(status) {
  return render(
    <div className="surface-secondary p-4">
      <div className="@container w-[40rem]">
        <PhotoIndexStatus status={status} />
      </div>
    </div>,
  );
}

describe("PhotoIndexStatus", () => {
  it("carries the reading count and ETA in the tooltip", async () => {
    const user = userEvent.setup();
    renderStatus({
      finding: false,
      reading: true,
      foundCount: 0,
      driveLabel: null,
      left: 36,
    });
    const chip = screen.getByRole("button", { name: /Reading photos for search/i });
    expect(chip).toHaveTextContent("Reading photos");
    expect(chip).toHaveTextContent("36 left");

    await user.hover(chip);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("Reading for search");
    expect(tooltip).toHaveTextContent("36 left");
    expect(tooltip).toHaveTextContent("Matches can miss photos until this finishes.");
  });

  it("names the drive photos were found on", async () => {
    const user = userEvent.setup();
    renderStatus({
      finding: true,
      reading: false,
      foundCount: 1204,
      driveLabel: "Family",
      left: null,
    });
    const chip = screen.getByRole("button", { name: /Finding photos/i });
    expect(chip).toHaveTextContent("Finding photos");
    expect(chip).toHaveTextContent("1,204 found");

    await user.hover(chip);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("1,204 found on Family");
  });

  it("shows both passes while the search catches up", async () => {
    const user = userEvent.setup();
    renderStatus({
      finding: true,
      reading: true,
      foundCount: 1204,
      driveLabel: "Family",
      left: 36,
    });
    const chip = screen.getByRole("button", { name: /Reading photos for search/i });
    expect(chip).toHaveTextContent("Reading photos");

    await user.hover(chip);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("Finding photos");
    expect(tooltip).toHaveTextContent("Reading for search");
  });

  it("renders nothing when the background work is finished", () => {
    const { container } = renderStatus({
      finding: false,
      reading: false,
      foundCount: 0,
      driveLabel: null,
      left: null,
    });
    expect(container.querySelector("[data-slot=photos-index-status]")).toBeNull();
  });
});
