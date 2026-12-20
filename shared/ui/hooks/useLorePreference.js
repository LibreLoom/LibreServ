import { useSyncExternalStore } from "react";
import {
  isLoreEnabled,
  subscribeLorePreference,
} from "../lib/lorePreference.js";

/** Reactive value of the app's lore toggle. */
export function useLoreEnabled() {
  return useSyncExternalStore(subscribeLorePreference, isLoreEnabled, () => true);
}
