/**
 * Motion transitions for the three forms surfaces that use the Motion library
 * (builder, responder, responses). The values come from the shared M3
 * Expressive tokens, so forms move on the same springs and settle times as the
 * CSS recipes.
 */
import { M3_CURVE, M3_DURATION, M3_TIME } from "@libreloom/ui/motion/index.js";
import "../../../lib/motionRuntime.js";

/** Small movement: cards, options and inline controls (fast spatial, 350ms). */
/** @type {import("motion/react").Transition} */
export const FORM_SPRING = {
  duration: M3_TIME.menu / 1000,
  ease: M3_CURVE.spatialFast,
};

/** Rows that grow and collapse: default spatial (500ms), matching m-expand. */
/** @type {import("motion/react").Transition} */
export const FORM_RESIZE = {
  duration: M3_TIME.resize / 1000,
  ease: M3_CURVE.spatialDefault,
};

/** Whole-stage swaps (picker, form, done): default spatial, matching m-axis-x. */
/** @type {import("motion/react").Transition} */
export const FORM_STAGE = {
  duration: M3_TIME.page / 1000,
  ease: M3_CURVE.spatialDefault,
};

/** Summary bars are progress data: the legacy standard curve, 250ms. */
/** @type {import("motion/react").Transition} */
export const FORM_PROGRESS = {
  duration: M3_DURATION.medium1 / 1000,
  ease: M3_CURVE.standard,
};

export const CARD_ENTER = { opacity: 0, scale: 0.97 };
export const CARD_SHOWN = { opacity: 1, scale: 1 };
export const CARD_EXIT = { opacity: 0, scale: 0.94 };
export const ROW_ENTER = { opacity: 0, height: 0, y: -6 };
export const ROW_SHOWN = { opacity: 1, height: "auto", y: 0 };
export const ROW_EXIT = { opacity: 0, height: 0 };
