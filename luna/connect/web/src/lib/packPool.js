// Reads packs for a download: a few at a time, in Web Workers when the browser has them, so the
// hashing and decryption of an 8 MiB pack never blocks the tab. Each pack is fetched, opened and
// checked once, no matter how many files it feeds.
import { readPackChunks } from "./packTask.js";

/** More than this many packs at once costs memory (a whole pack each) without gaining speed. */
const MAX_PACKS_AT_ONCE = 3;
/** The stopped-early copy for work a failed download no longer needs. */
const STOPPED = "This download was stopped.";

/** How many packs to read side by side on this device. */
function defaultConcurrency() {
  const cores = typeof navigator !== "undefined" ? Number(navigator.hardwareConcurrency) || 0 : 0;
  // A small phone runs two; past three the network is the limit, not the cipher, and each pack in
  // flight holds its own copy of the bytes.
  return cores > 4 ? MAX_PACKS_AT_ONCE : 2;
}

/**
 * A pool that turns one pack into the chunks a download needs.
 * @param {{
 *   getPack: (packId: string) => Promise<Uint8Array>,
 *   spec: import("./packTask.js").UnwrapSpec,
 *   dedupKey: Uint8Array,
 *   concurrency?: number,
 * }} opts
 */
export function createPackPool({ getPack, spec, dedupKey, concurrency }) {
  const size = Math.max(1, Math.min(concurrency || defaultConcurrency(), MAX_PACKS_AT_ONCE));
  /** @typedef {{ id: number, packId: string, chunks: import("./packTask.js").ChunkRef[],
   *   resolve: (chunks: Array<{ id: string, bytes: Uint8Array }>) => void, reject: (error: Error) => void }} Job */
  /** @typedef {{ worker: Worker | null, current: Job | null }} Slot */
  /** @type {Slot[]} */
  const slots = [];
  /** @type {Job[]} */
  const waiting = [];
  /** Workers are skipped for good once one cannot load: tests, and a page whose policy refuses them. */
  let inline = typeof Worker !== "function";
  let stopped = false;
  let nextId = 1;

  /** @param {unknown} error */
  const asError = (error) => (error instanceof Error ? error : new Error(String(error)));

  /** Finish a job and free its slot. @param {Slot} slot @param {Job} job @param {unknown} error */
  function settle(slot, job, error) {
    slot.current = null;
    if (error) job.reject(asError(error));
    pump();
  }

  /** Run a job here, on the main thread. @param {Slot} slot @param {Job} job */
  async function runHere(slot, job) {
    let bytes;
    try {
      bytes = await getPack(job.packId);
    } catch (error) {
      settle(slot, job, error);
      return;
    }
    if (stopped) {
      settle(slot, job, new Error(STOPPED));
      return;
    }
    try {
      const chunks = await readPackChunks({ packId: job.packId, bytes, spec, dedupKey, chunks: job.chunks });
      job.resolve(chunks);
      settle(slot, job, null);
    } catch (error) {
      settle(slot, job, error);
    }
  }

  /** Stop using workers, and finish everything in flight here instead. */
  function fallBackToInline() {
    if (stopped || inline) return;
    inline = true;
    const inFlight = [];
    for (const slot of slots) {
      slot.worker?.terminate();
      if (slot.current) inFlight.push(slot.current);
      slot.current = null;
    }
    slots.length = 0;
    for (const job of inFlight) {
      const slot = { worker: null, current: job };
      slots.push(slot);
      void runHere(slot, job);
    }
    pump();
  }

  /** @param {Slot} slot */
  function makeWorker(slot) {
    const worker = new Worker(new URL("./backupWorker.js", import.meta.url), { type: "module" });
    worker.onmessage = (event) => {
      const job = slot.current;
      if (!job || job.id !== event.data.id) return;
      const { ok, chunks, message, missingKey } = event.data;
      slot.current = null;
      if (ok) {
        job.resolve(chunks || []);
        pump();
        return;
      }
      const error = new Error(message || "This backup could not be read.");
      if (missingKey) error.name = "MissingKeyError";
      job.reject(error);
      pump();
    };
    // A worker that cannot load or that crashes means this page cannot use workers at all.
    worker.onerror = () => fallBackToInline();
    slot.worker = worker;
  }

  /** A slot with nothing running, opening a worker if there is room. @returns {Slot | null} */
  function freeSlot() {
    for (const slot of slots) if (!slot.current) return slot;
    if (slots.length >= size) return null;
    /** @type {Slot} */
    const slot = { worker: null, current: null };
    if (!inline) {
      try {
        makeWorker(slot);
      } catch {
        inline = true;
      }
    }
    slots.push(slot);
    return slot;
  }

  /** @param {Slot} slot @param {Job} job */
  async function start(slot, job) {
    slot.current = job;
    if (!slot.worker) {
      await runHere(slot, job);
      return;
    }
    let bytes;
    try {
      bytes = await getPack(job.packId);
    } catch (error) {
      settle(slot, job, error);
      return;
    }
    if (stopped) {
      settle(slot, job, new Error(STOPPED));
      return;
    }
    // The ciphertext is not needed on this thread again, so hand the buffer over instead of copying.
    slot.worker.postMessage(
      { id: job.id, task: { packId: job.packId, bytes, spec, dedupKey, chunks: job.chunks } },
      /** @type {Transferable[]} */ (/** @type {unknown} */ ([bytes.buffer])),
    );
  }

  function pump() {
    if (stopped) return;
    while (waiting.length > 0) {
      const slot = freeSlot();
      if (!slot) return;
      void start(slot, /** @type {Job} */ (waiting.shift()));
    }
  }

  return {
    /**
     * Read one pack and return the chunks asked for, waiting for a turn if the pool is busy.
     * @param {string} packId
     * @param {import("./packTask.js").ChunkRef[]} chunks
     * @returns {Promise<Array<{ id: string, bytes: Uint8Array }>>}
     */
    read(packId, chunks) {
      return new Promise((resolve, reject) => {
        if (stopped) {
          reject(new Error(STOPPED));
          return;
        }
        /** @type {Job} */
        const job = { id: nextId++, packId, chunks, resolve, reject };
        waiting.push(job);
        pump();
      });
    },

    /** Stop reading, settling everything still waiting or in flight. */
    async dispose() {
      if (stopped) return;
      stopped = true;
      for (const job of waiting.splice(0)) job.reject(new Error(STOPPED));
      for (const slot of slots) {
        slot.worker?.terminate();
        slot.current?.reject(new Error(STOPPED));
        slot.current = null;
      }
      slots.length = 0;
    },
  };
}
