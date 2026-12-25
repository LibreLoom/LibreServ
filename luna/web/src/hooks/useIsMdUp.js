import { useEffect, useState } from "react";

export const MD_UP_QUERY = "(min-width: 768px)";

/**
 * True when the viewport is 768px or wider (Tailwind's `md` breakpoint).
 * Missing matchMedia (SSR or stripped test environments) counts as desktop.
 *
 * @returns {boolean}
 */
export function useIsMdUp() {
  const read = () => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return true;
    }
    return window.matchMedia(MD_UP_QUERY).matches;
  };
  const [isMdUp, setIsMdUp] = useState(read);

  useEffect(() => {
    if (typeof window.matchMedia !== "function") return undefined;
    const media = window.matchMedia(MD_UP_QUERY);
    /** @param {MediaQueryListEvent} [event] */
    const onChange = (event) => {
      setIsMdUp(typeof event?.matches === "boolean" ? event.matches : media.matches);
    };
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", onChange);
      return () => media.removeEventListener("change", onChange);
    }
    // Older Safari only has the deprecated pair.
    media.addListener?.(onChange);
    return () => media.removeListener?.(onChange);
  }, []);

  return isMdUp;
}

export default useIsMdUp;
