/**
 * Hand a Blob to the browser as a file download. Used by the editors' save
 * recovery: when a save fails, the person can still get their version out.
 *
 * @param {Blob} blob
 * @param {string} filename
 */
export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // The browser has taken the blob by the next task; a short grace period
  // lets the download start without pinning a large saved file in memory.
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
