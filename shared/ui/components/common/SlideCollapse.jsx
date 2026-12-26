import { useEffect, useRef, useState } from "react";
import { M3_TIME } from "../../motion/index.js";

/** Matches the m-slide collapse below, with slack for a missed transitionend. */
export const SLIDE_COLLAPSE_MS = M3_TIME.collapse + 40;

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
 * @param {{ show: boolean, gap?: string, axis?: "x" | "y", className?: string, children?: import("react").ReactNode, [key: string]: any }} props
 */
export default function SlideCollapse({
  show,
  gap = "0.5rem",
  axis = "x",
  className = "",
  children,
  ...rest
}) {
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
      return undefined;
    }
    if (show) {
      setMounted(true);
      const frame = requestAnimationFrame(() => requestAnimationFrame(() => setOpen(true)));
      return () => cancelAnimationFrame(frame);
    }
    setOpen(false);
    const timer = setTimeout(() => setMounted(false), SLIDE_COLLAPSE_MS);
    return () => clearTimeout(timer);
  }, [show]);

  // Render the closed wrapper in the same commit that flips `show` on, so the
  // open rAF only has to switch its track; `mounted` alone keeps it through exit.
  if (!show && !mounted) return null;

  const vertical = axis === "y";
  const size = open ? "1fr" : "0fr";

  return (
    <div
      {...rest}
      className={[vertical ? "m-slide grid" : "m-slide grid shrink-0", className].filter(Boolean).join(" ")}
      data-open={open ? "true" : "false"}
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
