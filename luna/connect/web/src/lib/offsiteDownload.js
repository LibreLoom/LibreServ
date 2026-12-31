import { MissingKeyError } from "@libreloom/ui/lib/offsite/offsiteFormat.js";
import { checkZipFits, ZipWriter, crc32 } from "./zip.js";
import { baseName, filesUnder } from "./offsiteTree.js";
import { saveBlob } from "./download.js";
import { emitDownloadProgress } from "./downloadProgress.js";
import { createPackPool } from "./packPool.js";

export { subscribeDownloadProgress } from "./downloadProgress.js";

/** @typedef {"reading" | "saving"} DownloadPhase */
/**
 * @typedef {object} DownloadProgress
 * @property {"file" | "folder"} kind
 * @property {string} name
 * @property {DownloadPhase} phase
 * @property {number} loadedBytes
 * @property {number} totalBytes
 * @property {number} filesDone
 * @property {number} filesTotal
 */
/**
 * @typedef {{ path: string, size: number, mtime: number,
 *   chunks: Array<{ id: string, pack: string, offset: number, len: number }> }} TreeEntry
 */
/** @typedef {{ entry: TreeEntry, parts: Uint8Array[], remaining: number }} FileJob */
/** @typedef {{ path: string, parts: Uint8Array[], mtime: number, size: number, crc: number }} ReadFile */

/**
 * How to open this version's packs, and the dedup key its chunks are named with. A private backup
 * reads its packs through its own private source with the private pack keys; a shared backup opens
 * each pack with whichever key version sealed it, so an older pack still opens after a new phrase
 * starts a new version.
 * @param {import("./offsiteSource.js").OffsiteSource} source
 * @param {import("./offsiteUnlock.js").OffsiteBackup} backup
 * @param {import("./offsiteUnlock.js").OffsiteVersion} version
 */
function sourceFor(source, backup, version) {
  if (backup.private) {
    const { source: privateSource, sealSecret, scope, dedupKey } = backup.private;
    return {
      getPack: privateSource.getPack,
      spec: /** @type {import("./packTask.js").UnwrapSpec} */ ({
        kind: "private",
        sealSecret,
        lunaId: source.lunaId,
        scope,
      }),
      dedupKey,
    };
  }
  // The dedup key comes from the file's own version. Packs may be sealed under any version we hold.
  const keys = backup.keys[version.keyVersion];
  if (!keys) throw new MissingKeyError();
  return {
    getPack: source.getPack,
    spec: /** @type {import("./packTask.js").UnwrapSpec} */ ({
      kind: "backup",
      keys: Object.entries(backup.keys).map(([heldVersion, held]) => ({
        version: Number(heldVersion),
        key: held.key,
      })),
    }),
    dedupKey: keys.dedupKey,
  };
}

/**
 * Decrypt `files` and hand each one to `sink` the moment all its chunks are read, so a caller can
 * write it into a zip straight away instead of holding the whole backup in memory.
 *
 * Every pack is fetched, opened and checked once, no matter how many files it feeds. Packs are read
 * a few at a time by `packPool`, which keeps the hashing and decryption off the main thread.
 *
 * Files arrive in whatever order their packs finish, not tree order.
 * @param {{ source: import("./offsiteSource.js").OffsiteSource,
 *   backup: import("./offsiteUnlock.js").OffsiteBackup,
 *   version: import("./offsiteUnlock.js").OffsiteVersion,
 *   files: TreeEntry[],
 *   sink: (file: ReadFile) => void,
 *   onRead: (loadedBytes: number, filesDone: number) => void }} opts
 */
async function readFiles({ source, backup, version, files, sink, onRead }) {
  const { getPack, spec, dedupKey } = sourceFor(source, backup, version);

  // One job per file. A file is ready when every one of its chunks has arrived.
  /** @type {FileJob[]} */
  const order = files.map((entry) => ({
    entry,
    parts: new Array(entry.chunks.length),
    remaining: entry.chunks.length,
  }));
  /** Where each chunk has to land: one entry per use, with the file and the chunk's position in it.
   *  @type {Map<string, Array<{ job: FileJob, index: number }>>} */
  const waiting = new Map();
  /** Chunks to read from each pack, with their length. @type {Map<string, Map<string, number>>} */
  const packs = new Map();

  /** @param {FileJob} job */
  function complete(job) {
    let size = 0;
    let crc = 0;
    for (const part of job.parts) {
      size += part.byteLength;
      crc = crc32(part, crc);
    }
    sink({ path: job.entry.path, parts: job.parts, mtime: job.entry.mtime, size, crc });
    // Dropping the parts is what releases the memory: the sink keeps what it needs.
    job.parts = [];
  }

  for (const job of order) {
    for (const [index, chunk] of job.entry.chunks.entries()) {
      const waitingOn = waiting.get(chunk.id);
      if (waitingOn) waitingOn.push({ job, index });
      else waiting.set(chunk.id, [{ job, index }]);
      const needed = packs.get(chunk.pack);
      if (needed) needed.set(chunk.id, chunk.len);
      else packs.set(chunk.pack, new Map([[chunk.id, chunk.len]]));
    }
  }

  let filesDone = 0;
  let loadedBytes = 0;
  // An empty file has nothing to wait for.
  for (const job of order) {
    if (job.remaining === 0) {
      complete(job);
      filesDone += 1;
    }
  }
  const totalBytes = order.reduce((sum, job) => sum + Math.max(0, Number(job.entry.size) || 0), 0);
  onRead(Math.min(loadedBytes, totalBytes), filesDone);

  const pool = createPackPool({ getPack, spec, dedupKey });
  /** @type {Error | null} */
  let failure = null;
  try {
    const reads = [...packs].map(([packId, wanted]) =>
      pool.read(
        packId,
        [...wanted].map(([id, len]) => ({ id, len })),
      ).then(
        (chunks) => {
          if (failure) return;
          for (const chunk of chunks) {
            loadedBytes += chunk.bytes.byteLength;
            for (const { job, index } of waiting.get(chunk.id) ?? []) {
              job.parts[index] = chunk.bytes;
              job.remaining -= 1;
              if (job.remaining === 0) {
                complete(job);
                filesDone += 1;
              }
            }
            waiting.delete(chunk.id);
          }
          onRead(Math.min(loadedBytes, totalBytes), filesDone);
        },
        (error) => {
          if (failure) return;
          failure = error instanceof Error ? error : new Error(String(error));
          void pool.dispose();
        },
      ),
    );
    await Promise.all(reads);
  } finally {
    await pool.dispose();
  }
  if (failure) throw failure;
}

/**
 * Decrypt one file of one version and save it under its own name.
 * @param {import("./offsiteSource.js").OffsiteSource} source
 * @param {import("./offsiteUnlock.js").OffsiteBackup} backup
 * @param {import("./offsiteUnlock.js").OffsiteVersion} version
 * @param {TreeEntry} entry
 * @param {(progress: DownloadProgress) => void} [onProgress]
 */
export async function downloadFile(source, backup, version, entry, onProgress) {
  const name = baseName(entry.path);
  const totalBytes = Math.max(0, Number(entry.size) || 0);
  /** @param {DownloadPhase} phase @param {number} loadedBytes @param {number} filesDone */
  const report = (phase, loadedBytes, filesDone) => {
    const progress = {
      kind: /** @type {"file"} */ ("file"),
      name,
      phase,
      loadedBytes,
      totalBytes,
      filesDone,
      filesTotal: 1,
    };
    onProgress?.(progress);
    emitDownloadProgress(progress);
  };
  report("reading", 0, 0);
  /** @type {ReadFile | null} */
  let read = null;
  await readFiles({
    source,
    backup,
    version,
    files: [entry],
    sink: (file) => {
      read = file;
    },
    onRead: (loadedBytes, filesDone) => report("reading", Math.min(loadedBytes, totalBytes), filesDone),
  });
  if (!read) throw new Error("Part of this backup can't be read. It may be damaged.");
  report("saving", totalBytes, 1);
  saveBlob(new Blob(/** @type {BlobPart[]} */ (/** @type {unknown} */ (read.parts))), name);
}

/** A zip entry name must be a plain relative path: no "..", no leading "/", no backslash. */
function isSafeZipPath(path) {
  return !path.startsWith("/") && !path.includes("\\") && !path.split("/").includes("..");
}

/**
 * Decrypt every file under `folder` ("" = whole backup) into one zip named "<folder name or backup name>.zip".
 * Calls checkZipFits before fetching anything; ZipTooBigError's message is the copy shown to the person.
 * @param {import("./offsiteSource.js").OffsiteSource} source
 * @param {import("./offsiteUnlock.js").OffsiteBackup} backup
 * @param {import("./offsiteUnlock.js").OffsiteVersion} version
 * @param {TreeEntry[]} entries
 * @param {string} folder
 * @param {(progress: DownloadProgress) => void} [onProgress]
 */
export async function downloadFolder(source, backup, version, entries, folder, onProgress) {
  const relative = (/** @type {string} */ path) => (folder ? path.slice(folder.length + 1) : path);
  const under = /** @type {TreeEntry[]} */ (filesUnder(entries, folder)).filter((entry) =>
    isSafeZipPath(relative(entry.path)),
  );
  checkZipFits(under.map((entry) => ({ path: relative(entry.path), size: entry.size })));

  const name = folder ? baseName(folder) : backup.name;
  const totalBytes = under.reduce((sum, entry) => sum + Math.max(0, Number(entry.size) || 0), 0);
  const filesTotal = under.length;
  const zip = new ZipWriter();

  /** @param {DownloadPhase} phase @param {number} loaded @param {number} done */
  const report = (phase, loaded, done) => {
    const progress = {
      kind: /** @type {"folder"} */ ("folder"),
      name,
      phase,
      loadedBytes: loaded,
      totalBytes,
      filesDone: done,
      filesTotal,
    };
    onProgress?.(progress);
    emitDownloadProgress(progress);
  };
  report("reading", 0, 0);

  await readFiles({
    source,
    backup,
    version,
    files: under,
    // Each file goes into the archive as it arrives, so memory holds one pack's worth, not a backup.
    sink: (file) => zip.add({ path: relative(file.path), parts: file.parts, mtime: file.mtime, size: file.size, crc: file.crc }),
    onRead: (loadedBytes, filesDone) => report("reading", Math.min(loadedBytes, totalBytes), filesDone),
  });
  report("saving", totalBytes, filesTotal);
  saveBlob(zip.finish(), `${name}.zip`);
}
