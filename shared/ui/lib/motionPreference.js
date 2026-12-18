/**
 * The two questions every animation asks before it plays.
 *
 * `prefersReducedMotion` is the person's system setting. `motionDisabled` is
 * the app's own switch: Luna stores the person's choice in localStorage and
 * mirrors it as `data-motion="off"` on <html> so CSS and JS agree without
 * reading storage on every check.
 */

const STORAGE_KEY = "motion-enabled";
const CHANGE_EVENT = "libreloom:motion-changed";

/** @returns {boolean} */
export function prefersReducedMotion() {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

let memoryEnabled = true;

/** @returns {boolean} */
export function isMotionEnabled() {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored === null) return true;
    memoryEnabled = JSON.parse(stored) !== false;
    return memoryEnabled;
  } catch {
    return memoryEnabled;
  }
}

/** @returns {boolean} */
export function motionDisabled() {
  return typeof document !== "undefined"
    && document.documentElement?.dataset?.motion === "off";
}

/** True when motion must be instant: the person asked, or the app is still. */
export function motionIsInstant() {
  return motionDisabled() || prefersReducedMotion();
}

/** Mirror the stored preference onto <html> so CSS recipes see it too. */
export function applyMotionPreference() {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (!root) return;
  if (isMotionEnabled()) delete root.dataset.motion;
  else root.dataset.motion = "off";
}

/** Write the preference, apply it now, and tell subscribers (including other tabs). */
export function setMotionEnabled(enabled) {
  const value = Boolean(enabled);
  memoryEnabled = value;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
  } catch {
    /* storage unavailable — the change still applies for this page view */
  }
  if (typeof document !== "undefined" && document.documentElement) {
    if (value) delete document.documentElement.dataset.motion;
    else document.documentElement.dataset.motion = "off";
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(CHANGE_EVENT));
  }
}

let initialized = false;

/** Apply the saved preference at boot and keep other tabs in sync. */
export function initMotionPreference() {
  applyMotionPreference();
  if (initialized || typeof window === "undefined") return;
  initialized = true;
  window.addEventListener("storage", (event) => {
    if (event.key === STORAGE_KEY || event.key === null) applyMotionPreference();
  });
}

/**
 * Subscribe to every input `motionIsInstant()` reads: the app preference
 * (including another tab changing it) and the system media query.
 * @param {() => void} callback
 * @returns {() => void}
 */
export function subscribeMotionPreference(callback) {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event) => {
    if (event.key !== STORAGE_KEY && event.key !== null) return;
    applyMotionPreference();
    callback();
  };
  window.addEventListener(CHANGE_EVENT, callback);
  window.addEventListener("storage", onStorage);

  let query = null;
  if (typeof window.matchMedia === "function") {
    query = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (query.addEventListener) query.addEventListener("change", callback);
    else query.addListener?.(callback);
  }

  return () => {
    window.removeEventListener(CHANGE_EVENT, callback);
    window.removeEventListener("storage", onStorage);
    if (!query) return;
    if (query.removeEventListener) query.removeEventListener("change", callback);
    else query.removeListener?.(callback);
  };
}
