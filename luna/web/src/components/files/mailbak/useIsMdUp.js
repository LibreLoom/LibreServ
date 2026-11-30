// The phone and desktop layouts of the email backup are different trees, not
// the same tree with different classes. jsdom has no layout CSS, so the branch
// is picked from matchMedia exactly as FullscreenEditorFrame.jsx does it.
import { useEffect, useState } from "react";

export const MD_UP_QUERY = "(min-width: 768px)";

/**
 * True when the viewport is 768px or wider. A missing matchMedia (SSR, some
 * tests) counts as desktop, the same default the editor frame uses.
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
    const onChange = () => setIsMdUp(media.matches);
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
