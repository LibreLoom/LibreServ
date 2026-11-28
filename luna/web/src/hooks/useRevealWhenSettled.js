import { useEffect, useState } from "react";

/**
 * Holds a page back until its first reads have answered, so its sections arrive together instead
 * of pushing each other down one by one. It gives up waiting after `capMs`: a slow read must not
 * keep the page behind a placeholder.
 *
 * Once revealed it stays revealed, so a later read (a drive plugged in) never swaps the page back
 * to the placeholder. `waited` is true when the first render had to wait, so the page can play its
 * entrance only then; a page that opens from cache is already there.
 *
 * @param {boolean} settled true once every first read has answered
 * @param {number} [capMs]
 * @returns {{ ready: boolean, waited: boolean }}
 */
export default function useRevealWhenSettled(settled, capMs = 1200) {
  const [waited] = useState(!settled);
  // Latched: once the first reads have answered, the page stays revealed.
  const [latched, setLatched] = useState(settled);
  const [capped, setCapped] = useState(false);
  if (settled && !latched) setLatched(true);

  useEffect(() => {
    if (latched || capped) return undefined;
    const timer = setTimeout(() => setCapped(true), capMs);
    return () => clearTimeout(timer);
  }, [latched, capped, capMs]);

  return { ready: latched || capped, waited };
}
