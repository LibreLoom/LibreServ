import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import SearchStep from "./SearchStep.jsx";

const file = { driveId: "d1", path: "Fastmail.lunamailbak" };

function Harness({ initial, onChange, ctx }) {
  const [value, setValue] = useState(initial);
  return (
    <Card>
      <SearchStep
        value={value}
        onChange={(patch) => {
          onChange(patch);
          setValue((current) => ({ ...current, ...patch }));
        }}
        ctx={ctx}
      />
    </Card>
  );
}

function renderStep(overrides = {}) {
  const onChange = vi.fn();
  render(
    <Harness
      initial={{ index_search: true, index_ocr: true, index_photos: true, ...overrides.value }}
      onChange={onChange}
      ctx={{ file, canWrite: true, mode: "wizard", onValid: vi.fn(), ...overrides.ctx }}
    />,
  );
  return onChange;
}

describe("SearchStep", () => {
  it("turns search, text reading and Photos on by default", () => {
    renderStep();

    expect(screen.getByRole("switch", { name: "Search this backup from anywhere" })).toBeChecked();
    expect(screen.getByRole("switch", { name: "Read text in attachments" })).toBeChecked();
    expect(screen.getByRole("switch", { name: "Show attachment photos in Photos" })).toBeChecked();
    expect(
      screen.getByText("Turn these off to keep this mail out of search and Photos."),
    ).toBeTruthy();
  });

  it("reports a switch being turned off", () => {
    const onChange = renderStep();

    fireEvent.click(screen.getByRole("switch", { name: "Read text in attachments" }));

    expect(onChange).toHaveBeenCalledWith({ index_ocr: false });
  });

  it("leaves the switches fixed for people with Read", () => {
    renderStep({ ctx: { mode: "settings", canWrite: false } });
    expect(screen.getByRole("switch", { name: "Read text in attachments" })).toBeDisabled();
  });
});
