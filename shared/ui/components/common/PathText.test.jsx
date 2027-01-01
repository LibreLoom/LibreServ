import { describe, expect, it } from "vitest";
import { render, within } from "@testing-library/react";
import PathText from "./PathText";

describe("PathText", () => {
  it("leaves plain text as it is", () => {
    const { container } = render(<PathText text="Signing in and sharing may not work." />);
    expect(container).toHaveTextContent("Signing in and sharing may not work.");
    expect(container.querySelector('[data-slot="path-trail"]')).toBeNull();
  });

  it("draws a server path with PathTrail instead of showing ASCII arrows", () => {
    const { container } = render(
      <PathText text="Check it in Settings -> About -> Advanced -> Device token." />,
    );
    expect(container.textContent).not.toContain("->");
    const trail = /** @type {HTMLElement} */ (container.querySelector('[data-slot="path-trail"]'));
    expect(trail).toBeInTheDocument();
    expect(within(trail).getByText("Settings")).toBeInTheDocument();
    expect(within(trail).getByText("About")).toBeInTheDocument();
    expect(within(trail).getByText("Advanced")).toBeInTheDocument();
    expect(within(trail).getByText("Device token")).toBeInTheDocument();
    expect(trail.querySelectorAll("svg")).toHaveLength(3);
    expect(container.textContent).toMatch(/^Check it in /);
    expect(container.textContent).toMatch(/Device token\.$/);
  });

  it("stops at punctuation and a sentence that continues after the path", () => {
    const { container } = render(
      <PathText text="Connect it in Settings -> About -> Advanced to use offsite backups." />,
    );
    const trail = /** @type {HTMLElement} */ (container.querySelector('[data-slot="path-trail"]'));
    expect(within(trail).queryByText(/to use offsite backups/)).toBeNull();
    expect(container.textContent).toBe(
      "Connect it in SettingsAboutAdvanced to use offsite backups.",
    );
  });
});
