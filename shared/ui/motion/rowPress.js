/**
 * Pointer-driven press state for rows that carry their own controls.
 *
 * A `.m-press-row` wrapper around interactive children cannot rely on
 * `:active` alone: the browser's active chain reaches the row from every
 * descendant, and descendant `:active` matching inside `:has()` is not
 * consistent across mouse and touch. Rows marked `data-press-surface` ignore
 * `:active`; one delegated pointer listener marks `data-pressed` only when a
 * press starts on the row itself, so the row and its controls answer the same
 * press on every pointer type.
 *
 * Importing this module installs the delegated listener once; spread
 * `pressSurfaceProps` onto the row element alongside `m-press-row`.
 */

const CONTROL_SELECTOR = "a, button, input, label, select, textarea, [role='button']";

/** @param {EventTarget | null} target */
function pressSurfaceOf(target) {
  if (!(target instanceof Element)) return null;
  const row = target.closest("[data-press-surface]");
  if (!row) return null;
  const control = target.closest(CONTROL_SELECTOR);
  return control && row.contains(control) ? null : row;
}

/** Clear every pressed row. */
function clearPressed() {
  if (typeof document === "undefined") return;
  for (const row of document.querySelectorAll("[data-press-surface][data-pressed]")) {
    row.removeAttribute("data-pressed");
  }
}

if (typeof document !== "undefined") {
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (event.isPrimary === false) return;
      if (typeof event.button === "number" && event.button !== 0) return;
      const row = pressSurfaceOf(event.target);
      if (!row) return;
      clearPressed();
      row.setAttribute("data-pressed", "true");
    },
    true,
  );
  document.addEventListener("pointerup", clearPressed, true);
  document.addEventListener("pointercancel", clearPressed, true);
  document.addEventListener(
    "pointerout",
    (event) => {
      if (!(event.target instanceof Element)) return;
      const row = event.target.closest("[data-press-surface][data-pressed]");
      if (!row) return;
      if (event.relatedTarget instanceof Node && row.contains(event.relatedTarget)) return;
      row.removeAttribute("data-pressed");
    },
    true,
  );
  document.addEventListener("dragstart", clearPressed, true);
  if (typeof window !== "undefined") {
    window.addEventListener("blur", clearPressed);
  }
}

export const pressSurfaceProps = { "data-press-surface": "" };
