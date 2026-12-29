/** A connecting device's code lives for 15 minutes. Keep it for this tab only. */
const PREFIX = "luna-device-code:";
const LIFETIME_MS = 15 * 60 * 1000;

function storage() {
  try {
    return typeof window === "undefined" || !window.sessionStorage ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

/** @param {string} id @param {string} code */
export function rememberDeviceCode(id, code) {
  const store = storage();
  if (!store || !id || !code) return;
  try {
    store.setItem(PREFIX + id, JSON.stringify({
      code,
      expires_at: Date.now() + LIFETIME_MS,
    }));
  } catch {
    // Private mode or a full store: the code still shows from the open modal.
  }
}

/** @param {string} id @returns {string} */
export function readDeviceCode(id) {
  const store = storage();
  if (!store || !id) return "";
  try {
    const raw = store.getItem(PREFIX + id);
    if (!raw) return "";
    const saved = JSON.parse(raw);
    if (!saved?.code || !(Number(saved.expires_at) > Date.now())) {
      store.removeItem(PREFIX + id);
      return "";
    }
    return String(saved.code);
  } catch {
    return "";
  }
}

/** @param {string} id */
export function forgetDeviceCode(id) {
  const store = storage();
  if (!store || !id) return;
  try {
    store.removeItem(PREFIX + id);
  } catch {
    // Nothing to clear.
  }
}

/** @param {Set<string> | string[]} keepIds Forget every saved code except unexpired ones still connecting. */
export function forgetDeviceCodesExcept(keepIds) {
  const store = storage();
  if (!store) return;
  const keep = keepIds instanceof Set ? keepIds : new Set(keepIds || []);
  try {
    for (let index = store.length - 1; index >= 0; index -= 1) {
      const key = store.key(index);
      if (!key || !key.startsWith(PREFIX)) continue;
      let expired = true;
      try {
        const saved = JSON.parse(store.getItem(key) || "null");
        const expiresAt = Number(saved?.expires_at);
        expired = !saved?.code || !Number.isFinite(expiresAt) || expiresAt <= Date.now();
      } catch {
        expired = true;
      }
      if (expired || !keep.has(key.slice(PREFIX.length))) store.removeItem(key);
    }
  } catch {
    // Nothing to clear.
  }
}
