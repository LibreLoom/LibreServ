/** @typedef {import("./offsiteDownload.js").DownloadProgress} DownloadProgress */

/** @type {Set<(progress: DownloadProgress) => void>} */
const listeners = new Set();

/**
 * Subscribe to download progress from any download in this tab. Returns a
 * function that stops the subscription.
 * @param {(progress: DownloadProgress) => void} listener
 * @returns {() => void}
 */
export function subscribeDownloadProgress(listener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** @param {DownloadProgress} progress */
export function emitDownloadProgress(progress) {
  for (const listener of [...listeners]) {
    try {
      listener(progress);
    } catch {
      /* A broken progress listener must not cancel the download. */
    }
  }
}
