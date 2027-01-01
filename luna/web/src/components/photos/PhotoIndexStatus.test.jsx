import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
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

  it("names the people pass with its remaining count", () => {
    renderStatus({
      finding: false,
      reading: false,
      peopleReading: true,
      peopleLeft: 42,
      foundCount: 0,
      driveLabel: null,
      left: null,
    });
    const chip = screen.getByRole("status", { name: /Finding people, 42 left/i });
    expect(chip).toHaveTextContent("Finding people");
    expect(chip).toHaveTextContent("42 left");
  });

  it("lets the toolbar show a people-only pass", () => {
    renderStatus({
      finding: false,
      reading: false,
      peopleReading: true,
      peopleOnly: true,
      peopleLeft: 7,
      foundCount: 0,
      driveLabel: null,
      left: null,
    });
    expect(screen.getByRole("status", { name: /Finding people, 7 left/i })).toBeInTheDocument();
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

  it("offers Rescan in the chip when a drive failed", async () => {
    const onRescan = vi.fn();
    renderStatus({
      finding: false,
      reading: false,
      foundCount: 0,
      driveLabel: null,
      left: null,
      issue: {
        failedDrives: [{ id: "d1", label: "Family photos" }],
        onRescan,
      },
    });
    const chip = screen.getByRole("status", { name: /couldn't finish reading Family photos/i });
    expect(chip).toHaveTextContent("Family photos");
    await userEvent.click(screen.getByRole("button", { name: "Rescan Family photos" }));
    expect(onRescan).toHaveBeenCalledWith(["d1"]);
  });

  it("merges several failed drives into one Rescan-all chip", async () => {
    const onRescan = vi.fn();
    renderStatus({
      finding: false,
      reading: false,
      foundCount: 0,
      driveLabel: null,
      left: null,
      issue: {
        failedDrives: [
          { id: "d1", label: "Family photos" },
          { id: "d2", label: "Backup drive" },
        ],
        onRescan,
      },
    });
    expect(screen.getByRole("status", { name: /couldn't finish reading 2 drives/i })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Rescan 2 drives" }));
    expect(onRescan).toHaveBeenCalledWith(["d1", "d2"]);
  });
});
