/**
 * Minimal ZIP / TAR readers for archive listing and comic/epub pages.
 * No third-party deps — covers the common local cases Luna needs.
 */
const ZIP_END_LENGTH = 22;
const ZIP_MAX_COMMENT = 0xffff;
const UTF8 = new TextDecoder("utf-8");

/**
 * @param {ArrayBuffer} buf
 * @returns {{ name: string, size: number, offset: number, compressedSize: number, method: number }[]}
 */
export function listZipEntries(buf) {
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);
  let eocd = -1;
  const start = bytes.length - ZIP_END_LENGTH;
  const end = Math.max(0, start - ZIP_MAX_COMMENT);
  for (let i = start; i >= end; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50 &&
        i + ZIP_END_LENGTH + view.getUint16(i + 20, true) === bytes.length) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("This zip file looks damaged.");
  const count = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  /** @type {{ name: string, size: number, offset: number, compressedSize: number, method: number }[]} */
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    if (view.getUint32(offset, true) !== 0x02014b50) break;
    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const size = view.getUint32(offset + 24, true);
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const nameBytes = bytes.subarray(offset + 46, offset + 46 + nameLen);
    const name = UTF8.decode(nameBytes);
    entries.push({ name, size, offset: localOffset, compressedSize, method });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/**
 * @param {ArrayBuffer} buf
 * @param {{ name: string, size: number, offset: number, compressedSize: number, method: number }} entry
 * @param {AbortSignal} [signal]
 * @returns {Promise<Uint8Array<ArrayBuffer>>}
 */
export async function readZipEntry(buf, entry, signal) {
  signal?.throwIfAborted();
  const view = new DataView(buf);
  if (view.getUint32(entry.offset, true) !== 0x04034b50) {
    throw new Error("This zip entry looks damaged.");
  }
  const nameLen = view.getUint16(entry.offset + 26, true);
  const extraLen = view.getUint16(entry.offset + 28, true);
  const dataStart = entry.offset + 30 + nameLen + extraLen;
  const compressed = new Uint8Array(buf, dataStart, entry.compressedSize);
  if (entry.method === 0) return compressed.slice();
  if (entry.method === 8) {
    if (typeof DecompressionStream === "undefined") {
      throw new Error("This browser cannot unpack zip compression.");
    }
    const stream = new Blob([compressed])
      .stream()
      .pipeThrough(new DecompressionStream("deflate-raw"), { signal });
    const ab = await new Response(stream).arrayBuffer();
    return new Uint8Array(ab);
  }
  throw new Error("This zip uses a compression type that Luna cannot open.");
}

/**
 * @param {ArrayBuffer} buf
 * @returns {{ name: string, size: number }[]}
 */
export function listTarEntries(buf) {
  const bytes = new Uint8Array(buf);
  /** @type {{ name: string, size: number }[]} */
  const entries = [];
  let offset = 0;
  while (offset + 512 <= bytes.length) {
    const block = bytes.subarray(offset, offset + 512);
    // An all-zero 512-byte block marks the end of the archive.
    if (!hasNonZero(block)) break;
    const name = asciiField(block, 0, 100).replace(/\0+$/, "");
    const sizeOctal = asciiField(block, 124, 12).trim();
    const size = parseInt(sizeOctal, 8) || 0;
    const typeFlag = block[156];
    if (name) {
      const isDir = typeFlag === 53 || name.endsWith("/");
      entries.push({
        name: isDir ? `${name.replace(/\/?$/, "/")}` : name,
        size,
      });
    }
    const next = offset + 512 + Math.ceil(size / 512) * 512;
    if (next <= offset) throw new Error("This tar entry looks damaged.");
    offset = next;
  }
  return entries;
}

/** @param {Uint8Array} block */
function hasNonZero(block) {
  for (let i = 0; i < block.length; i += 1) {
    if (block[i] !== 0) return true;
  }
  return false;
}

/**
 * @param {Uint8Array} block
 * @param {number} start
 * @param {number} len
 */
function asciiField(block, start, len) {
  let end = Math.min(block.length, start + len);
  for (let i = start; i < end; i += 1) {
    if (block[i] === 0) {
      end = i;
      break;
    }
  }
  if (end <= start) return "";
  let s = "";
  for (let i = start; i < end; i += 1) s += String.fromCharCode(block[i]);
  return s;
}

/** @param {string} name */
export function isImageEntryName(name) {
  return /\.(jpe?g|png|gif|webp|bmp)$/i.test(name) && !name.endsWith("/");
}
