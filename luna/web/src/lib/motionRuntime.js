/**
 * Keep the Motion library in step with Luna's animations preference.
 * Imported by the lazy chunks that actually use Motion, so the library does
 * not move into the first download.
 */
import { MotionGlobalConfig } from "motion/react";
import {
  motionIsInstant,
  subscribeMotionPreference,
} from "@libreloom/ui/lib/motionPreference.js";

function sync() {
  MotionGlobalConfig.instantAnimations = motionIsInstant();
}

sync();
subscribeMotionPreference(sync);
