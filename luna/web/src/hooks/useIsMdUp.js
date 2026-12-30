import { useSyncExternalStore } from "react";

export const MD_UP_QUERY = "(min-width: 768px)";

/** Missing matchMedia (SSR or stripped test environments) counts as desktop. */
function readIsMdUp() {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return true;
  }
  return window.matchMedia(MD_UP_QUERY).matches;
}

/** @param {() => void} onChange */
function subscribeIsMdUp(onChange) {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {};
  }
  const media = window.matchMedia(MD_UP_QUERY);
  const listener = () => onChange();
  if (typeof media.addEventListener === "function") {
    media.addEventListener("change", listener);
    return () => media.removeEventListener("change", listener);
  }
  // Older Safari only has the deprecated pair.
  media.addListener?.(listener);
  return () => media.removeListener?.(listener);
}

/**
 * True when the viewport is 768px or wider (Tailwind's `md` breakpoint).
 * Missing matchMedia (SSR or stripped test environments) counts as desktop.
 *
 * @returns {boolean}
 */
export function useIsMdUp() {
  return useSyncExternalStore(subscribeIsMdUp, readIsMdUp, () => true);
}

export default useIsMdUp;
