import { mimeForName } from "./fileAccept.js";

/**
 * Turn a picker result into a File the consuming editor can read.
 * Luna files are fetched through the current file source (so share links keep
 * their scope); device files are rebuilt in the target window's realm so an
 * iframe editor accepts them.
 *
 * @param {{ source: "luna", driveId: string, path: string, name: string }
 *   | { source: "device", file: File }} picked
 * @param {{ fetchBytes: (driveId: string, path: string) => Promise<ArrayBuffer> }} source
 * @param {Window} [win]
 * @returns {Promise<File>}
 */
export async function pickedAsFile(picked, source, win = window) {
  const FileCtor = /** @type {typeof File} */ (/** @type {any} */ (win)?.File || File);
  if (picked.source === "device") {
    const original = picked.file;
    const type = original.type || mimeForName(original.name);
    if (original instanceof FileCtor && original.type === type) return original;
    return new FileCtor([original], original.name, { type });
  }
  const bytes = await source.fetchBytes(picked.driveId, picked.path);
  return new FileCtor([bytes], picked.name, { type: mimeForName(picked.name) });
}

/**
 * Deliver a chosen file into an editor-owned file input and fire the change
 * event that input's own handler expects.
 *
 * @param {HTMLInputElement} input
 * @param {File} file
 * @param {Window} [win]
 */
export function deliverToFileInput(input, file, win = window) {
  const DataTransferCtor = /** @type {any} */ (win).DataTransfer;
  if (typeof DataTransferCtor !== "function") {
    throw new Error("This browser can't pass the file to the editor. Try again.");
  }
  const transfer = new DataTransferCtor();
  transfer.items.add(file);
  input.files = transfer.files;
  const EventCtor = /** @type {any} */ (win).Event || Event;
  input.dispatchEvent(new EventCtor("change", { bubbles: true }));
}
