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
