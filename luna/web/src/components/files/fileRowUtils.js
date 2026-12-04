import { useSyncExternalStore } from "react";
import { canViewerOpen } from "../../lib/officeConvert.js";
import { viewerNeedsSession } from "../../lib/fileKinds.js";

/** What the user sees for this row — trash entries carry `original_name`. */
export function displayNameOf(entry) {
  return entry?.original_name || entry?.name || "";
}

/** Can this row open in the viewer? Trash keeps session kinds closed. */
export function canOpenRow(entry, displayName, trashView) {
  if (entry.kind !== "file" || !canViewerOpen(displayName)) return false;
  // A failed new file is only a placeholder row — nothing is on the drive.
  if (entry.save_failed && entry.size === 0) return false;
  if (trashView && viewerNeedsSession(displayName)) return false;
  return true;
}

const ROW_INTERACTIVE_SELECTOR =
  "a, button, input, select, textarea, [role='button'], [data-no-row-drag]";

/**
 * True when a row event originated inside the row itself (not a React portal
 * such as a phone action sheet) and not on an interactive control.
 *
 * @param {import("react").SyntheticEvent<HTMLElement>} event
 */
export function isRowOpenTarget(event) {
  const target = event.target;
  if (!(target instanceof Element)) return false;
  if (!event.currentTarget.contains(target)) return false;
  return !target.closest(ROW_INTERACTIVE_SELECTOR);
}

/**
 * Forward an unmodified primary click on a file-explorer row's empty space to
 * its primary name link/button. Ignores modified clicks (so Ctrl/Cmd/Shift-click
 * never hijacks the current tab), interactive controls, active text selections,
 * and React synthetic events bubbling out of portals.
 *
 * @param {import("react").MouseEvent<HTMLElement>} event
 * @param {HTMLElement | null | undefined} openTarget
 */
export function forwardRowClick(event, openTarget) {
  if (event.defaultPrevented || event.button !== 0) return;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  if (!isRowOpenTarget(event)) return;
  if (typeof window !== "undefined" && window.getSelection?.()?.toString()) return;
  openTarget?.click();
}

const SM_UP_QUERY = "(min-width: 640px)";

/** @type {MediaQueryList | null} */
let smUpQuery = null;
/** @type {unknown} */
let smUpSource = null;
function smUpList() {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return null;
  // Re-query when matchMedia itself was swapped (tests stub it per case).
  if (smUpSource !== window.matchMedia) {
    smUpSource = window.matchMedia;
    smUpQuery = window.matchMedia(SM_UP_QUERY);
  }
  return smUpQuery;
}
/** @param {() => void} onChange */
function subscribeSmUp(onChange) {
  const mq = smUpList();
  if (!mq) return () => {};
  mq.addEventListener("change", onChange);
  return () => mq.removeEventListener("change", onChange);
}
const readSmUp = () => smUpList()?.matches ?? true;

/**
 * Phones get one action button; a missing matchMedia (tests) counts as desktop.
 * The browser subscribes once and passes the result to its rows.
 */
export function useIsSmUp() {
  return useSyncExternalStore(subscribeSmUp, readSmUp, () => true);
}
