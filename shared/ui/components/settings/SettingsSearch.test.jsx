import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Palette, Shield } from "lucide-react";
import { SettingsSearchResults } from "./SettingsSearch.jsx";

const category = (id, label, Icon) => ({
  kind: "category",
  categoryId: id,
  categoryLabel: label,
  title: label,
  cardTitle: "",
  text: "",
  categoryIcon: Icon,
});

const row = (id, label, title, cardTitle, text, Icon) => ({
  kind: "row",
  categoryId: id,
  categoryLabel: label,
  title,
  cardTitle,
  text,
  categoryIcon: Icon,
});

describe("SettingsSearchResults", () => {
  it("groups hits by category with clickable headers and label-first rows, without description previews", () => {
    const onPick = vi.fn();
    render(
      <SettingsSearchResults
        query="colour"
        results={[
          category("appearance", "Appearance", Palette),
          row("appearance", "Appearance", "Color scheme", "Theme", "Choose light, dark, or your device's setting.", Palette),
          row("security", "Security", "Password", "You", "Changing your password signs you out everywhere.", Shield),
        ]}
        onPick={onPick}
      />,
    );
    const header = screen.getByRole("button", { name: "Open Appearance settings" });
    expect(header).toHaveTextContent("Appearance");
    expect(header.querySelector("svg")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Open Security settings/ })).toBeTruthy();
    const setting = screen.getByRole("button", { name: /Color scheme/ });
    expect(setting).toHaveTextContent("Theme");
    expect(screen.queryByText(/Choose light, dark/)).toBeNull();
    expect(screen.queryByText(/signs you out everywhere/)).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("2 settings in 2 categories");
  });

  it("opens the category from a header and flashes the setting from a row", async () => {
    const user = userEvent.setup();
    const onPick = vi.fn();
    render(
      <SettingsSearchResults
        query="colour"
        results={[
          row("appearance", "Appearance", "Color scheme", "Theme", "Choose light or dark.", Palette),
        ]}
        onPick={onPick}
      />,
    );
    // A row-only result still gets a clickable category header.
    await user.click(screen.getByRole("button", { name: "Open Appearance settings" }));
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({
      kind: "category",
      categoryId: "appearance",
      categoryLabel: "Appearance",
    }));
    await user.click(screen.getByRole("button", { name: /Color scheme/ }));
    expect(onPick).toHaveBeenLastCalledWith(expect.objectContaining({
      kind: "row",
      categoryId: "appearance",
      title: "Color scheme",
    }));
  });

  it("shows a category-only hit cleanly", () => {
    const onPick = vi.fn();
    render(
      <SettingsSearchResults
        query="appearance"
        results={[category("appearance", "Appearance", Palette)]}
        onPick={onPick}
      />,
    );
    expect(screen.getByRole("button", { name: "Open Appearance settings" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Color scheme/ })).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("1 category");
  });
});
