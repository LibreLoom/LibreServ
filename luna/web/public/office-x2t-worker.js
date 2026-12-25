// x2t.wasm worker: OOXML <-> Editor.bin conversion, off the main thread.
//
// This file is served from inside the pack at /eurooffice/x2t/ — the x2t
// build's own locateFile resolves "x2t.wasm" relative to the worker script's
// directory, so keeping them side-by-side is what makes the wasm load work.
// x2t.js is a classic (non-modularized) emscripten build: it populates a
// global `Module` object, which must exist before importScripts runs.
/* global importScripts */

// Derive the pack root from this worker's own URL (/eurooffice/<ver>/x2t/...
// or /eurooffice/x2t/...) so fonts-manifest.json and core-fonts/* stay pinned
// to the same pack version as the worker.
const PACK = (() => {
  try {
    return new URL("..", self.location.href).pathname.replace(/\/$/, "") || "/eurooffice";
  } catch {
    return "/eurooffice";
  }
})();

let failReady = () => {};
let fatalError = null;
function reportFatal(reason) {
  if (fatalError) return;
  const msg =
    reason && typeof reason === "object" && "message" in reason && reason.message
      ? String(reason.message)
      : String(reason || "x2t failed to start");
  fatalError = new Error(msg);
  failReady(fatalError);
  self.postMessage({ id: -1, ok: false, error: msg });
}

self.Module = {
  onRuntimeInitialized: () => {},
  onAbort: (what) => reportFatal(what),
};
const readyP = new Promise((resolve, reject) => {
  self.Module.onRuntimeInitialized = resolve;
  failReady = reject;
});
// Avoid unhandledrejection noise if WASM boot fails before a message arrives.
readyP.catch(() => {});
self.addEventListener("unhandledrejection", (ev) => {
  reportFatal(ev.reason);
});
self.addEventListener("error", (ev) => {
  reportFatal(ev.error || ev.message);
});
try {
  importScripts("x2t.js");
} catch (err) {
  reportFatal(err);
}
const x2t = self.Module;

function ensureDirs() {
  for (const d of ["/working", "/working/media", "/working/fonts", "/working/themes"]) {
    try {
      x2t.FS.mkdir(d);
    } catch {
      /* exists */
    }
  }
}

let fontsLoaded = false;
async function loadFonts() {
  if (fontsLoaded) return;
  // The install script writes fonts-manifest.json next to the pack: a list of
  // TTF paths relative to /eurooffice/. Missing manifest -> conversion still
  // works for simple docx, so tolerate 404s.
  let list = [];
  try {
    const res = await fetch(`${PACK}/fonts-manifest.json`, { credentials: "same-origin" });
    if (res.ok) list = await res.json();
  } catch {
    list = [];
  }
  // Several fonts at once: one at a time left the connection idle between
  // each of the ~180 files.
  let next = 0;
  const pull = async () => {
    while (next < list.length) {
      const rel = list[next++];
      try {
        const res = await fetch(`${PACK}/${rel}`, { credentials: "same-origin" });
        if (!res.ok) continue;
        x2t.FS.writeFile(`/working/fonts/${rel.split("/").pop()}`, new Uint8Array(await res.arrayBuffer()));
      } catch {
        /* skip unreadable font */
      }
    }
  };
  await Promise.all(Array.from({ length: 6 }, pull));
  fontsLoaded = true;
}

function cleanWork() {
  const wipe = (dir) => {
    for (const f of x2t.FS.readdir(dir)) {
      if (f === "." || f === "..") continue;
      const p = `${dir}/${f}`;
      try {
        x2t.FS.unlink(p);
      } catch {
        try {
          x2t.FS.rmdir(p);
        } catch {
          /* keep */
        }
      }
    }
  };
  wipe("/working");
  ensureDirs();
}

/**
 * Read the ZIP central directory so we can prove the converted OOXML/ODF
 * package still carries every media part its relationships reference. x2t
 * exits 0 even when an image input was missing, writing a package with
 * dangling `../media/...` relationships — never let that overwrite the file.
 */
function zipEntries(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  const floor = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= floor; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const count = view.getUint16(eocd + 10, true);
  let off = view.getUint32(eocd + 16, true);
  const entries = new Map();
  for (let n = 0; n < count; n++) {
    if (off + 46 > bytes.length || view.getUint32(off, true) !== 0x02014b50) {
      return null;
    }
    const method = view.getUint16(off + 10, true);
    const compSize = view.getUint32(off + 20, true);
    const nameLen = view.getUint16(off + 28, true);
    const extraLen = view.getUint16(off + 30, true);
    const commentLen = view.getUint16(off + 32, true);
    const localOff = view.getUint32(off + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(off + 46, off + 46 + nameLen));
    entries.set(name, { method, compSize, localOff });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function readZipText(bytes, entry) {
  if (!entry) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const lo = entry.localOff;
  if (lo + 30 > bytes.length || view.getUint32(lo, true) !== 0x04034b50) return null;
  const nameLen = view.getUint16(lo + 26, true);
  const extraLen = view.getUint16(lo + 28, true);
  const start = lo + 30 + nameLen + extraLen;
  const raw = bytes.subarray(start, start + entry.compSize);
  if (entry.method === 0) return new TextDecoder().decode(raw);
  if (entry.method === 8) {
    if (typeof DecompressionStream !== "function") return null;
    try {
      const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
      return await new Response(stream).text();
    } catch {
      return null;
    }
  }
  return null;
}

function resolveZipTarget(fromEntry, target) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("/")) return null;
  const base = fromEntry.split("/").slice(0, -2);
  const parts = base.concat(target.split("/"));
  const out = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/");
}

async function validateZipMedia(bytes) {
  if (!(bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b)) {
    // RTF / plain text have no package relationships or media parts.
    return;
  }
  const entries = zipEntries(bytes);
  if (!entries) {
    throw new Error("the converted document is not a readable package");
  }
  const missing = new Set();
  for (const [name, entry] of entries) {
    if (!name.endsWith(".rels")) continue;
    const text = await readZipText(bytes, entry);
    if (text == null) {
      throw new Error("the converted document's image links could not be checked");
    }
    const related = /<Relationship\b[^>]*\bTarget="([^"]+)"/g;
    let match;
    while ((match = related.exec(text))) {
      const target = match[1];
      if (!target.includes("media/")) continue;
      const resolved = resolveZipTarget(name, target);
      if (resolved && !entries.has(resolved)) missing.add(resolved);
    }
  }
  const manifest = entries.get("META-INF/manifest.xml");
  if (manifest) {
    const text = await readZipText(bytes, manifest);
    if (text == null) {
      throw new Error("the converted document's image links could not be checked");
    }
    const entriesRe = /\bfull-path="([^"]+)"/g;
    let match;
    while ((match = entriesRe.exec(text))) {
      const target = match[1];
      if (target.startsWith("Pictures/") && !entries.has(target)) missing.add(target);
    }
  }
  if (missing.size > 0) {
    throw new Error(`the converted document is missing image data (${[...missing].join(", ")})`);
  }
}

function convert(inputBytes, inName, outName, inputMedia) {
  cleanWork();
  const params =
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<TaskQueueDataConvert xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">' +
    "<m_sFontDir>/working/fonts/</m_sFontDir>" +
    "<m_sThemeDir>/working/themes</m_sThemeDir>" +
    `<m_sFileFrom>/working/${inName}</m_sFileFrom>` +
    `<m_sFileTo>/working/${outName}</m_sFileTo>` +
    "<m_bIsNoBase64>false</m_bIsNoBase64>" +
    "<m_nCsvTxtEncoding>46</m_nCsvTxtEncoding>" +
    "<m_nCsvDelimiter>4</m_nCsvDelimiter>" +
    "</TaskQueueDataConvert>";
  try {
    x2t.FS.writeFile("/working/params.xml", params);
    x2t.FS.writeFile(`/working/${inName}`, inputBytes);
    // Existing bundle media (including pasted images) lives in `/working/media`
    // next to Editor.bin, where x2t resolves the image names the document
    // model references when writing the user's format back out.
    if (inputMedia && typeof inputMedia === "object") {
      for (const [rawName, rawBytes] of Object.entries(inputMedia)) {
        let name = String(rawName || "");
        if (name.startsWith("media/")) name = name.slice("media/".length);
        if (
          !name ||
          name === "." ||
          name === ".." ||
          name.includes("/") ||
          name.includes("\\")
        ) {
          continue;
        }
        if (!rawBytes || typeof rawBytes.byteLength !== "number" || rawBytes.byteLength === 0) {
          continue;
        }
        x2t.FS.writeFile(`/working/media/${name}`, new Uint8Array(rawBytes));
      }
    }
  } catch (e) {
    throw new Error(`fs-write ${e && e.errno}: ${e && e.message}`);
  }
  const code = x2t.ccall("main1", "number", ["string"], ["/working/params.xml"]);
  if (code !== 0) throw new Error(`x2t exit ${code}`);
  const out = x2t.FS.readFile(`/working/${outName}`);
  const media = {};
  try {
    for (const f of x2t.FS.readdir("/working/media")) {
      if (f === "." || f === "..") continue;
      media[f] = x2t.FS.readFile(`/working/media/${f}`);
    }
  } catch {
    /* no media */
  }
  return { out, media };
}

self.onmessage = async (e) => {
  const { id, op, inName, outName, input, media } = e.data || {};
  try {
    if (fatalError) throw fatalError;
    await readyP;
    if (fatalError) throw fatalError;
    ensureDirs();
    if (op !== "convert") throw new Error("bad op");
    // Fonts are ~100 MB over the network and none of the verified formats
    // need them to convert (x2tFormats.test.js runs without any), so they
    // are only fetched as a retry if a conversion fails.
    let res;
    try {
      res = convert(new Uint8Array(input), inName, outName, media);
    } catch (firstErr) {
      await loadFonts();
      try {
        res = convert(new Uint8Array(input), inName, outName, media);
      } catch {
        throw firstErr;
      }
    }
    await validateZipMedia(res.out);
    const { out, media: outMedia } = res;
    const transfer = [out.buffer, ...Object.values(outMedia).map((m) => m.buffer)];
    self.postMessage({ id, ok: true, out, media: outMedia }, transfer);
  } catch (err) {
    const detail =
      err && err.message
        ? err.message
        : typeof err === "object"
          ? JSON.stringify(err).slice(0, 500)
          : String(err);
    self.postMessage({ id, ok: false, error: detail });
  }
};
