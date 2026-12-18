import { afterEach, describe, expect, it } from "vitest";
import { pressSurfaceProps } from "./rowPress.js";

/** @param {EventTarget} target @param {string} type @param {MouseEventInit} [init] */
function fire(target, type, init = {}) {
  target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, ...init }));
}

function makeRow() {
  const row = document.createElement("li");
  row.className = "m-press-row";
  row.setAttribute("data-press-surface", "");
  row.innerHTML = `
    <button type="button"><span data-icon>icon</span></button>
    <span data-label>name</span>
  `;
  document.body.appendChild(row);
  return {
    row,
    button: row.querySelector("button"),
    icon: row.querySelector("[data-icon]"),
    label: row.querySelector("[data-label]"),
  };
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("row press surface", () => {
  it("marks the row pressed when the press lands on its own surface", () => {
    const { row, label } = makeRow();
    fire(label, "pointerdown", { button: 0 });
    expect(row).toHaveAttribute("data-pressed", "true");
    fire(label, "pointerup", { button: 0 });
    expect(row).not.toHaveAttribute("data-pressed");
  });

  it("leaves the row still when the press lands on a control inside it", () => {
    const { row, button, icon } = makeRow();
    fire(button, "pointerdown", { button: 0 });
    expect(row).not.toHaveAttribute("data-pressed");
    fire(icon, "pointerdown", { button: 0 });
    expect(row).not.toHaveAttribute("data-pressed");
  });

  it("ignores non-primary buttons and cancels on pointer cancel, leave or drag", () => {
    const { row, label } = makeRow();
    fire(label, "pointerdown", { button: 2 });
    expect(row).not.toHaveAttribute("data-pressed");

    fire(label, "pointerdown", { button: 0 });
    fire(label, "pointercancel");
    expect(row).not.toHaveAttribute("data-pressed");

    fire(label, "pointerdown", { button: 0 });
    fire(label, "pointerout", { relatedTarget: document.body });
    expect(row).not.toHaveAttribute("data-pressed");

    fire(label, "pointerdown", { button: 0 });
    fire(label, "dragstart");
    expect(row).not.toHaveAttribute("data-pressed");
  });

  it("keeps the mark while moving between the row's own parts", () => {
    const { row, label, button } = makeRow();
    fire(label, "pointerdown", { button: 0 });
    fire(label, "pointerout", { relatedTarget: button });
    expect(row).toHaveAttribute("data-pressed", "true");
  });

  it("exposes the marker spread onto rows with controls", () => {
    expect(pressSurfaceProps).toEqual({ "data-press-surface": "" });
  });
});
