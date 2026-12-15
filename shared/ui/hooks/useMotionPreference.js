import { useSyncExternalStore } from "react";
import {
  isMotionEnabled,
  motionIsInstant,
  subscribeMotionPreference,
} from "../lib/motionPreference.js";

/** Reactive value of the app's animations toggle, for settings controls. */
export function useMotionEnabled() {
  return useSyncExternalStore(subscribeMotionPreference, isMotionEnabled, () => true);
}

/** Reactive "play nothing" flag for JS-driven motion. */
export function useMotionInstant() {
  return useSyncExternalStore(subscribeMotionPreference, motionIsInstant, () => false);
}
