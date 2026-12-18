// motion-scan: ignore-file -- the single motion vocabulary for the file-ops surface
// The file card's motion vocabulary. Every transition in the card and inside
// it draws from this file, so the whole surface moves like one thing: the same
// spring, the same travel, the same exit. Motion that isn't here is a bug.
//
// The numbers are the shared M3 Expressive tokens, not local copies:
//
// 1. **The same spring runs both ways.** A row or line entering and leaving
//    uses the fast spatial spring and its 350ms settle; the card itself is
//    larger, so it uses the default spatial spring's 500ms settle. This is the
//    same rule the CSS surfaces follow (`usePresence` keeps them mounted for
//    the full exit), so nothing snaps or disappears mid-move.
// 2. **Travel is small.** Lines move 8px, not 40. The card sits over a page
//    someone is using; a big slide would read as a page change, not a task.
// 3. **Only discrete changes animate.** A percentage counting up must never
//    animate — it would re-trigger every emit. The meta line and the collapsed
//    summary therefore fade in and out as a whole, but their changing numbers
//    are left alone.
//
// `MotionConfig reducedMotion="user"` at the dock turns all of it off for
// anyone who asked for less motion — the layout still lands correctly, it just
// does so instantly.

import { M3_CURVE, M3_TIME } from "@libreloom/ui/motion/index.js";
import "../motionRuntime.js";

/** Rows, lines, labels and controls: fast spatial (350ms). */
/** @type {import("motion/react").Transition} */
export const SPRING = { duration: M3_TIME.menu / 1000, ease: M3_CURVE.spatialFast };

/** The card itself: default spatial (500ms), because it is bigger. */
/** @type {import("motion/react").Transition} */
export const DOCK_SPRING = { duration: M3_TIME.page / 1000, ease: M3_CURVE.spatialDefault };

/** Exits run the same spring as entrances, so an interrupted move reverses. */
/** @type {import("motion/react").Transition} */
export const EXIT = SPRING;

/** A row leaving uses the same fast spatial spring as a line. */
/** @type {import("motion/react").Transition} */
export const EXIT_SLOW = SPRING;

// -- the card ----------------------------------------------------------------

export const DOCK_HIDDEN = { opacity: 0, y: 28, scale: 0.94 };
export const DOCK_SHOWN = { opacity: 1, y: 0, scale: 1 };
export const DOCK_EXIT = { opacity: 0, y: 20, scale: 0.96, transition: DOCK_SPRING };

// -- rows --------------------------------------------------------------------

/** A row arriving grows into the space it needs instead of shoving the rest. */
export const ROW_HIDDEN = { opacity: 0, height: 0, y: -8, scale: 0.98 };
export const ROW_SHOWN = { opacity: 1, height: "auto", y: 0, scale: 1 };
export const ROW_EXIT = { opacity: 0, height: 0, y: -6, scale: 0.98, transition: EXIT_SLOW };

// -- lines inside a row ------------------------------------------------------

/**
 * A line under the status line: a progress bar, a meta counter, a problem, an
 * error. It carries its own top gap so a collapsed line leaves no hole — the
 * row stacks with no `space-y`, and the gap is part of the animated height.
 */
export const LINE_HIDDEN = { opacity: 0, height: 0, marginTop: 0, x: -8 };
export const LINE_SHOWN = { opacity: 1, height: "auto", marginTop: 8, x: 0 };
export const LINE_EXIT = { opacity: 0, height: 0, marginTop: 0, x: 8, transition: EXIT };

/** The progress bar unfolds from its own bottom edge, so it reads as part of the row. */
export const BAR_HIDDEN = { opacity: 0, height: 0, marginTop: 0, scaleY: 0.2 };
export const BAR_SHOWN = { opacity: 1, height: "auto", marginTop: 8, scaleY: 1 };
export const BAR_EXIT = { opacity: 0, height: 0, marginTop: 0, scaleY: 0.2, transition: EXIT };

/**
 * One item changing what it is: a running upload becoming a name clash, a
 * clash becoming a retry, a failure running again. The old shape leaves
 * upward and the new one rises from below, so the row reads as the same file
 * moving on rather than two rows swapping.
 */
export const ITEM_HIDDEN = { opacity: 0, height: 0, marginTop: 0, y: 10 };
export const ITEM_SHOWN = { opacity: 1, height: "auto", marginTop: 8, y: 0 };
export const ITEM_EXIT = { opacity: 0, height: 0, marginTop: 0, y: -10, transition: EXIT };

// -- text that swaps ---------------------------------------------------------

/** A status line changing its words: the old rises out, the new rises in. */
/** @type {import("motion/react").Transition} */
export const TEXT_EXIT = SPRING;

/** The incoming words share the fast spatial spring with the CSS swap recipes. */
/** @type {import("motion/react").Transition} */
export const TEXT_SWAP = SPRING;
