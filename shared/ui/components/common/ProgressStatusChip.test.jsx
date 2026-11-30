import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import ProgressStatusChip from "./ProgressStatusChip.jsx";

function renderChip(overrides = {}) {
  return render(
    <div className="surface-secondary p-4">
      <div className="@container w-[40rem]">
        <ProgressStatusChip
          label="Reading photos"
          detail="36 left · ~2 min"
          rows={[{ label: "Reading for search", value: "36 left · About 2 minutes left" }]}
          note="Matches can miss photos until this finishes."
          ariaLabel="Reading photos for search. 36 photos left. About 2 minutes left."
          {...overrides}
        />
      </div>
    </div>,
  );
}

describe("ProgressStatusChip", () => {
  it("shows a compact state and opens the detail on hover", async () => {
    const user = userEvent.setup();
    renderChip();
    const chip = screen.getByRole("button", {
      name: "Reading photos for search. 36 photos left. About 2 minutes left.",
    });
    expect(chip).toHaveTextContent("Reading photos");
    expect(chip).toHaveTextContent("36 left");
    expect(chip).not.toHaveTextContent("Matches can miss");

    await user.hover(chip);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("Reading for search");
    expect(tooltip).toHaveTextContent("36 left");
    expect(tooltip).toHaveTextContent("About 2 minutes left");
    expect(tooltip).toHaveTextContent("Matches can miss photos until this finishes.");
  });

  it("keeps the full summary in the accessible name", () => {
    renderChip({ detail: null, label: "Reading photos" });
    expect(
      screen.getByRole("button", {
        name: "Reading photos for search. 36 photos left. About 2 minutes left.",
      }),
    ).toBeInTheDocument();
  });
});
