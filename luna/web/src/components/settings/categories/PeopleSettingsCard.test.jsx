import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import PeopleSettingsCard from "./PeopleSettingsCard.jsx";

describe("PeopleSettingsCard", () => {
  it("toggles scanning and deletes face data", () => {
    const onToggle = vi.fn();
    const onDelete = vi.fn();
    render(
      <PeopleSettingsCard
        settings={{ enabled: true, memory_ok: true, has_data: true, scan: { left: 0, paused: null } }}
        onToggle={onToggle}
        onDelete={onDelete}
      />,
    );
    const toggle = screen.getByRole("switch", { name: "Find people in photos" });
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    expect(onToggle).toHaveBeenCalledWith(false);
    const deleteButton = screen.getByRole("button", { name: "Delete face data" });
    expect(deleteButton).toBeEnabled();
    fireEvent.click(deleteButton);
    expect(onDelete).toHaveBeenCalledOnce();
  });

  it("explains low memory and paused scanning", () => {
    const { rerender } = render(
      <PeopleSettingsCard
        settings={{ enabled: true, memory_ok: false, has_data: false, scan: { left: 0, paused: null } }}
      />,
    );
    expect(screen.getByText(/needs at least 1 GB of memory/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete face data" })).toBeDisabled();

    rerender(
      <PeopleSettingsCard
        settings={{
          enabled: true,
          memory_ok: true,
          has_data: true,
          scan: { left: 3, paused: "Finding people is paused after errors." },
        }}
      />,
    );
    expect(screen.getByText("Finding people is paused after errors.")).toBeInTheDocument();
  });

  it("lists drives whose face data is still pending deletion", () => {
    render(
      <PeopleSettingsCard
        settings={{ enabled: false, memory_ok: true, has_data: true, scan: { paused: "People are off" } }}
        pendingDrives={[{ label: "Backup B" }, "Travel drive"]}
      />,
    );
    expect(screen.getByText(/Backup B/)).toBeInTheDocument();
    expect(screen.getByText(/Travel drive/)).toBeInTheDocument();
    expect(screen.getByText(/when next connected and unlocked/)).toBeInTheDocument();
  });
});
