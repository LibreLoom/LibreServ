import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { render, screen, act, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ThemeProvider } from"@libreloom/ui/context/ThemeContext.jsx";
import AppearanceCategory from "./AppearanceCategory";

function renderAppearance() {
  return render(
    <ThemeProvider>
      <AppearanceCategory />
    </ThemeProvider>,
  );
}

describe("AppearanceCategory", () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.classList.remove("dark");
    window.matchMedia = (query) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    });
  });

  afterEach(() => {
    localStorage.clear();
    document.documentElement.classList.remove("dark");
    delete document.documentElement.dataset.motion;
  });

  it("shows System / Light / Dark segmented control", () => {
    renderAppearance();
    expect(screen.getByRole("radio", { name: /System/i })).toBeTruthy();
    expect(screen.getByRole("radio", { name: /^Light$/i })).toBeTruthy();
    expect(screen.getByRole("radio", { name: /^Dark$/i })).toBeTruthy();
  });

  it("switches to dark and persists theme", async () => {
    const user = userEvent.setup();
    renderAppearance();

    await user.click(screen.getByRole("radio", { name: /^Dark$/i }));

    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(localStorage.getItem("theme")).toBe("dark");
  });

  it("switches to light and persists theme", async () => {
    const user = userEvent.setup();
    localStorage.setItem("theme", "dark");
    renderAppearance();

    await act(async () => {
      await user.click(screen.getByRole("radio", { name: /^Light$/i }));
    });

    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(localStorage.getItem("theme")).toBe("light");
  });

  it("shows palette chips and reveals the editor only once colors are custom", async () => {
    const user = userEvent.setup();
    renderAppearance();

    expect(screen.getByRole("button", { name: /Use the default colors/i }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByLabelText("Background hex value")).toBeNull();

    await user.click(screen.getByRole("button", { name: /Apply Ocean preset/i }));
    expect((/** @type {HTMLInputElement} */ (screen.getByLabelText("Background hex value"))).value).toBe("#cce7f5"); // color-scan: ignore-line Ocean preset value
    expect(screen.getByLabelText("Text hex value")).toBeTruthy();
    expect(screen.getByLabelText("Accent hex value")).toBeTruthy();
  });

  it("Custom starts from the current colors and Default resets", async () => {
    const user = userEvent.setup();
    renderAppearance();

    await user.click(screen.getByRole("button", { name: /Make your own colors/i }));
    expect(screen.getByRole("button", { name: /Make your own colors/i }).getAttribute("aria-pressed")).toBe("true");
    await user.click(screen.getByRole("button", { name: /Use the default colors/i }));
    await waitFor(() => expect(screen.queryByLabelText("Background hex value")).toBeNull());
    expect(localStorage.getItem("theme-colors")).toBeNull();
  });

  it("warns when the chosen colors are hard to read", async () => {
    const user = userEvent.setup();
    renderAppearance();

    await user.click(screen.getByRole("button", { name: /Make your own colors/i }));
    const text = screen.getByLabelText("Text hex value");
    await user.clear(text);
    await user.type(text, "#eeeeee"); // color-scan: ignore-line typed test value
    expect(screen.getByText(/hard to read/i)).toBeTruthy();
  });

  it("offers separate dark colors as a Flipped / Separate choice", async () => {
    const user = userEvent.setup();
    renderAppearance();

    await user.click(screen.getByRole("button", { name: /Apply Forest preset/i }));
    await user.click(screen.getByRole("radio", { name: /Separate/i }));
    expect(localStorage.getItem("theme-separate-dark")).toBe("true");
  });

  it("turns all animations off and back on", async () => {
    const user = userEvent.setup();
    renderAppearance();

    const toggle = screen.getByRole("switch", { name: "Animations" });
    expect(toggle).toBeChecked();
    expect(document.documentElement.dataset.motion).toBeUndefined();

    await user.click(toggle);

    expect(toggle).not.toBeChecked();
    expect(localStorage.getItem("motion-enabled")).toBe("false");
    expect(document.documentElement.dataset.motion).toBe("off");

    await user.click(toggle);

    expect(toggle).toBeChecked();
    expect(localStorage.getItem("motion-enabled")).toBe("true");
    expect(document.documentElement.dataset.motion).toBeUndefined();
  });

  it("shows animations off when the saved setting is off", () => {
    localStorage.setItem("motion-enabled", "false");
    renderAppearance();
    expect(screen.getByRole("switch", { name: "Animations" })).not.toBeChecked();
  });

  it("defaults to 24-hour time and switches to 12-hour time", async () => {
    const user = userEvent.setup();
    renderAppearance();

    const toggle = screen.getByRole("switch", { name: "12-hour time" });
    expect(toggle).not.toBeChecked();

    await user.click(toggle);

    expect(toggle).toBeChecked();
    expect(localStorage.getItem("use12HourTime")).toBe("true");
  });
});
