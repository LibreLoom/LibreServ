import { useEffect, useRef, useState } from "react";
import { motionIsInstant } from "../lib/motionPreference.js";
import { PRESENCE_SLACK_MS } from "./index.js";

/**
 * Keep a surface mounted while it leaves.
 *
 * Returns `present` (render the surface) and `state` (`"open"` or
 * `"closed"` for the surface's `data-state`). The CSS recipe owns the
 * transition; this hook owns only the lifetime. When motion is instant the
 * surface unmounts on the same commit that closes it.
 *
 * @param {boolean} open
 * @param {{ exit?: number }} [options] Exit duration in milliseconds. Add
 *   the same value the CSS recipe uses; the hook adds a frame of slack.
 */
export function usePresence(open, { exit = 150 } = {}) {
  const [present, setPresent] = useState(open);
  const [state, setState] = useState(open ? "open" : "closed");
  const presentRef = useRef(open);
  const timerRef = useRef(/** @type {ReturnType<typeof setTimeout> | null} */ (null));

  useEffect(() => {
    if (timerRef.current != null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }

    if (open) {
      if (!presentRef.current) {
        presentRef.current = true;
        setPresent(true);
      }
      setState("open");
      return undefined;
    }

    if (!presentRef.current) {
      setState("closed");
      return undefined;
    }

    setState("closed");
    if (motionIsInstant()) {
      presentRef.current = false;
      setPresent(false);
      return undefined;
    }

    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      presentRef.current = false;
      setPresent(false);
    }, Math.max(0, exit) + PRESENCE_SLACK_MS);

    return () => {
      if (timerRef.current != null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [open, exit]);

  useEffect(
    () => () => {
      if (timerRef.current != null) clearTimeout(timerRef.current);
    },
    [],
  );

  return { present, state };
}
