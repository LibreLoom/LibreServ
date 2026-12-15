import { useEffect, useRef, useState } from "react";
import { M3_TIME } from "../../motion/index.js";

/** Matches the m-slide resize below, with slack for a missed transitionend. */
export const SLIDE_COLLAPSE_MS = M3_TIME.resize + 40;
/** The same, for the fast spatial m-slide-fast variant. */
export const SLIDE_COLLAPSE_FAST_MS = M3_TIME.direct + 40;

/**
 * SlideCollapse — an item that grows in and shrinks out, so its neighbours
 * glide instead of jumping when it appears or goes away. By default it
 * animates width inside a flex row; with `axis="y"` it animates height inside
 * a flex column (use `flex flex-col gap-*` on the parent, not `space-y-*`).
 *
 * While `show` flips to false the last children stay mounted until the exit
 * finishes. `gap` must match the parent's flex gap; the negative margin hides
 * the gap that the collapsed item would otherwise still claim.
 *
 * Pass `fast` for a small control (a chip's check room) that moves on the
 * Expressive fast spatial spring instead of the default.
 *
 * @param {{ show: boolean, gap?: string, axis?: "x" | "y", fast?: boolean, children?: import("react").ReactNode }} props
 */
export default function SlideCollapse({ show, gap = "0.5rem", axis = "x", fast = false, children }) {
  const [mounted, setMounted] = useState(show);
  const [open, setOpen] = useState(show);
  const firstRun = useRef(true);
  const lastChildren = useRef(children);
  if (show) lastChildren.current = children;

  // Hold the item mounted through its exit, then drop it. The first render
  // adopts `show` directly, so content already on screen never animates in.
  useEffect(() => {
    if (firstRun.current) {
      firstRun.current = false;
      setMounted(show);
      setOpen(show);
      return undefined;
    }
    if (show) {
      setMounted(true);
      const frame = requestAnimationFrame(() => requestAnimationFrame(() => setOpen(true)));
      return () => cancelAnimationFrame(frame);
    }
    setOpen(false);
    const timer = setTimeout(() => setMounted(false), fast ? SLIDE_COLLAPSE_FAST_MS : SLIDE_COLLAPSE_MS);
    return () => clearTimeout(timer);
  }, [show, fast]);

  if (!mounted) return null;

  const vertical = axis === "y";
  const size = open ? "1fr" : "0fr";
  const recipe = fast ? "m-slide-fast" : "m-slide";

  return (
    <div
      className={vertical ? `${recipe} grid` : `${recipe} grid shrink-0`}
      style={
        vertical
          ? { gridTemplateRows: size, marginTop: open ? 0 : `-${gap}`, opacity: open ? 1 : 0 }
          : { gridTemplateColumns: size, marginLeft: open ? 0 : `-${gap}`, opacity: open ? 1 : 0 }
      }
      inert={open ? undefined : true}
    >
      <div className={vertical ? "min-h-0 overflow-clip" : "min-w-0 overflow-clip"}>
        {lastChildren.current}
      </div>
    </div>
  );
}
