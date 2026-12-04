import { render, screen } from "@testing-library/react";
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
  it("carries the reading count and ETA in the chip", () => {
    renderStatus({
      finding: false,
      reading: true,
      foundCount: 0,
      driveLabel: null,
      left: 36,
    });
    const chip = screen.getByRole("status", { name: /Indexing photos for search/i });
    expect(chip).toHaveTextContent("Indexing photos");
    expect(chip).toHaveTextContent("36 left");
  });

  it("names the drive photos were found on", () => {
    renderStatus({
      finding: true,
      reading: false,
      foundCount: 1204,
      driveLabel: "Family",
      left: null,
    });
    const chip = screen.getByRole("status", { name: /Finding photos.*1,204 found on Family/i });
    expect(chip).toHaveTextContent("Finding photos");
    expect(chip).toHaveTextContent("1,204 found");
  });

  it("shows both passes while the search catches up", () => {
    renderStatus({
      finding: true,
      reading: true,
      foundCount: 1204,
      driveLabel: "Family",
      left: 36,
    });
    const chip = screen.getByRole("status", {
      name: /Finding photos.*Indexing photos for search/i,
    });
    expect(chip).toHaveTextContent("Indexing photos");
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
