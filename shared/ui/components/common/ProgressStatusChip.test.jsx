import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import ProgressStatusChip from "./ProgressStatusChip.jsx";

function renderChip(overrides = {}) {
  return render(
    <div className="surface-secondary p-4">
      <div className="@container w-[40rem]">
        <ProgressStatusChip
          label="Indexing photos"
          detail="36 left · ~2 min"
          ariaLabel="Indexing photos for search. 36 photos left. About 2 minutes left."
          {...overrides}
        />
      </div>
    </div>,
  );
}

describe("ProgressStatusChip", () => {
  it("shows a compact state and count", () => {
    renderChip();
    const chip = screen.getByRole("status", {
      name: "Indexing photos for search. 36 photos left. About 2 minutes left.",
    });
    expect(chip).toHaveTextContent("Indexing photos");
    expect(chip).toHaveTextContent("36 left");
  });

  it("keeps the full summary in the accessible name", () => {
    renderChip({ detail: null, label: "Indexing photos" });
    expect(
      screen.getByRole("status", {
        name: "Indexing photos for search. 36 photos left. About 2 minutes left.",
      }),
    ).toBeInTheDocument();
  });
});
