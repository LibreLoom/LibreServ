import { MissingKeyError, makePackReaderForVersions, makePackReaderWith, readFile } from "@libreloom/ui/lib/cloud/cloudFormat.js";
import { privateUnwrap } from "@libreloom/ui/lib/cloud/cloudPrivate.js";
import { checkZipFits, buildZip } from "./zip.js";
import { baseName, filesUnder } from "./cloudTree.js";
import { saveBlob } from "./download.js";
import { emitDownloadProgress } from "./downloadProgress.js";

export { subscribeDownloadProgress } from "./downloadProgress.js";

/** @typedef {"reading" | "packing" | "saving"} DownloadPhase */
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
 * The pack reader and dedup key for one version. A private backup reads its packs through its own
 * private source with the private pack keys; a shared backup opens each pack with whichever key
 * version sealed it, so an older pack still opens after a new phrase starts a new version.
 * @param {import("./cloudSource.js").CloudSource} source
 * @param {import("./cloudUnlock.js").CloudBackup} backup
 * @param {import("./cloudUnlock.js").CloudVersion} version
 */
function readerFor(source, backup, version) {
  if (backup.private) {
    const { source: privateSource, sealSecret, scope, dedupKey } = backup.private;
    const unwrapKey = privateUnwrap(sealSecret, privateSource.lunaId, scope);
    return { reader: makePackReaderWith(privateSource.getPack, unwrapKey), dedupKey };
  }
  // The dedup key comes from the file's own version. Packs may be sealed under any version we hold.
  const keys = backup.keys[version.keyVersion];
  if (!keys) throw new MissingKeyError();
  return { reader: makePackReaderForVersions(source.getPack, backup.keys), dedupKey: keys.dedupKey };
}

/**
 * Decrypt one file of one version and save it under its own name.
 * @param {import("./cloudSource.js").CloudSource} source
 * @param {import("./cloudUnlock.js").CloudBackup} backup
 * @param {import("./cloudUnlock.js").CloudVersion} version
 * @param {{ path: string, size: number, mtime: number, chunks: Array<{ id: string, pack: string, offset: number, len: number }> }} entry
 * @param {(progress: DownloadProgress) => void} [onProgress]
 */
export async function downloadFile(source, backup, version, entry, onProgress) {
  const { reader, dedupKey } = readerFor(source, backup, version);
  const name = baseName(entry.path);
  const totalBytes = Math.max(0, Number(entry.size) || 0);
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
  try {
    const blob = await readFile(entry, reader, dedupKey, (loaded) => {
      report("reading", Math.min(totalBytes, Math.max(0, loaded)), 0);
    });
    report("saving", totalBytes, 1);
    saveBlob(blob, name);
  } finally {
    await reader.dispose();
  }
}

/** A zip entry name must be a plain relative path: no "..", no leading "/", no backslash. */
function isSafeZipPath(path) {
  return !path.startsWith("/") && !path.includes("\\") && !path.split("/").includes("..");
}

/**
 * Decrypt every file under `folder` ("" = whole backup) into one zip named "<folder name or backup name>.zip".
 * Calls checkZipFits before fetching anything; ZipTooBigError's message is the copy shown to the person.
 * @param {import("./cloudSource.js").CloudSource} source
 * @param {import("./cloudUnlock.js").CloudBackup} backup
 * @param {import("./cloudUnlock.js").CloudVersion} version
 * @param {Array<{ path: string, size: number, mtime: number, chunks: Array<{ id: string, pack: string, offset: number, len: number }> }>} entries
 * @param {string} folder
 * @param {(progress: DownloadProgress) => void} [onProgress]
 */
export async function downloadFolder(source, backup, version, entries, folder, onProgress) {
  const relative = (/** @type {string} */ path) => (folder ? path.slice(folder.length + 1) : path);
  const under = /** @type {typeof entries} */ (filesUnder(entries, folder)).filter((entry) =>
    isSafeZipPath(relative(entry.path)),
  );
  checkZipFits(under.map((entry) => ({ path: relative(entry.path), size: entry.size })));

  const name = folder ? baseName(folder) : backup.name;
  const totalBytes = under.reduce((sum, entry) => sum + Math.max(0, Number(entry.size) || 0), 0);
  const filesTotal = under.length;
  let loadedBytes = 0;
  let filesDone = 0;

  /** @param {DownloadPhase} phase @param {number} loaded @param {number} done @param {number} [totalFiles] */
  const report = (phase, loaded, done, totalFiles = filesTotal) => {
    const progress = {
      kind: /** @type {"folder"} */ ("folder"),
      name,
      phase,
      loadedBytes: loaded,
      totalBytes,
      filesDone: done,
      filesTotal: totalFiles,
    };
    onProgress?.(progress);
    emitDownloadProgress(progress);
  };
  report("reading", 0, 0);

  const { reader, dedupKey } = readerFor(source, backup, version);
  try {
    // Read in pack order so each 32 MiB pack is fetched once, then put the files back in tree order for the zip.
    const packOf = (entry) => entry.chunks[0]?.pack ?? "";
    const byPack = [...under].sort((a, b) => packOf(a).localeCompare(packOf(b)) || a.path.localeCompare(b.path));
    const dataByPath = new Map();
    for (const entry of byPack) {
      const entrySize = Math.max(0, Number(entry.size) || 0);
      const data = await readFile(entry, reader, dedupKey, (fileLoaded) => {
        const portion = Math.min(entrySize, Math.max(0, fileLoaded));
        report("reading", loadedBytes + portion, filesDone);
      });
      dataByPath.set(entry.path, data);
      loadedBytes += entrySize;
      filesDone += 1;
      report("reading", loadedBytes, filesDone);
    }
    const files = under.map((entry) => ({
      path: relative(entry.path),
      data: dataByPath.get(entry.path),
      mtime: entry.mtime,
    }));
    report("packing", totalBytes, 0);
    const zip = await buildZip(files, (done, total) => report("packing", totalBytes, done, total));
    report("saving", totalBytes, filesTotal);
    saveBlob(zip, `${name}.zip`);
  } finally {
    await reader.dispose();
  }
}
