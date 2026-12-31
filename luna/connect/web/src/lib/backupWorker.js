// Worker entry: read one pack per message and post its chunks back. See packTask.js for the work and
// packPool.js for the main thread that drives it.
import { MissingKeyError } from "@libreloom/ui/lib/offsite/offsiteFormat.js";
import { readPackChunks } from "./packTask.js";

/** The worker's own scope. DOM types do not describe it, and a worker is not a window. */
const scope = /** @type {{ postMessage: (message: unknown, transfer?: Transferable[]) => void,
 *   onmessage: ((event: MessageEvent) => void) | null }} */ (/** @type {unknown} */ (self));

scope.onmessage = async (event) => {
  const { id, task } = event.data;
  try {
    const chunks = await readPackChunks(task);
    /** @type {Transferable[]} */
    const transfer = chunks.map((chunk) => /** @type {Transferable} */ (/** @type {unknown} */ (chunk.bytes.buffer)));
    scope.postMessage({ id, ok: true, chunks }, transfer);
  } catch (error) {
    scope.postMessage({
      id,
      ok: false,
      message: error instanceof Error ? error.message : String(error),
      missingKey: error instanceof MissingKeyError,
    });
  }
};
