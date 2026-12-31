// Reads one pack and hands back the chunks a download asked for. This is the whole per-pack cost of
// a download: hash, decrypt, and check each chunk against its id. It runs in a Web Worker so a big
// download never freezes the tab, and several packs run side by side on different cores.
//
// The same function runs inline when the browser has no Worker (tests, or a worker refused by a
// policy), so there is one implementation of the format and not two.
import { hexToBytes } from "@noble/hashes/utils.js";
import { hmacSha256Hex } from "@libreloom/ui/lib/offsite/backupCrypto.js";
import { CHANGED, DAMAGED, openPackWith, unwrapWithAnyKey } from "@libreloom/ui/lib/offsite/offsiteFormat.js";
import { privateUnwrap } from "@libreloom/ui/lib/offsite/offsitePrivate.js";

/**
 * @typedef {{ kind: "backup", keys: Array<{ version: number, key: Uint8Array }> }
 *   | { kind: "private", sealSecret: Uint8Array, lunaId: string, scope: string }} UnwrapSpec
 * @typedef {{ id: string, len: number }} ChunkRef
 */

/**
 * The pack-key unwrap for a backup: a private backup unwraps with its own scope key, a shared one
 * tries every key version it holds, newest first, because older packs keep the key they were
 * sealed under. Throws MissingKeyError when none of them opens the pack.
 * @param {UnwrapSpec} spec
 * @returns {(wrapped: Uint8Array) => Uint8Array}
 */
export function unwrapFor(spec) {
  if (spec.kind === "private") {
    return privateUnwrap(spec.sealSecret, spec.lunaId, spec.scope);
  }
  const newestFirst = [...spec.keys]
    .sort((a, b) => b.version - a.version)
    .map((entry) => entry.key);
  return unwrapWithAnyKey(newestFirst);
}

/**
 * Open one pack and return the plain bytes of the chunks asked for. Every chunk is checked against
 * its id before it is returned, so a changed pack never produces a changed file.
 * @param {{ packId: string, bytes: Uint8Array, spec: UnwrapSpec, dedupKey: Uint8Array, chunks: ChunkRef[] }} task
 * @returns {Promise<Array<{ id: string, bytes: Uint8Array }>>}
 */
export async function readPackChunks({ packId, bytes, spec, dedupKey, chunks }) {
  const pack = await openPackWith(bytes, packId, unwrapFor(spec));
  try {
    const out = [];
    for (const ref of chunks) {
      const plain = pack.chunk(hexToBytes(ref.id));
      if (!plain || plain.length !== ref.len) throw new Error(DAMAGED);
      if ((await hmacSha256Hex(dedupKey, plain)) !== ref.id) throw new Error(CHANGED);
      out.push({ id: ref.id, bytes: plain });
    }
    return out;
  } finally {
    pack.dispose();
  }
}
