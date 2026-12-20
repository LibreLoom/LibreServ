/**
 * Stores whether playful lore copy (pigeon/snack greetings and quips) is shown.
 * Shared across Sol and Luna via localStorage and a custom event for live updates.
 */

const STORAGE_KEY = "lore-enabled";
const CHANGE_EVENT = "libreloom:lore-changed";

let memoryEnabled = true;

/** @returns {boolean} */
export function isLoreEnabled() {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored === null) return true;
    memoryEnabled = JSON.parse(stored) !== false;
    return memoryEnabled;
  } catch {
    return memoryEnabled;
  }
}

/** Write the preference and tell subscribers (including other tabs). */
export function setLoreEnabled(enabled) {
  const value = Boolean(enabled);
  memoryEnabled = value;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
  } catch {
    /* storage unavailable — the change still applies for this page view */
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(CHANGE_EVENT));
  }
}

/**
 * Subscribe to changes to the lore preference (including another tab).
 * @param {() => void} callback
 * @returns {() => void}
 */
export function subscribeLorePreference(callback) {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event) => {
    if (event.key !== STORAGE_KEY && event.key !== null) return;
    callback();
  };
  window.addEventListener(CHANGE_EVENT, callback);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CHANGE_EVENT, callback);
    window.removeEventListener("storage", onStorage);
  };
}
