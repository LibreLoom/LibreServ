/** EuroOffice client-side editing: DocsAPI load, x2t.wasm conversion, bundle IO.
 *
 * The stock editor pack runs entirely in the browser. `x2t.wasm` (served from
 * the pack) converts OOXML files to the editor's internal `Editor.bin` on the
 * client, and lunad's docstorage socket relays co-editing traffic. No Document
 * Server is involved: `document.url` in the editor config is never fetched.
 *
 * There is no pre-flight probe: a missing pack is discovered when the DocsAPI
 * script fails to load (or serves HTML without `window.DocsAPI`).
 */

import { apiFetch, putBinary } from "../../../lib/api.js";
import { listZipEntries, readZipEntry } from "../../../lib/archiveReader.js";
import { OFFICE_FORMATS, OFFICE_SAVE_EXT, fileExtension } from "../../../lib/fileKinds.js";
import { joinPath } from "../../../lib/paths.js";
import { driveSource } from "../../../lib/fileSource.jsx";
import {
  downloadEuroOfficeImages,
  downloadEuroOfficePdf,
  euroOfficeImageFormat,
  isEuroOfficePdfFileType,
  printEuroOfficePages,
} from "./euroOfficePrint.js";

export const EUROOFFICE_API_SRC = "/eurooffice/web-apps/apps/api/documents/api.js";
// The worker lives inside the pack: x2t.js resolves x2t.wasm relative to the
// worker script's directory, so they must sit side by side.
const WORKER_SRC = "/eurooffice/x2t/office-x2t-worker.js";

const LUNA_UNREACHABLE =
  "Couldn't reach Luna. Check this device's connection and try again.";

/**
 * Thrown when the EuroOffice pack itself can't be used — missing entirely
 * or missing pieces. FileViewer swaps in its install card for this instead
 * of the open-error card, so "the pack isn't here" never reads as "the
 * file is broken".
 */
export class EuroOfficeUnavailableError extends Error {
  constructor(message = "The EuroOffice pack is not installed on this Luna.") {
    super(message);
    this.name = "EuroOfficeUnavailableError";
  }
}

const PACK_PROBE_TIMEOUT_MS = 5_000;
const DOCS_API_LOAD_TIMEOUT_MS = 30_000;

/**
 * HEAD-probe a pack asset. Without the pack dir, lunad never mounts the
 * /eurooffice route and every pack path falls through to the SPA fallback —
 * which answers 200 text/html — so the content type, not the status, says
 * whether the file is really there. Only a real 404 or the SPA HTML fallback
 * counts as `"missing"`; transient 5xx responses and aborted/timed-out probes
 * count as `"unreachable"` so a brief outage never spends the pack-roll retry
 * or surfaces the missing-pack card.
 * @param {string} src
 * @param {number} [timeoutMs]
 * @returns {Promise<"present" | "missing" | "unreachable">}
 */
async function packAssetState(src, timeoutMs = PACK_PROBE_TIMEOUT_MS) {
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const res = await apiFetch(src, {
      method: "HEAD",
      cache: "no-store",
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
    const type = res.headers.get("content-type") || "";
    if (res.ok && /javascript|wasm|octet-stream/i.test(type)) return "present";
    if (res.status === 404 || (res.ok && /text\/html/i.test(type))) return "missing";
    return "unreachable";
  } catch {
    return "unreachable";
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Probe a versioned DocsAPI URL bypassing browser HTTP cache with a short
 * deadline. Returns `false` only when lunad answers 404 or the SPA HTML
 * fallback; transient 5xx responses and network/timeout failures return `true`
 * so temporary outages are not misclassified as a pack upgrade.
 * @param {string} src
 * @param {number} [timeoutMs]
 */
export async function isEuroOfficeApiUrlCurrent(src, timeoutMs = PACK_PROBE_TIMEOUT_MS) {
  if (!src) return true;
  return (await packAssetState(src, timeoutMs)) !== "missing";
}

/** @type {Promise<void>} */
let docsApiOpQueue = Promise.resolve();

/**
 * Serialize DocsAPI bootstrap and synchronous `new DocsAPI.DocEditor(...)`
 * construction so an overlapping open for another pack version cannot swap the
 * `<script data-luna-eurooffice="1">` tag before EuroOffice's `getBasePath()`
 * reads it to build the iframe URL.
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withEuroOfficeDocsApiLock(fn) {
  const prev = docsApiOpQueue;
  let release = () => {};
  docsApiOpQueue = new Promise((resolve) => {
    release = () => resolve(undefined);
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

/** @type {Map<string, Promise<string>>} */
const docsApiBodies = new Map();

/** Reject `promise` if `signal` aborts first, without cancelling the shared fetch. */
function abortable(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new DOMException("aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function fetchDocsApiBody(targetSrc, signal) {
  const res = await apiFetch(targetSrc, signal ? { signal } : {});
  const type = res.headers.get("content-type") || "";
  if (res.status === 404 || (res.ok && /text\/html/i.test(type))) {
    throw new EuroOfficeUnavailableError();
  }
  if (!res.ok) {
    throw new Error(LUNA_UNREACHABLE);
  }
  if (!/javascript|ecmascript|octet-stream/i.test(type)) {
    throw new EuroOfficeUnavailableError();
  }
  return res.text();
}

/**
 * Start fetching DocsAPI's `api.js` ahead of time so its download overlaps
 * the document fetch and bundle conversion. Shared with `loadEuroOfficeDocsApi`;
 * failures are dropped from the cache so the next open can retry.
 * @param {string} [src] versioned DocsAPI bootstrap URL from the session
 */
export function prefetchEuroOfficeDocsApi(src = EUROOFFICE_API_SRC) {
  const targetSrc = src || EUROOFFICE_API_SRC;
  const cached = docsApiBodies.get(targetSrc);
  if (cached) return cached;
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = setTimeout(() => ctrl?.abort(), DOCS_API_LOAD_TIMEOUT_MS);
  const body = fetchDocsApiBody(targetSrc, ctrl?.signal).finally(() => clearTimeout(timer));
  body.catch(() => {
    if (docsApiBodies.get(targetSrc) === body) docsApiBodies.delete(targetSrc);
  });
  docsApiBodies.set(targetSrc, body);
  return body;
}

/** @type {{ src: string, promise: Promise<any> } | null} */
let docsApiLoad = null;

/**
 * Load DocsAPI once from the local pack. Fetches `api.js` through an abortable
 * request before executing it inline so a timed-out load can never execute
 * later and overwrite a newer version's `window.DocsAPI`. Rejects with
 * EuroOfficeUnavailableError when the pack is missing or unusable, with a
 * timeout error when loading stalls past `timeoutMs`, and with a reachability
 * error on transient 5xx or network failures.
 * @param {string} [src] versioned DocsAPI bootstrap URL from the session, or default unversioned path
 * @param {number} [timeoutMs] fetch deadline so a stalled request releases the lock
 */
export async function loadEuroOfficeDocsApi(
  src = EUROOFFICE_API_SRC,
  timeoutMs = DOCS_API_LOAD_TIMEOUT_MS,
) {
  const targetSrc = src || EUROOFFICE_API_SRC;
  const w = /** @type {any} */ (window);

  // Serialize overlapping loads: reuse an identical in-flight load, or wait
  // for a stale in-flight load to settle before replacing its script tag so
  // the older script cannot overwrite window.DocsAPI.
  while (docsApiLoad) {
    if (docsApiLoad.src === targetSrc) {
      return docsApiLoad.promise;
    }
    try {
      await docsApiLoad.promise;
    } catch {
      /* previous load failed; proceed with the newer version */
    }
  }

  const existing = document.querySelector(`script[data-luna-eurooffice="1"]`);
  if (
    typeof window !== "undefined" &&
    w.DocsAPI?.DocEditor &&
    (!existing || existing.getAttribute("src") === targetSrc)
  ) {
    return w.DocsAPI;
  }

  const run = (async () => {
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl?.abort();
    }, timeoutMs);

    /** @type {string} */
    let code;
    try {
      const cached = docsApiBodies.get(targetSrc);
      code = cached
        ? await abortable(cached, ctrl?.signal)
        : await fetchDocsApiBody(targetSrc, ctrl?.signal);
    } catch (err) {
      if (err instanceof EuroOfficeUnavailableError) throw err;
      if (timedOut) {
        throw new Error("EuroOffice took too long to load. Close the file and try again.");
      }
      throw new Error(LUNA_UNREACHABLE);
    } finally {
      clearTimeout(timer);
    }

    const current = document.querySelector(`script[data-luna-eurooffice="1"]`);
    if (current) {
      if (current.getAttribute("src") === targetSrc && w.DocsAPI?.DocEditor) {
        return w.DocsAPI;
      }
      current.remove();
      delete w.DocsAPI;
    }

    // Inert marker keeps `<script src=".../api/documents/api.js">` in the DOM
    // for EuroOffice's `getBasePath()` without triggering a second fetch.
    const marker = document.createElement("script");
    marker.type = "text/plain";
    marker.src = targetSrc;
    marker.dataset.lunaEurooffice = "1";
    document.head.appendChild(marker);

    // Execute the already-fetched body (allowed by CSP
    // `script-src 'self' 'unsafe-inline'`). Browsers run an inline script
    // synchronously as it is inserted and never fire `load` for one — waiting
    // on that event hung every open until the caller's timeout. The append is
    // the completion signal (the extra task covers an engine that defers it);
    // window.DocsAPI is the only proof the body really ran.
    const exec = document.createElement("script");
    exec.textContent = code;
    try {
      document.head.appendChild(exec);
      if (!w.DocsAPI?.DocEditor) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      if (!w.DocsAPI?.DocEditor) {
        throw new EuroOfficeUnavailableError();
      }
    } catch (err) {
      marker.remove();
      delete w.DocsAPI;
      throw err;
    } finally {
      exec.remove();
    }

    return w.DocsAPI;
  })();

  const entry = { src: targetSrc, promise: run };
  docsApiLoad = entry;
  try {
    return await run;
  } finally {
    if (docsApiLoad === entry) docsApiLoad = null;
  }
}

/**
 * Ask lunad for a doc key + office token bound to this file. The key also
 * names the bundle dir and the docstorage room. `source` decides whether
 * the request is a member session or a scoped link-guest one.
 * @param {string} driveId
 * @param {string} path
 * @param {import("../../../lib/fileSource.jsx").FileSource} [source]
 */
export async function createEuroOfficeSession(driveId, path, source = driveSource) {
  return source.officeSession(driveId, path);
}

// ---------- x2t.wasm conversion (Web Worker) ----------

/**
 * Extract the `/eurooffice` or `/eurooffice/<ver>` base prefix from a session's
 * `api_url`, falling back to `/eurooffice` when unversioned or omitted.
 * @param {string} [apiUrl]
 */
function packBaseFromApiUrl(apiUrl) {
  if (typeof apiUrl === "string") {
    const m = apiUrl.match(/^(\/eurooffice(?:\/[^/]+)?)\/web-apps\/apps\/api\/documents\/api\.js$/);
    if (m) return m[1];
  }
  return "/eurooffice";
}

/** @param {string} [apiUrl] */
function converterAssets(apiUrl) {
  const base = packBaseFromApiUrl(apiUrl);
  return [`${base}/x2t/office-x2t-worker.js`, `${base}/x2t/x2t.js`, `${base}/x2t/x2t.wasm`];
}

let worker = null;
let workerSrc = /** @type {string | null} */ (null);
let workerSeq = 0;
const workerWait = new Map();
// A wasm abort kills the worker silently — any request in flight must fail
// fast and the next one must start a fresh worker, not post into the corpse.
const X2T_TIMEOUT_MS = 180_000;

function killWorker() {
  const prev = worker;
  worker = null;
  workerSrc = null;
  if (prev) {
    prev.onmessage = null;
    prev.onerror = null;
    try {
      prev.terminate();
    } catch {
      // already gone
    }
  }
}

function failAll(data) {
  for (const settle of workerWait.values()) settle(data);
  workerWait.clear();
}

/** @param {string} [apiUrl] */
function x2tWorker(apiUrl) {
  const nextSrc = apiUrl ? `${packBaseFromApiUrl(apiUrl)}/x2t/office-x2t-worker.js` : WORKER_SRC;
  if (worker && workerSrc === nextSrc) return worker;
  if (worker) killWorker();
  const instance = new Worker(nextSrc);
  worker = instance;
  workerSrc = nextSrc;
  instance.onmessage = (e) => {
    if (worker !== instance) return;
    if (e.data?.id === -1) {
      // Boot/abort failure — fail every pending conversion and drop the
      // worker so the next request respawns instead of failing the same way.
      failAll(e.data);
      killWorker();
      return;
    }
    const settle = workerWait.get(e.data?.id);
    if (settle) {
      workerWait.delete(e.data.id);
      settle(e.data);
    }
  };
  instance.onerror = (e) => {
    if (worker !== instance) return;
    failAll({ ok: false, error: `worker ${e.message || "failed"}` });
    killWorker();
  };
  return instance;
}

/**
 * Start the converter's worker now so its wasm download and compile overlap
 * with other work. Safe to call repeatedly; respawns if the pack version moved
 * and no conversion is currently in flight.
 * @param {string} [apiUrl]
 */
export function prewarmOfficeConverter(apiUrl) {
  try {
    if (workerWait.size > 0) return;
    x2tWorker(apiUrl);
  } catch {
    // No Worker support: the first conversion reports it.
  }
}

/**
 * Convert via x2t.wasm in the worker.
 * @param {string} inName  e.g. "in.docx" or "Editor.bin"
 * @param {string} outName e.g. "Editor.bin" or "out.docx"
 * @param {Uint8Array} bytes
 * @param {string} [apiUrl]
 * @param {AbortSignal} [signal]
 * @param {Record<string, Uint8Array>} [media] existing bundle media files to
 *   place in the converter's working `media/` dir (e.g. pasted images the
 *   document model references)
 * @returns {Promise<{ out: Uint8Array, media: Record<string, Uint8Array> }>}
 */
let workerChain = Promise.resolve();

export function x2tConvert(inName, outName, bytes, apiUrl, signal, media) {
  // Serialize conversions — the worker's cleanWork() wipes its whole
  // /working FS per request, so concurrent calls would corrupt each other.
  const run = () =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("Conversion aborted."));
        return;
      }
      const id = ++workerSeq;
      let settled = false;
      const cleanup = () => {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        workerWait.delete(id);
        // Terminate the active worker so the next queued conversion (such as
        // Retry Save or recovery Download) can spawn a fresh worker at once.
        killWorker();
        reject(new Error("Conversion aborted."));
      };
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        // No reply in time — the worker is wedged; drop it so the next call
        // respawns rather than queueing behind a dead one.
        workerWait.delete(id);
        killWorker();
        reject(new Error("The document converter took too long. Try again."));
      }, X2T_TIMEOUT_MS);
      signal?.addEventListener("abort", onAbort, { once: true });
      workerWait.set(id, (d) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (d.ok) resolve(d);
        else reject(new Error(d.error || "conversion failed"));
      });
      // Always copy before transferring — a transferred buffer detaches in the
      // sender, and callers reuse their input afterwards (the save path PUTs
      // `bytes` as Editor.bin after this call). Detaching it makes the PUT a
      // 0-byte write, which poisons the whole bundle.
      const payload =
        bytes instanceof Uint8Array
          ? bytes.slice()
          : new Uint8Array(bytes.slice ? bytes.slice(0) : bytes);
      try {
        /** @type {Record<string, any>} */
        const message = { id, op: "convert", inName, outName, input: payload };
        if (media && Object.keys(media).length > 0) message.media = media;
        x2tWorker(apiUrl).postMessage(message, [payload.buffer]);
      } catch (err) {
        if (!settled) {
          settled = true;
          cleanup();
          workerWait.delete(id);
          reject(err);
        }
      }
    });
  const p = workerChain.then(run, run);
  workerChain = p.then(
    () => {},
    () => {},
  );
  return p;
}

const retiredPackBases = new Set();

/**
 * Convert for an already-open session (save / download). Uses the session's
 * versioned converter while that pack version is still live; if the pack
 * updated on Luna after the document opened (so the old versioned URL now
 * 404s), falls back to the unversioned `/eurooffice/x2t/` worker (which lunad
 * serves with `Cache-Control: no-cache`) so live edits can still be saved or
 * downloaded without reloading the editor.
 * @param {string} inName
 * @param {string} outName
 * @param {Uint8Array} bytes
 * @param {string} [apiUrl]
 * @param {AbortSignal} [signal]
 * @param {Record<string, Uint8Array>} [media]
 */
async function x2tConvertForLiveSession(inName, outName, bytes, apiUrl, signal, media) {
  const base = packBaseFromApiUrl(apiUrl);
  if (base === "/eurooffice" || retiredPackBases.has(base)) {
    return await x2tConvert(inName, outName, bytes, undefined, signal, media);
  }
  try {
    return await x2tConvert(inName, outName, bytes, apiUrl, signal, media);
  } catch (err) {
    if (signal?.aborted) throw err;
    if (apiUrl && !(await isEuroOfficeApiUrlCurrent(apiUrl))) {
      if (signal?.aborted) throw err;
      retiredPackBases.add(base);
      return await x2tConvert(inName, outName, bytes, undefined, signal, media);
    }
    throw err;
  }
}

// ---------- bundle (converted document storage on lunad) ----------

/**
 * URL of one bundle file: the session's scoped `bundle_url`
 * (`/s/office-bundle/{key}/{id}`), authorized by the session token.
 * @param {{ bundle_url: string }} session
 * @param {string} name
 */
export function bundleUrl(session, name) {
  return `${session.bundle_url}/${name.split("/").map(encodeURIComponent).join("/")}`;
}

/** Credential header for the scoped bundle endpoints. */
function bundleHeaders(session) {
  return { "X-Office-Token": session.token };
}

async function bundleHas(session, name) {
  const res = await apiFetch(bundleUrl(session, name), {
    method: "HEAD",
    headers: bundleHeaders(session),
  });
  if (!res.ok) return false;
  // A 0-byte Editor.bin is a poisoned bundle — it exists on disk so HEAD
  // succeeds, but the editor can't open it. Treat it as missing so the
  // open path converts afresh instead of skipping straight to a dead doc.
  if (name === "Editor.bin") {
    return Number(res.headers.get("content-length")) > 0;
  }
  return true;
}

async function putBundle(session, name, bytes, coverage, signal) {
  // A bundle file is never legitimately empty. An empty body here means the
  // buffer was emptied before send (e.g. a detached typed array) — writing
  // it would poison the bundle while the server still compacts the replay
  // log for Editor.bin. Fail the save loudly instead.
  if (!bytes || (bytes.byteLength ?? 0) === 0) {
    throw new Error(
      "The converted document came out empty, so Luna didn't store it. Try again.",
    );
  }
  // putBinary throws ApiError on non-2xx. `coverage` on an Editor.bin PUT
  // is the saver's self-reported op index — the only honest bound for how
  // much of the replay log the new bundle bakes in (server-side delivery
  // tracking can't tell a received broadcast from a dead socket).
  const url =
    coverage == null
      ? bundleUrl(session, name)
      : `${bundleUrl(session, name)}?coverage=${coverage}`;
  await putBinary(url, bytes, {
    headers: bundleHeaders(session),
    ...(signal ? { signal } : {}),
  });
}

/**
 * Fetch the bundle's media files referenced by the live editor, keyed by the
 * basename x2t expects under `/working/media/`. Paste/insert images land in
 * the bundle's `media/` dir and enter the editor's URL table; carrying them
 * into the converter is what writes them into the saved OOXML file.
 * @param {HTMLIFrameElement | null} iframe
 * @param {{ bundle_url?: string, token?: string }} [session]
 * @param {AbortSignal} [signal]
 * @returns {Promise<Record<string, Uint8Array>>}
 */
async function collectOfficeMedia(iframe, session, signal) {
  const w = /** @type {any} */ (iframe?.contentWindow);
  /** @type {Record<string, string> | null} */
  let urls = null;
  try {
    urls = w?.AscCommon?.g_oDocumentUrls?.getUrls?.() ?? null;
  } catch {
    urls = null;
  }
  if (!urls || typeof urls !== "object") return {};
  const entries = Object.entries(urls).filter(
    ([path]) => typeof path === "string" && path.startsWith("media/"),
  );
  if (entries.length === 0) return {};
  const useBundle = typeof session?.bundle_url === "string" && session.bundle_url.length > 0;
  /** @type {Record<string, Uint8Array>} */
  const media = {};
  await Promise.all(
    entries.map(async ([path, value]) => {
      const name = path.slice("media/".length);
      if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\")) {
        return;
      }
      const target = useBundle
        ? bundleUrl(/** @type {{ bundle_url: string }} */ (session), path)
        : typeof value === "string"
          ? value
          : "";
      if (!target) return;
      try {
        const res = await apiFetch(target, {
          ...(useBundle && session?.token ? { headers: bundleHeaders(/** @type {{ token: string }} */ (session)) } : {}),
          ...(signal ? { signal } : {}),
        });
        if (!res?.ok) return;
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.byteLength > 0) media[name] = bytes;
      } catch {
        // An unreferenced missing media file must not block a save; x2t gets
        // every file that is actually available.
      }
    }),
  );
  return media;
}

/**
 * Make sure a converted bundle exists for this session. First opener converts
 * the OOXML file client-side and uploads `Editor.bin` + `origin.<ext>` +
 * `media/*`; joiners skip straight to the editor.
 * @returns {Promise<{ converted: boolean }>}
 */
export async function ensureOfficeBundle(driveId, path, session, source = driveSource) {
  if (await bundleHas(session, "Editor.bin")) return { converted: false };

  // Overlap the DocsAPI download with the document fetch and conversion (W12).
  void prefetchEuroOfficeDocsApi(session?.api_url).catch(() => {});
  // Boot the converter (x2t.wasm download + compile) while the file itself
  // downloads — they used to run one after the other.
  prewarmOfficeConverter(session?.api_url);
  const bytes = await source.fetchBytes(driveId, path);
  const src = new Uint8Array(bytes);
  let conv;
  try {
    conv = await x2tConvert(`in.${session.file_type}`, "Editor.bin", src, session?.api_url);
  } catch (err) {
    if (/** @type {any} */ (import.meta).env?.DEV) {
      console.error("[eurooffice] open conversion failed:", err);
    }
    // The converter is pack assets too — probe them before blaming the
    // file, so a missing/half-installed pack reports as unavailable and a
    // dead connection as unreachable instead of "damaged file".
    const states = await Promise.all(
      converterAssets(session?.api_url).map((s) => packAssetState(s)),
    );
    if (states.includes("unreachable")) throw new Error(LUNA_UNREACHABLE);
    if (states.includes("missing")) {
      throw new EuroOfficeUnavailableError(
        "EuroOffice's document converter is not installed on this Luna.",
      );
    }
    // A wedged worker is its own honest message — the file may simply be
    // very large, which "damaged or password-protected" would misstate.
    if (/took too long/i.test(String(err instanceof Error ? err.message : err))) throw err;
    // The worker reports bare "x2t exit N" codes — meaningless to anyone
    // reading the error screen. What it almost always means is that the
    // file is damaged, password-protected, or in a dialect the converter
    // can't read.
    throw new Error(
      "Luna couldn't convert this file for editing. It may be damaged or password-protected.",
    );
  }
  // An empty conversion must fail before any PUT starts: the uploads below
  // run side by side, so a guard that only ran inside putBundle's Editor.bin
  // call would reject after origin/media already landed — a half-written
  // bundle with no usable document.
  if (!conv.out || (conv.out.byteLength ?? 0) === 0) {
    throw new Error(
      "The converted document came out empty, so Luna didn't store it. Try again.",
    );
  }
  // Uploads go up side by side: on a slow link the round trips, not the
  // bytes, were what made a document with many images crawl.
  await Promise.all([
    putBundle(session, "Editor.bin", conv.out),
    putBundle(session, `origin.${session.file_type}`, src),
    ...Object.entries(conv.media).map(([name, b]) => putBundle(session, `media/${name}`, b)),
  ]);
  return { converted: true };
}

/**
 * Serialize the live editor to `Editor.bin`, convert to OOXML, and write both
 * the file and the refreshed bundle. Any connected client may call this —
 * the last write wins at the file layer; lunad advances the op-log base when
 * the new Editor.bin lands.
 *
 * @param {HTMLIFrameElement | null} iframe the DocsAPI frame (same-origin)
 * @param {string} driveId
 * @param {{ key: string, file_type: string }} session
 * @param {string} fileName original file name, for the overwrite upload
 * @param {string} folder drive-relative folder containing the file
 */
/**
 * Serialize the live document to its `Editor.bin` bytes via the editor's
 * native file API. Shared by the save and download paths.
 */
function nativeGetFileBytes(iframe) {
  const api = /** @type {any} */ (iframe?.contentWindow)?.Asc?.editor;
  if (!api) throw new Error("EuroOffice isn't ready yet. Try again in a moment.");
  let bin;
  if (typeof api.asc_nativeGetFile === "function") {
    bin = api.asc_nativeGetFile();
  } else if (typeof api.asc_nativeGetFile3 === "function") {
    const r = api.asc_nativeGetFile3();
    bin = r.header + r.data;
  } else {
    throw new Error("This version of EuroOffice can't save documents in the browser.");
  }
  const bytes =
    typeof bin === "string" ? new TextEncoder().encode(bin) : new Uint8Array(bin);
  // An empty serialize means asc_nativeGetFile failed — writing it would
  // replace the document with a corrupt file and still report "saved".
  if (bytes.length === 0) {
    throw new Error("EuroOffice returned an empty document. Try again.");
  }
  return bytes;
}

export async function saveEuroOfficeDocument(
  iframe,
  driveId,
  session,
  fileName,
  folder,
  coverage,
  source = driveSource,
  signal,
) {
  const checkAborted = () => {
    if (signal?.aborted) {
      throw new Error("Saving took too long. Try again.");
    }
  };
  const bytes = nativeGetFileBytes(iframe);
  const ext = session.file_type;
  const media = await collectOfficeMedia(iframe, session, signal);
  checkAborted();
  let conv;
  try {
    conv = await x2tConvertForLiveSession(
      "Editor.bin",
      `out.${ext}`,
      bytes,
      session?.api_url,
      signal,
      media,
    );
  } catch (err) {
    checkAborted();
    if (/** @type {any} */ (import.meta).env?.DEV) {
      console.error("[eurooffice] save conversion failed:", err);
    }
    throw new Error(
      `Luna couldn't write this document back to .${ext}. Your changes weren't saved.`,
    );
  }
  checkAborted();
  const out = await fixTemplateContentType(conv.out, ext);
  checkAborted();

  // 1) Write the user-facing file through the source's overwrite path —
  //    member upload for drives, the scoped link upload for guests.
  await source.saveFile(
    driveId,
    joinPath(folder, fileName),
    fileName,
    new Blob([/** @type {BlobPart} */ (out)], {
      type: "application/octet-stream",
    }),
    ...(signal ? [{ signal }] : []),
  );
  checkAborted();

  // 2) Refresh the bundle so joiners open the saved state; Editor.bin last so
  //    the base-advance only happens once every member is in place.
  for (const [name, b] of Object.entries(conv.media)) {
    checkAborted();
    await putBundle(session, `media/${name}`, b, undefined, signal);
  }
  checkAborted();
  await putBundle(session, `origin.${ext}`, out, undefined, signal);
  checkAborted();
  await putBundle(session, "Editor.bin", bytes, coverage, signal);
  return { bytes: out.length };
}

// ---------- version history ----------

/** @param {Response} res @param {string} fallback */
async function officeErrorMessage(res, fallback) {
  try {
    const data = await res.json();
    if (typeof data?.error === "string" && data.error) return data.error;
  } catch {
    /* non-JSON body */
  }
  return fallback;
}

/**
 * List saved versions of this office document. Returns the refreshHistory
 * payload `{ currentVersion, history }` with entries oldest first.
 * @param {{ bundle_url: string, token: string }} session
 */
export async function listEuroOfficeVersions(session) {
  const res = await apiFetch(`${session.bundle_url}/__history`, {
    headers: bundleHeaders(session),
  });
  if (!res.ok) {
    throw new Error(await officeErrorMessage(res, "Couldn't load version history. Try again."));
  }
  return await res.json();
}

/**
 * Restore an earlier saved version over the file. The server snapshots the
 * current file first, so a restore can itself be undone.
 * @param {{ bundle_url: string, token: string }} session
 * @param {number} version
 */
export async function restoreEuroOfficeVersion(session, version) {
  const res = await apiFetch(
    `${session.bundle_url}/__history/restore/${encodeURIComponent(String(version))}`,
    {
      method: "PUT",
      headers: bundleHeaders(session),
    },
  );
  if (!res.ok) {
    throw new Error(await officeErrorMessage(res, "Couldn't restore that version. Try again."));
  }
}

/**
 * Convert an earlier snapshot to `Editor.bin` and stage it as that version's
 * preview bundle. The history preview token sent with `setHistoryData` points
 * the docstorage socket at these files, so the viewer opens the old version
 * without touching the live document room.
 * @param {{ bundle_url: string, token: string, api_url?: string }} session
 * @param {number} version
 * @param {string} fileType
 * @param {AbortSignal} [signal]
 */
export async function prepareEuroOfficeHistoryVersion(session, version, fileType, signal) {
  const res = await apiFetch(
    `${session.bundle_url}/__history/${version}/v.${encodeURIComponent(fileType)}`,
    {
      headers: bundleHeaders(session),
      ...(signal ? { signal } : {}),
    },
  );
  if (!res.ok) {
    throw new Error(await officeErrorMessage(res, "Couldn't load that version. Try again."));
  }
  const src = new Uint8Array(await res.arrayBuffer());
  let conv;
  try {
    conv = await x2tConvertForLiveSession(
      `in.${fileType}`,
      "Editor.bin",
      src,
      session?.api_url,
      signal,
    );
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new Error("Luna couldn't prepare that version for preview. Try again.");
  }
  if (!conv?.out || conv.out.byteLength === 0) {
    throw new Error("Luna couldn't prepare that version for preview. Try again.");
  }
  const headers = bundleHeaders(session);
  const opts = { headers, ...(signal ? { signal } : {}) };
  const base = `${session.bundle_url}/__preview/${version}`;
  await putBinary(`${base}/Editor.bin`, conv.out, opts);
  await Promise.all(
    Object.entries(conv.media ?? {}).map(([name, bytes]) =>
      putBinary(`${base}/media/${name}`, bytes, opts),
    ),
  );
}

// ---------- in-editor downloads (File -> Download / Download As) ----------

/**
 * The editor's download menu calls `asc_DownloadAs`, whose stock path posts
 * the document to a Document Server `downloadas` endpoint — which does not
 * exist here. We patch it to run the same browser pipeline as saving:
 * nativeGetFile -> x2t -> blob download.
 *
 * Keys are `Asc.c_oAscFileType` values; only formats this x2t build can
 * actually write are listed (verified against the bundled wasm). PDF/PDFA
 * (513/521) are handled client-side from rendered pages, JPG/PNG (1025/1029)
 * zip those rendered pages, and spreadsheet CSV takes a second x2t hop
 * through xlsx. A plain "Download" passes no options (fileType 0) and falls
 * back to the source format — but only when x2t can actually write it;
 * view-only sources (xlsm, fodt, …) defer to the stock path rather than run a
 * doomed conversion.
 */
const DOWNLOAD_AS_EXTS = {
  65: "docx", 67: "odt", 68: "rtf", 69: "txt", 76: "dotx", 79: "ott",
  257: "xlsx", 259: "ods", 262: "xltx", 264: "xlsb", 266: "ots",
  129: "pptx", 131: "odp", 132: "ppsx", 135: "potx", 138: "otp",
};

/** Asc.c_oAscFileType.CSV. */
const CSV_FILE_TYPE = 260;

/**
 * File -> Download entries this build cannot produce: x2t has no writer for
 * HTML, EPUB, FB2 and Markdown, and the macro-enabled OOXML targets would
 * silently strip their VBA projects. Hide them from the Save as / Save copy
 * panels instead of leaving dead entries that hit the absent Document Server.
 */
const HIDDEN_DOWNLOAD_AS_TYPES = [70, 72, 73, 75, 92, 133, 261];

const DOWNLOAD_AS_MIMES = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  dotx: "application/vnd.openxmlformats-officedocument.wordprocessingml.template",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xltx: "application/vnd.openxmlformats-officedocument.spreadsheetml.template",
  xlsb: "application/vnd.ms-excel.sheet.binary.macroEnabled.12",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ppsx: "application/vnd.openxmlformats-officedocument.presentationml.slideshow",
  potx: "application/vnd.openxmlformats-officedocument.presentationml.template",
  pdf: "application/pdf",
  odt: "application/vnd.oasis.opendocument.text",
  ott: "application/vnd.oasis.opendocument.text-template",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  ots: "application/vnd.oasis.opendocument.spreadsheet-template",
  odp: "application/vnd.oasis.opendocument.presentation",
  otp: "application/vnd.oasis.opendocument.presentation-template",
  rtf: "application/rtf",
  txt: "text/plain",
  csv: "text/csv;charset=utf-8",
  html: "text/html",
  epub: "application/epub+zip",
  md: "text/markdown",
};

/** @param {Blob} blob @param {string} name */
function triggerBrowserDownload(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/**
 * x2t writes template packages (`.dotx`, `.xltx`, `.potx`) with the ordinary
 * document main part content type; Office expects the template content type
 * so it opens them as templates instead of reporting a damaged file. Rewrite
 * just `[Content_Types].xml` when the converter left the document type in
 * place.
 */
const OOXML_TEMPLATE_MAIN = {
  dotx: {
    part: "/word/document.xml",
    to: "application/vnd.openxmlformats-officedocument.wordprocessingml.template.main+xml",
  },
  xltx: {
    part: "/xl/workbook.xml",
    to: "application/vnd.openxmlformats-officedocument.spreadsheetml.template.main+xml",
  },
  potx: {
    part: "/ppt/presentation.xml",
    to: "application/vnd.openxmlformats-officedocument.presentationml.template.main+xml",
  },
};

/** @param {Uint8Array} buf */
function zipCrc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let k = 0; k < 8; k++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Deflate one zip entry when the browser can; fall back to storing it.
 * @param {Uint8Array} data
 * @returns {Promise<{ method: number, bytes: Uint8Array }>}
 */
async function zipEntryData(data) {
  if (typeof CompressionStream !== "function") {
    return { method: 0, bytes: data };
  }
  try {
    const stream = new Blob([/** @type {BlobPart} */ (data)])
      .stream()
      .pipeThrough(new CompressionStream("deflate-raw"));
    const compressed = new Uint8Array(await new Response(stream).arrayBuffer());
    if (compressed.length < data.length) {
      return { method: 8, bytes: compressed };
    }
  } catch {
    // fall through to an uncompressed entry
  }
  return { method: 0, bytes: data };
}

/**
 * Build a compressed zip package (x2t writes deflated OOXML; rewriting a
 * package as stored entries ballooned a small template several times over).
 * @param {Array<[string, Uint8Array | string]>} entries
 * @returns {Promise<Uint8Array>}
 */
async function buildOfficeZip(entries) {
  const encoder = new TextEncoder();
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, body] of entries) {
    const nameBytes = encoder.encode(name);
    const source =
      typeof body === "string" ? encoder.encode(body) : body;
    const { method, bytes: data } = await zipEntryData(source);
    const crc = zipCrc32(source);
    const local = new Uint8Array(30 + nameBytes.length + data.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, source.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(data, 30 + nameBytes.length);
    locals.push(local);
    const cen = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cen.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, source.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cen.set(nameBytes, 46);
    central.push(cen);
    offset += local.length;
  }
  const centralSize = central.reduce((sum, part) => sum + part.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  const out = new Uint8Array(offset + centralSize + eocd.length);
  let at = 0;
  for (const part of [...locals, ...central, eocd]) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/**
 * @param {Uint8Array} bytes
 * @param {string} ext
 * @returns {Promise<Uint8Array>}
 */
async function fixTemplateContentType(bytes, ext) {
  const rule = OOXML_TEMPLATE_MAIN[/** @type {keyof typeof OOXML_TEMPLATE_MAIN} */ (ext)];
  if (!rule || !bytes?.byteLength) return bytes;
  try {
    const input = bytes.slice();
    const entries = listZipEntries(input.buffer);
    /** @type {Array<[string, Uint8Array]>} */
    const rewritten = [];
    let changed = false;
    for (const entry of entries) {
      const data = await readZipEntry(input.buffer, entry);
      if (entry.name === "[Content_Types].xml") {
        const xml = new TextDecoder().decode(data);
        const pattern = new RegExp(
          `<Override([^>]*PartName="${rule.part}"[^>]*)>`,
        );
        const next = xml.replace(pattern, (tag) =>
          tag.replace(/ContentType="[^"]*"/, `ContentType="${rule.to}"`),
        );
        if (next !== xml) changed = true;
        rewritten.push([entry.name, new TextEncoder().encode(next)]);
      } else {
        rewritten.push([entry.name, data]);
      }
    }
    if (!changed) return bytes;
    return await buildOfficeZip(rewritten);
  } catch {
    // If the package can't be read back, keep the converter's bytes rather
    // than failing the whole export.
    return bytes;
  }
}

/**
 * Serialize the live document, convert it to `outExt` via x2t, and trigger
 * a browser file download.
 * @param {HTMLIFrameElement | null} iframe
 * @param {string} fileName
 * @param {string} outExt
 * @param {string} [apiUrl]
 */
export async function downloadEuroOfficeDocument(iframe, fileName, outExt, apiUrl) {
  const bytes = nativeGetFileBytes(iframe);
  const media = await collectOfficeMedia(iframe);
  const conv = await x2tConvertForLiveSession(
    "Editor.bin",
    `download.${outExt}`,
    bytes,
    apiUrl,
    undefined,
    media,
  );
  if (!conv.out?.byteLength) {
    throw new Error("Luna couldn't export this document in that format.");
  }
  const out = await fixTemplateContentType(conv.out, outExt);
  const base = fileName.replace(/\.[^.]+$/, "") || "document";
  const blob = new Blob([/** @type {BlobPart} */ (out)], {
    type: DOWNLOAD_AS_MIMES[outExt] ?? "application/octet-stream",
  });
  triggerBrowserDownload(blob, `${base}.${outExt}`);
}

/**
 * Export the live spreadsheet as CSV. x2t has no direct Editor.bin -> CSV
 * writer, but xlsx -> CSV works, so convert through a temporary xlsx first.
 * @param {HTMLIFrameElement | null} iframe
 * @param {string} fileName
 * @param {string} [apiUrl]
 */
export async function downloadEuroOfficeCsv(iframe, fileName, apiUrl) {
  const bytes = nativeGetFileBytes(iframe);
  const media = await collectOfficeMedia(iframe);
  const workbook = await x2tConvertForLiveSession(
    "Editor.bin",
    "export.xlsx",
    bytes,
    apiUrl,
    undefined,
    media,
  );
  const conv = await x2tConvertForLiveSession(
    "export.xlsx",
    "export.csv",
    workbook.out,
    apiUrl,
  );
  if (!conv.out?.byteLength) {
    throw new Error("Luna couldn't export this spreadsheet as CSV.");
  }
  const base = fileName.replace(/\.[^.]+$/, "") || "document";
  const blob = new Blob([/** @type {BlobPart} */ (conv.out)], {
    type: DOWNLOAD_AS_MIMES.csv,
  });
  triggerBrowserDownload(blob, `${base}.csv`);
}

/**
 * Hide Download as entries that this build can't produce or would corrupt.
 * @param {HTMLIFrameElement | null} iframe
 */
function hideUnsupportedDownloadFormats(iframe) {
  const doc = /** @type {any} */ (iframe?.contentWindow)?.document;
  if (
    !doc?.head ||
    typeof doc.createElement !== "function" ||
    typeof doc.querySelector !== "function" ||
    doc.querySelector("style[data-luna-office-downloads]")
  ) {
    return;
  }
  const icons = [];
  const cells = [];
  for (const panel of ["#panel-saveas", "#panel-savecopy"]) {
    for (const type of HIDDEN_DOWNLOAD_AS_TYPES) {
      icons.push(`${panel} .btn-doc-format[format="${type}"]`);
      cells.push(
        `${panel} .format-item:has(.btn-doc-format[format="${type}"])`,
      );
    }
  }
  const style = doc.createElement("style");
  style.dataset.lunaOfficeDownloads = "1";
  style.textContent =
    `${icons.join(",")}{display:none!important}` +
    `${cells.join(",")}{display:none!important}`;
  doc.head.appendChild(style);
}

/**
 * Report an action failure to the editor's own error UI (without its raw
 * stack in production).
 * @param {HTMLIFrameElement | null} iframe
 * @param {any} api
 * @param {string} action
 * @param {unknown} err
 */
function reportEuroOfficeActionError(iframe, api, action, err) {
  if (/** @type {any} */ (import.meta).env?.DEV) {
    console.error(`[eurooffice] ${action} failed:`, err);
  }
  const asc = /** @type {any} */ (iframe?.contentWindow)?.Asc;
  api?.sendEvent?.(
    "asc_onError",
    asc?.c_oAscError?.ID?.Unknown ?? 0,
    asc?.c_oAscError?.Level?.NoCritical ?? 0,
  );
}

/**
 * Patch the editor's print and download paths on the live api instance.
 *
 * - File -> Download / Download As runs our browser pipeline
 *   (`nativeGetFile` -> x2t -> blob download) for the formats x2t can write;
 *   CSV converts through xlsx first.
 * - JPG/PNG downloads render the live pages client-side and zip them.
 * - File -> Print, quick print, print selection, and Ctrl+P render the live
 *   pages client-side and hand them to the browser print dialog.
 * - Print to PDF / Save as PDF (`asc_DownloadAs` with PDF/PDFA) renders the
 *   same pages and downloads a locally built PDF.
 *
 * Formats this build can't faithfully produce are hidden from the download
 * panels; genuinely unknown formats and view-only downloads still defer to
 * the stock implementation. Installs once per editor instance.
 * @param {HTMLIFrameElement | null} iframe
 * @param {string} fileName
 * @param {string} [apiUrl]
 */
export function patchEuroOfficeDownloadAs(iframe, fileName, apiUrl) {
  const api = /** @type {any} */ (iframe?.contentWindow)?.Asc?.editor;
  if (!api || api.__lunaDownloadPatched || typeof api.asc_DownloadAs !== "function") return;
  const original = api.asc_DownloadAs.bind(api);
  const sourceExt = (fileName.split(".").pop() || "").toLowerCase();
  api.__lunaDownloadPatched = true;
  hideUnsupportedDownloadFormats(iframe);
  api.asc_DownloadAs = (options) => {
    const ft = Number(options?.fileType) || 0;
    if (isEuroOfficePdfFileType(ft)) {
      try {
        downloadEuroOfficePdf(iframe, fileName, options);
      } catch (err) {
        reportEuroOfficeActionError(iframe, api, "print to PDF", err);
      }
      return;
    }
    const imageFormat = euroOfficeImageFormat(ft);
    if (imageFormat) {
      try {
        downloadEuroOfficeImages(iframe, fileName, options, imageFormat);
      } catch (err) {
        reportEuroOfficeActionError(iframe, api, "download images", err);
      }
      return;
    }
    if (ft === CSV_FILE_TYPE) {
      downloadEuroOfficeCsv(iframe, fileName, apiUrl).catch((err) => {
        reportEuroOfficeActionError(iframe, api, "download CSV", err);
      });
      return;
    }
    const ext =
      DOWNLOAD_AS_EXTS[ft] ??
      (ft === 0 && OFFICE_SAVE_EXT.has(sourceExt) ? sourceExt : null);
    if (!ext) {
      original(options);
      return;
    }
    downloadEuroOfficeDocument(iframe, fileName, ext, apiUrl).catch((err) => {
      reportEuroOfficeActionError(iframe, api, "download-as", err);
    });
  };
  api.asc_Print = (options) => {
    try {
      printEuroOfficePages(iframe, options, fileName);
    } catch (err) {
      reportEuroOfficeActionError(iframe, api, "print", err);
    }
  };
}

/**
 * Make the editor's browser-side image pipeline safe for Luna's bundle
 * storage:
 *
 * - SVG data URLs and SVG files are rasterized to PNG before upload. The
 *   editor/model/x2t path expects raster media; raw SVG bytes can paste but
 *   crash x2t when the document is saved.
 * - Other browser-decodable formats the server doesn't keep as-is (WebP,
 *   GIF, BMP, AVIF, HEIC when the browser can decode them) are rasterized to
 *   PNG too, falling back to the original bytes when decoding fails.
 * - `imgurls` failure placeholders (`{url:"error", path:"error"}`) become
 *   empty entries and the URL table drops the `error` key, so the paste
 *   handler skips the image instead of inserting an invisible shape whose
 *   RasterImageId is literally `error`.
 * - File-picker / drag-drop images go through the same conversion path.
 *
 * Installs once on the live `AscCommon` object.
 * @param {HTMLIFrameElement | null} iframe the DocsAPI frame (same-origin)
 */
export function patchEuroOfficeImages(iframe) {
  const w = /** @type {any} */ (iframe?.contentWindow);
  const asc = w?.AscCommon;
  if (!asc) return;

  const docs = asc.g_oDocumentUrls;
  const originalLocal = docs?.imagePath2Local;
  if (typeof originalLocal === "function" && !originalLocal.__lunaImages) {
    const imagePath2Local = function (/** @type {string} */ path) {
      if (path === "error" || path == null) return "";
      return originalLocal.call(docs, path);
    };
    imagePath2Local.__lunaImages = true;
    docs.imagePath2Local = imagePath2Local;
  }

  const BuilderImages = asc.CBuilderImages;
  const originalSetUrl = BuilderImages?.prototype?.SetUrl;
  if (typeof originalSetUrl === "function" && !originalSetUrl.__lunaImages) {
    /** @this {any} @param {string} url */
    const SetUrl = function (url) {
      if (url === "error" || url === "") return;
      return originalSetUrl.call(this, url);
    };
    SetUrl.__lunaImages = true;
    BuilderImages.prototype.SetUrl = SetUrl;
  }

  /** @type {(url: string) => boolean} */
  const isSvgDataUrl = (url) =>
    typeof url === "string" && /^data:image\/svg\+xml[;,]/i.test(url);

  /** @type {(url: string) => boolean} */
  const shouldRasterizeDataUrl = (url) =>
    typeof url === "string" &&
    /^data:image\/[^;,]+[;,]/.test(url) &&
    !/^data:image\/(?:png|jpe?g|tiff?)[;,]/.test(url);

  /** @param {string} url @returns {Promise<string>} */
  const rasterizeDataUrl = (url) =>
    new Promise((resolve, reject) => {
      try {
        const img = new w.Image();
        img.onload = () => {
          try {
            const width = img.naturalWidth || img.width || 300;
            const height = img.naturalHeight || img.height || 150;
            const canvas = w.document.createElement("canvas");
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext("2d");
            if (!ctx) {
              reject(new Error("canvas unavailable"));
              return;
            }
            ctx.drawImage(img, 0, 0, width, height);
            resolve(canvas.toDataURL("image/png"));
          } catch (err) {
            reject(err);
          }
        };
        img.onerror = () => reject(new Error("image decode failed"));
        img.src = url;
      } catch (err) {
        reject(err);
      }
    });

  const SAFE_IMAGE_MIME = /^image\/(?:png|jpe?g|tiff?)$/i;
  const SAFE_IMAGE_NAME = /\.(?:png|jpe?g|tiff?)$/i;
  const IMAGE_NAME =
    /\.(?:png|jpe?g|tiff?|gif|webp|bmp|svg|avif|heic|heif|emf|wmf)$/i;

  /** @param {any} file @returns {boolean} */
  const isSvgFile = (file) =>
    Boolean(
      file &&
        (file.type === "image/svg+xml" ||
          /\.svg$/i.test(String(file.name || ""))),
    );

  /** @param {any} file @returns {boolean} */
  const shouldRasterizeFile = (file) => {
    if (!file) return false;
    if (isSvgFile(file)) return true;
    const type = String(file.type || "");
    if (SAFE_IMAGE_MIME.test(type)) return false;
    if (type.startsWith("image/")) return true;
    if (!type && SAFE_IMAGE_NAME.test(String(file.name || ""))) return false;
    return IMAGE_NAME.test(String(file.name || ""));
  };

  /** @param {File} file @returns {Promise<File | null>} */
  const rasterizeFileToPng = (file) =>
    new Promise((resolve) => {
      /** @returns {File} */
      const fallback = () => file;
      try {
        const reader = new w.FileReader();
        reader.onload = () => {
          rasterizeDataUrl(String(reader.result || ""))
            .then((pngUrl) => {
              try {
                const base64 = pngUrl.split(",")[1] || "";
                const binary = w.atob(base64);
                const bytes = new Uint8Array(binary.length);
                for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
                const name =
                  String(file.name || "image").replace(/\.[^.]+$/, "") +
                  ".png";
                resolve(new w.File([bytes], name, { type: "image/png" }));
              } catch {
                resolve(fallback());
              }
            })
            .catch(() => {
              // The server rejects raw SVG (it crashes x2t on save) and
              // converts/refuses the rest, so fall back to the original file.
              resolve(fallback());
            });
        };
        reader.onerror = () => resolve(fallback());
        reader.readAsDataURL(file);
      } catch {
        resolve(fallback());
      }
    });

  const originalSend = asc.sendImgUrls;
  if (typeof originalSend === "function" && !originalSend.__lunaImages) {
    /**
     * @param {any} api
     * @param {string[]} images
     * @param {(data: any) => void} callback
     * @param {boolean} [bNotShowError]
     * @param {string} [token]
     */
    const wrappedSend = function (api, images, callback, bNotShowError, token) {
      const safeCallback = (data) => {
        let out = data;
        if (Array.isArray(data)) {
          out = data.map((entry) => {
            if (entry && (entry.url === "error" || entry.path === "error")) {
              return { path: "", url: "" };
            }
            return entry;
          });
          try {
            const urls = w.AscCommon?.g_oDocumentUrls;
            if (urls?.urls) delete urls.urls.error;
            if (urls?.urlsReverse) delete urls.urlsReverse.error;
          } catch {
            // best-effort cleanup of the error placeholder mapping
          }
        }
        return typeof callback === "function" ? callback(out) : undefined;
      };
      if (!Array.isArray(images)) {
        return originalSend(api, images, safeCallback, bNotShowError, token);
      }
      const jobs = images.map((src) => {
        if (!shouldRasterizeDataUrl(src)) return Promise.resolve(src);
        return rasterizeDataUrl(src).then(
          (pngUrl) => pngUrl,
          () => (isSvgDataUrl(src) ? "" : src),
        );
      });
      Promise.all(jobs).then((converted) => {
        originalSend(api, converted, safeCallback, bNotShowError, token);
      });
    };
    wrappedSend.__lunaImages = true;
    asc.sendImgUrls = wrappedSend;
  }

  /**
   * @param {Function} uploader
   */
  const wrapUploader = (uploader) => {
    if (typeof uploader !== "function") return uploader;
    /** @type {any} */
    const wrapped = function (files, ...rest) {
      const list = Array.isArray(files)
        ? files
        : files && typeof files[Symbol.iterator] === "function"
          ? Array.from(files)
          : files
            ? [files]
            : [];
      if (!list.some(shouldRasterizeFile)) {
        return uploader(files, ...rest);
      }
      Promise.all(
        list.map((file) =>
          shouldRasterizeFile(file) ? rasterizeFileToPng(file) : Promise.resolve(file),
        ),
      ).then((converted) => {
        const good = converted.filter(Boolean);
        return uploader(good, ...rest);
      });
    };
    wrapped.__lunaImages = true;
    return wrapped;
  };

  for (const name of ["UploadImageFiles", "UploadImageUrls"]) {
    const uploader = /** @type {any} */ (asc)[name];
    if (typeof uploader === "function" && !uploader.__lunaImages) {
      /** @type {any} */ (asc)[name] = wrapUploader(uploader);
    }
  }
}

/**
 * Keep the sdk's own save transaction from parking the saver's editor.
 *
 * The sdk was built for a Document Server that elects one client to
 * serialize+upload: `askSaveChanges` sends `isSaveLock` and moves `_state`
 * to `AskSaveChanges`, then the changes flush moves it to `SaveChanges`
 * until the `unSaveLock` reply lands. While `_state` sits in either save
 * state, every `askLock` — the range lock each cell edit takes — is pushed
 * onto `_lockBuffer` instead of the wire, and the pending lock holds
 * `m_bGlobalLock`, so the whole editor freezes for the transaction (or for
 * `errorTimeOutSave` = 60s, or until a disconnect, when the reply is lost).
 *
 * Luna elects savers with `lunaSaveLock` and saves via its own pipeline, so
 * the sdk election buys nothing here — it only costs the freeze. Two
 * changes, both applied to the live `DocsCoApi` instance:
 *
 * 1. `askSaveChanges` answers the callback itself ({saveLock:false}) — no
 *    `isSaveLock` frame, no `AskSaveChanges` window. The callback still
 *    runs `_onSaveChanges` -> changes flush -> `unSaveLock`, so co-editing
 *    traffic is unchanged.
 * 2. `askLock` never buffers for a save state: lunad's `get_lock` is
 *    save-state independent, so mid-flush lock requests go straight out —
 *    run the original grant path with `_state` momentarily reported as
 *    `Authorized` rather than queueing behind `unSaveLock`.
 *
 * Replies keep flowing because `check_state()` already accepts
 * Authorized|AskSaveChanges|SaveChanges.
 *
 * Installs once per editor instance.
 * @param {HTMLIFrameElement | null} iframe the DocsAPI frame (same-origin)
 */
export function patchEuroOfficeSaveState(iframe) {
  const w = /** @type {any} */ (iframe?.contentWindow);
  const co = w?.Asc?.editor?.CoAuthoringApi?._CoAuthoringApi;
  if (!co || co.__lunaSaveStatePatched) return;
  co.__lunaSaveStatePatched = true;
  const CS = w?.AscCommon?.ConnectionState || {};
  const AUTHORIZED = CS.Authorized ?? 2;
  const SAVE_STATES = new Set([CS.SaveChanges ?? 3, CS.AskSaveChanges ?? 11]);

  if (typeof co.askSaveChanges === "function" && !co.askSaveChanges.__lunaSaveState) {
    // The stock guard: one in-flight save callback at a time (its
    // _saveCallback tail check). We never populate _saveCallback — no
    // isSaveLock reply will arrive — so track it ourselves.
    let savePending = false;
    const wrapped = (callback) => {
      if (!callback || savePending) return;
      if (co._state === AUTHORIZED) {
        savePending = true;
        setTimeout(() => {
          savePending = false;
          try {
            callback({ saveLock: false });
          } catch {
            // the callback runs the changes flush; don't let it kill us
          }
        }, 0);
      } else {
        // Stock mirrors this error to callers when not Authorized.
        setTimeout(() => {
          try {
            callback({ error: "No connection" });
          } catch {
            // same as above
          }
        }, 100);
      }
    };
    wrapped.__lunaSaveState = true;
    co.askSaveChanges = wrapped;
  }

  if (typeof co.askLock === "function" && !co.askLock.__lunaSaveState) {
    const origAskLock = co.askLock.bind(co);
    const wrapped = (arrayBlockId, callback) => {
      if (SAVE_STATES.has(co._state)) {
        const st = co._state;
        co._state = AUTHORIZED;
        try {
          return origAskLock(arrayBlockId, callback);
        } finally {
          // The original never mutates _state itself — put the save state
          // back so the transaction bookkeeping stays honest.
          co._state = st;
        }
      }
      return origAskLock(arrayBlockId, callback);
    };
    wrapped.__lunaSaveState = true;
    co.askLock = wrapped;
  }
}

/**
 * Re-arm editing after a Luna save finishes.
 *
 * The editor app only restores input state from its window-focus handler —
 * which is why a wedged editor used to recover on tab blur->focus. A save
 * can leave four kinds of stale input state behind, all covered here:
 *
 * 1. A parked sdk save transaction (`_state` = SaveChanges/AskSaveChanges)
 *    whose reply never landed — lunad drops a foreign `saveChanges` when
 *    another participant holds `save_holder`, and the pending state buffers
 *    every `askLock`. `_onUnSaveLock`'s own recovery is just "Authorized +
 *    flush the lock buffer"; a late real reply then no-ops harmlessly.
 * 2. A `.asc-loadmask` with no matching `BlockInteraction` action on the
 *    app's stack — the mask swallows mouse input and `suspendEvents()` the
 *    shortcuts until a phantom `EndAction` arrives.
 * 3. `asc_enableKeyEvents(false)` left over — re-enabled unless a real
 *    modal is up (same guard the reconnect patch uses).
 * 4. The hidden keyboard sink (`TextBoxInput`, #area_id) losing DOM focus
 *    while `WordControl.IsFocus` stayed true — the case
 *    `asc_enableKeyEvents(true)` itself can't fix, since it only refocuses
 *    on a flag flip.
 *
 * Everything is best-effort and guarded: a genuine modal or a real
 * in-flight block action is left alone, and DOM focus is only pulled back
 * into the editor when the iframe already owns it (never steals from the
 * surrounding Luna UI).
 * @param {HTMLIFrameElement | null} iframe the DocsAPI frame (same-origin)
 */
export function restoreEuroOfficeEditing(iframe) {
  try {
    const w = /** @type {any} */ (iframe?.contentWindow);
    const api = w?.Asc?.editor;
    const doc = w?.document;
    if (!api || !doc) return;
    const modal = !!w.Common?.Utils?.ModalWindow?.isVisible?.();

    const co = api.CoAuthoringApi?._CoAuthoringApi;
    const CS = w.AscCommon?.ConnectionState ?? {};
    const SAVE_STATES = new Set([
      CS.SaveChanges ?? 3,
      CS.AskSaveChanges ?? 11,
    ]);
    if (co && SAVE_STATES.has(co._state)) {
      co._state = CS.Authorized ?? 2;
      co._sendBufferedLocks?.();
    }

    const app = w.DE || w.PE || w.SSE || w.PDFE || w.VE;
    const main = app?.getController?.("Main");
    const hasBlockAction = !!main?.stackLongActions?.get?.({
      type: w.Asc?.c_oAscAsyncActionType?.BlockInteraction,
    });
    if (!modal && !hasBlockAction) {
      if (main?.loadMask?.isVisible?.() || doc.querySelector?.(".asc-loadmask")) {
        main?.loadMask?.hide?.();
        doc
          .querySelectorAll?.(".asc-loadmask, .asc-loadmask-body")
          ?.forEach((el) => el.remove());
        w.Common?.util?.Shortcuts?.resumeEvents?.();
      }
    }

    if (!modal) api.asc_enableKeyEvents?.(true);

    const sink =
      api.WordControl?.TextBoxInput ?? doc.getElementById?.("area_id");
    if (
      sink &&
      !modal &&
      doc.hasFocus?.() === true &&
      doc.activeElement !== sink &&
      (!doc.activeElement ||
        doc.activeElement === doc.body ||
        doc.activeElement === doc.documentElement)
    ) {
      sink.focus?.();
    }
  } catch {
    // Never let focus/state restoration break the save path.
  }
}

/**
 * Focus watchdog for the editor frame.
 *
 * EuroOffice types through a hidden textarea sink (`#area_id`), and the
 * sdk's only refocus path is a document-capture `focus` listener inside
 * the frame. When DOM focus leaves the frame entirely — a rail click, a
 * Luna dialog — the browser resets the frame document's activeElement to
 * <body>. Clicking back in refocuses the *frame* but no element inside
 * (the sdk cancels the press's default action), so that listener never
 * runs and keystrokes land on <body> — dead until a window blur->focus.
 *
 * Rather than patching every theft path, the frame owns one invariant,
 * enforced on a timer and on the two moments it can break:
 *
 *   While the editor frame is the focused browsing context, and no real
 *   input inside it owns DOM focus, the keyboard sink holds DOM focus.
 *
 * Triggers:
 *
 * - window `focus` — the frame regained focus; enforce on the spot.
 * - capture `pointerdown` — when the press starts unfocused (some engines
 *   skip frame focus on a canceled mousedown), pull the frame in through
 *   window.focus() AND the sink element itself — whichever the engine
 *   honors — then enforce.
 * - interval — heals everything else: modal closes, focus-restore quirks,
 *   sdk internals that park activeElement on <body> with no event.
 *
 * Focus is never stolen: while the frame isn't focused, a real modal is
 * up, or a genuine input / plugin frame / sdk keyboard element inside
 * owns DOM focus, nothing happens.
 *
 * Returns an unsubscribe fn.
 * @param {HTMLIFrameElement | null} iframe the DocsAPI frame (same-origin)
 */
export function watchEuroOfficeFocus(iframe) {
  const w = /** @type {any} */ (iframe?.contentWindow);
  const doc = iframe?.contentDocument;
  if (!w || !doc) return () => {};

  const getSink = () =>
    /** @type {HTMLElement | null} */ (
      w.Asc?.editor?.WordControl?.TextBoxInput ??
      doc.getElementById?.("area_id") ??
      null
    );

  /**
   * A legitimate focus owner inside the editor — editable fields, plugin
   * frames, or elements the sdk flags to keep keyboard focus
   * (oo_editor_input / oo_editor_keyboard). Everything else is fair game
   * for the sink, matching the sdk's own capture-focus policy.
   */
  const ownsFocus = (el) => {
    const tag = el?.nodeName;
    return (
      tag === "INPUT" ||
      tag === "TEXTAREA" ||
      tag === "IFRAME" ||
      !!el?.isContentEditable ||
      !!el?.closest?.("[oo_editor_input],[oo_editor_keyboard]")
    );
  };

  const enforce = () => {
    try {
      const api = w.Asc?.editor;
      if (!api || !doc.hasFocus?.()) return;
      if (w.Common?.Utils?.ModalWindow?.isVisible?.()) return;
      const sink = getSink();
      if (!sink) return;
      const ae = doc.activeElement;
      if (ae === sink) {
        // Sink focused but the key pipeline may be disarmed — cheap no-ops
        // when already enabled.
        api.asc_enableKeyEvents?.(true);
        w.AscCommon?.g_inputContext?.setInterfaceEnableKeyEvents?.(true);
        return;
      }
      if (ae && ae !== doc.body && ae !== doc.documentElement && ownsFocus(ae)) {
        return;
      }
      api.asc_enableKeyEvents?.(true);
      w.AscCommon?.g_inputContext?.setInterfaceEnableKeyEvents?.(true);
      sink.focus?.();
    } catch {
      // A broken tick must not kill the watchdog — the next one heals.
    }
  };

  const onWindowFocus = () => setTimeout(enforce, 0);
  const onPress = () => {
    if (!doc.hasFocus()) {
      try {
        w.focus();
      } catch {
        // engines differ on iframe window.focus()
      }
      // Where window.focus() is ignored for frames, focusing the sink
      // element drags the whole focus chain into the frame — the same way
      // the sdk's own init focus works.
      try {
        getSink()?.focus?.();
      } catch {
        // ignore
      }
    }
    enforce();
  };

  const pressEvent =
    typeof w.PointerEvent === "function" ? "pointerdown" : "mousedown";
  w.addEventListener("focus", onWindowFocus);
  doc.addEventListener(pressEvent, onPress, true);
  const id = setInterval(enforce, 150);
  return () => {
    clearInterval(id);
    w.removeEventListener("focus", onWindowFocus);
    doc.removeEventListener(pressEvent, onPress, true);
  };
}

/**
 * Transparent reconnect for the docstorage socket.
 *
 * The pack cannot recover a raw transport close on its own:
 * `socket.on("disconnect")` -> `co.onDisconnect()` -> the api tears down
 * editing (view mode + a blocking "connection lost" dialog) and calls
 * `socketio.disconnect()`, which marks the manager skipReconnect — the
 * session is dead until a manual reload.
 *
 * `co.onDisconnect` is called WITHOUT a code for raw drops, but always WITH
 * a code for server-initiated disconnects (`disconnectReason`, `disconnect`
 * messages). So: no code -> rebuild the socket through `_initSocksJs()`
 * before the teardown runs; the fresh manager re-auths (echoing the old
 * sessionId so lunad reclaims the zombie participant), queued ops flush,
 * and the editor never leaves edit mode. A real coded disconnect still
 * tears down honestly, as does a rebuild that keeps failing.
 *
 * Installs once per editor instance.
 */
/**
 * Announce on the docstorage socket that this client finished a real save
 * (serialize -> x2t -> upload). lunad relays `lunaSaved` to every peer so
 * their dirty flags and autosave timers reset — the saved marker is shared
 * state, not per-client.
 * @param {HTMLIFrameElement | null} iframe the DocsAPI frame (same-origin)
 * @param {number | null} snapshotIndex op index the serialized doc held
 */
export function emitEuroOfficeSaved(iframe, snapshotIndex = null) {
  const co = /** @type {any} */ (iframe?.contentWindow)?.Asc?.editor
    ?.CoAuthoringApi?._CoAuthoringApi;
  try {
    // _send buffers while disconnected and flushes on rejoin — a save that
    // landed during a socket blip still reaches peers, just late. The
    // changesIndex tells peers which op index made the snapshot so a peer
    // holding newer ops keeps its dirty flag instead of losing the tail.
    co?._send?.({ type: "lunaSaved", changesIndex: snapshotIndex });
  } catch {
    // best-effort notice; the save itself already happened
  }
}

/**
 * Ask lunad for the save election over the docstorage socket via Luna's own
 * `lunaSaveLock` frame — deliberately NOT the sdk's `isSaveLock`. The sdk's
 * pair drives its connection state machine: `_state` sits at AskSaveChanges
 * until an `unSaveLock` reply lands, and while it does every `askLock` (the
 * paragraph lock behind each edit) is buffered — holding it across a whole
 * serialize+upload froze the saver's own editor, and an unanswered
 * `unSaveLock` wedged it outright. This frame is inert to the sdk; only this
 * listener observes the reply.
 *
 * Resolves `true` when the election is ours. Fails open (`true`) when the
 * socket is dead — with no socket there is no room to clash with, and the
 * save must still be able to land.
 * @param {HTMLIFrameElement | null} iframe the DocsAPI frame (same-origin)
 * @param {number} timeoutMs max wait for the election reply
 */
export function requestEuroOfficeSaveLock(iframe, timeoutMs = 4_000) {
  return new Promise((resolve) => {
    const getCo = () =>
      /** @type {any} */ (iframe?.contentWindow)?.Asc?.editor
        ?.CoAuthoringApi?._CoAuthoringApi;
    /** @type {any} */ let socket = null;
    /** @type {any} */ let poll = null;
    let done = false;
    const finish = (granted) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (poll) clearInterval(poll);
      socket?.off?.("message", onMessage);
      resolve(granted);
    };
    const onMessage = (data) => {
      if (data?.type === "lunaSaveLock") finish(data.saveLock === false);
    };
    const timer = setTimeout(() => finish(true), timeoutMs);
    const trySend = () => {
      const co = getCo();
      const s = co?.socketio;
      if (!s) return false;
      socket = s;
      s.on?.("message", onMessage);
      try {
        co._send?.({ type: "lunaSaveLock" });
      } catch {
        // fall through — the timeout path resolves fail-open
      }
      return true;
    };
    // The socket may be briefly absent mid-reconnect — poll for it; a
    // permanently dead socket fails open at the timeout.
    if (!trySend()) {
      poll = setInterval(() => {
        if (trySend() && poll) clearInterval(poll);
      }, 200);
    }
  });
}

/**
 * Release the save election after a save attempt. Fire-and-forget — the
 * bundle PUT releases it server-side too, so a lost frame can't wedge the
 * room; this just frees peers' next election without waiting for the TTL.
 * @param {HTMLIFrameElement | null} iframe
 */
export function releaseEuroOfficeSaveLock(iframe) {
  const co = /** @type {any} */ (iframe?.contentWindow)?.Asc?.editor
    ?.CoAuthoringApi?._CoAuthoringApi;
  try {
    co?._send?.({ type: "lunaSaveEnd" });
  } catch {
    // best-effort release
  }
}

/**
 * Attach a `message` listener to the docstorage socket. The listener binds
 * to the *current* socket.io socket and re-attaches after every reconnect
 * rebuild (`__lunaRebuiltCbs`, fired by patchEuroOfficeReconnect's attempt
 * loop). Returns an unsubscribe fn.
 * @param {HTMLIFrameElement | null} iframe
 * @param {(data: any) => void} cb
 */
export function watchEuroOfficeSocket(iframe, cb) {
  const getCo = () =>
    /** @type {any} */ (iframe?.contentWindow)?.Asc?.editor
      ?.CoAuthoringApi?._CoAuthoringApi;
  /** @type {any} */
  let attached = null;
  const attach = () => {
    const co = getCo();
    const s = co?.socketio;
    if (s && s !== attached) {
      s.on?.("message", cb);
      attached = s;
    }
    if (co) (co.__lunaRebuiltCbs ??= new Set()).add(attach);
  };
  attach();
  // socketio/co may not exist yet (pre-connect) — keep retrying; the
  // rebuild hook then re-attaches after any later socket swap.
  const poll = setInterval(attach, 500);
  return () => {
    clearInterval(poll);
    getCo()?.__lunaRebuiltCbs?.delete(attach);
    attached?.off?.("message", cb);
  };
}

/**
 * Observe `lunaSaved` broadcasts from peers.
 * @param {HTMLIFrameElement | null} iframe
 * @param {(data: any) => void} cb
 */
export function watchEuroOfficeSaved(iframe, cb) {
  return watchEuroOfficeSocket(iframe, (data) => {
    if (data?.type === "lunaSaved") cb(data);
  });
}

/**
 * Observe foreign ops on the docstorage socket. `saveChanges`/`authChanges`
 * frames are always someone else's work (our own broadcast never echoes
 * back), so any of them means the shared live document is ahead of the file
 * on disk — every client should report unsaved state, not just the one
 * that typed.
 * @param {HTMLIFrameElement | null} iframe
 * @param {(data: any) => void} cb
 */
export function watchEuroOfficeChanges(iframe, cb) {
  return watchEuroOfficeSocket(iframe, (data) => {
    if (data?.type === "saveChanges" || data?.type === "authChanges") cb(data);
  });
}

/**
 * Re-arm the editor's own "document modified" event after a save.
 *
 * The sdk raises `onDocumentStateChange(true)` only when its modified flag
 * flips false -> true, and a Luna save never flips it back (the stock save
 * transaction that would is deliberately bypassed). So after the first edit
 * the flag stays true forever and every later edit is silent — the host would
 * think a freshly saved document is still saved. Clearing the flag here makes
 * the next edit a real transition again.
 * @param {HTMLIFrameElement | null} iframe
 */
export function resetEuroOfficeModified(iframe) {
  try {
    const w = /** @type {any} */ (iframe?.contentWindow);
    const api = w?.Asc?.editor;
    if (!api) return;
    // Spreadsheets derive "modified" from the history's saved marker.
    if (api.asc_isDocumentModified && w.AscCommon?.History?.Reset_SavedIndex) {
      w.AscCommon.History.Reset_SavedIndex(true);
    }
    // Word/slides keep an explicit flag; spreadsheets route the same name to
    // onUpdateDocumentModified(bool).
    if (typeof api.SetDocumentModified === "function") api.SetDocumentModified(false);
  } catch {
    // best effort — the history-index check in the host is the backstop
  }
}

/**
 * The editor's undo-history position. It moves on every local edit (and on
 * undo/redo), independent of the sdk's modified flag — the host compares it
 * with its value at the last save to catch edits the flag missed.
 * @param {HTMLIFrameElement | null} iframe
 * @returns {number | null}
 */
export function getEuroOfficeHistoryIndex(iframe) {
  try {
    const idx = /** @type {any} */ (iframe?.contentWindow)?.AscCommon?.History?.Index;
    return typeof idx === "number" ? idx : null;
  } catch {
    return null;
  }
}

/**
 * Diagnostic breadcrumb: collab state transitions land in
 * `iframe.contentWindow.__lunaCollabLog` (ring, last 100) and the debug
 * console. The editor's failure modes are silent otherwise — a parked view
 * mode looks identical to ten different causes.
 */
function collabLog(w, msg) {
  try {
    const log = (w.__lunaCollabLog ??= []);
    log.push({ t: Date.now(), msg });
    if (log.length > 100) log.shift();
    if (/** @type {any} */ (import.meta).env?.DEV) {
      console.debug(`[luna-collab] ${msg}`);
    }
  } catch {
    // logging must never break the patch
  }
}

export function patchEuroOfficeReconnect(iframe) {
  const w = /** @type {any} */ (iframe?.contentWindow);
  const api = w?.Asc?.editor;
  const co = api?.CoAuthoringApi?._CoAuthoringApi;
  if (!api || !co || typeof co._initSocksJs !== "function") return;
  // Each wrapper installs independently — call sites retry until every
  // marker sticks, since init/app boot may clobber or late-load them.
  // `co.__lunaRebuilding` is the shared flag: while set, every teardown
  // path a transient drop can reach is suspended.

  // Second teardown path: an EditingError (e.g. an op exceptioning on the
  // dead socket) calls `asc_coAuthoringDisconnect`, which kills the rebuilt
  // socket and flips `isCoAuthoringEnable`+view mode.
  if (typeof api.asc_coAuthoringDisconnect === "function" && !api.asc_coAuthoringDisconnect.__lunaReconnect) {
    const origCod = api.asc_coAuthoringDisconnect.bind(api);
    const wrappedCod = () => {
      if (co.__lunaRebuilding) return;
      origCod();
    };
    wrappedCod.__lunaReconnect = true;
    api.asc_coAuthoringDisconnect = wrappedCod;
  }
  // Third teardown path: `asc_onError` reaches the app's onError handler,
  // which shows a blocking alert whose OK callback runs
  // `disableEditing(true)` + `api:disconnect`. Errors surfaced mid-rebuild
  // are almost always fallout from the drop itself (editing ops hitting the
  // dead socket, session warnings) — swallow them all for the bounded
  // window; a genuine error resurfaces on the next op.
  if (typeof api.sendEvent === "function" && !api.sendEvent.__lunaReconnect) {
    const origSend = api.sendEvent.bind(api);
    const wrappedSend = (...args) => {
      if (co.__lunaRebuilding && args[0] === "asc_onError") return;
      return origSend(...args);
    };
    wrappedSend.__lunaReconnect = true;
    api.sendEvent = wrappedSend;
  }
  // Fourth: `Common.NotificationCenter.trigger("api:disconnect")` is the
  // app-level kill broadcast — every controller's onCoAuthoringDisconnect
  // hooks it (toolbar locks, left menu off, Viewport isDisconnected, the
  // whole cascade). onUsersChanged fires it when it thinks co-authoring is
  // unlicensed, which is exactly what a mid-rejoin participants list looks
  // like after a disconnect. Suppress it while rebuilding.
  const nc = w.Common?.NotificationCenter;
  if (typeof nc?.trigger === "function" && !nc.trigger.__lunaReconnect) {
    const origTrigger = nc.trigger.bind(nc);
    const wrappedTrigger = (name, ...rest) => {
      if (co.__lunaRebuilding && name === "api:disconnect") return;
      return origTrigger(name, ...rest);
    };
    wrappedTrigger.__lunaReconnect = true;
    nc.trigger = wrappedTrigger;
  }

  // Typing while the socket is down trips the api's own edit denial, which
  // flips view mode independently of the disconnect teardown. Once the
  // rebuilt socket re-auths, lift it back (plus the toolbar's lostConnect
  // lock) — but only for edit sessions.
  const restoreEditMode = () => {
    const w = /** @type {any} */ (iframe?.contentWindow);
    const api = w?.Asc?.editor;
    if (!api || co.get_state?.() !== 2) return;
    co.__lunaRebuilding = false;
    try {
      // Locks stranded by the drop never resolve on their own: _lockBuffer
      // entries only drain on unSaveLock, and a getLock sent on the dead
      // socket keeps its callback pending until errorTimeOut (10s) — the
      // whole time m_bGlobalLock stays set and editing is frozen. lunad
      // released the departed socket's locks on disconnect, so fail the
      // strays and re-ask the buffer against the live socket.
      for (const id of Object.keys(co._lockCallbacks || {})) {
        try {
          co._lockCallbacks[id]?.({ error: "reconnect" });
        } catch {
          // a callback that throws must not stall the rest of the drain
        }
        delete co._lockCallbacks[id];
        if (co._lockCallbacksErrorTimerId?.[id]) {
          clearTimeout(co._lockCallbacksErrorTimerId[id]);
          delete co._lockCallbacksErrorTimerId[id];
        }
      }
      for (const id of Object.keys(co._locks || {})) {
        if (co._locks[id]?.state === 1) co._locks[id].state = 0;
      }
      try {
        co._sendBufferedLocks?.();
      } catch {
        // best-effort — individual askLock failures self-resolve
      }
      if (co.mode === "edit") {
        api.isCoAuthoringEnable = true;
        if (api.getViewMode?.() === true) api.asc_setViewMode?.(false);
      }
      const app = w.DE || w.PE || w.SSE || w.PDFE || w.VE;
      const tb = app?.getController?.("Toolbar");
      tb?.lockToolbar?.(w.Common?.enumLock?.lostConnect, false);
      // editMode=false + DisableToolbar(true) ran on disconnect — re-enable.
      tb?.DisableToolbar?.(false, false);
      const main = app?.getController?.("Main");
      if (main?._state) main._state.isDisconnected = false;
      // A modal that still slipped through would leave key events off.
      if (!w.Common?.Utils?.ModalWindow?.isVisible?.()) {
        api.asc_enableKeyEvents?.(true);
      }
    } catch {
      // App internals may differ — the socket recovery is what matters.
    }
  };
  // After a rebuild, auth lands a beat behind the transport connect — poll
  // briefly for Authorized before restoring.
  const watchAuth = (n) => {
    if (co.get_state?.() === 2) {
      restoreEditMode();
      return;
    }
    if (n <= 0) {
      // Connected but never Authorized — the session is dead in a way the
      // rebuild path can't fix (e.g. auth result 0), so hand off to a
      // remount rather than sitting half-attached forever.
      co.__lunaRebuilding = false;
      co.__lunaConceded = true;
      collabLog(w, "auth never arrived after rebuild — conceding to remount");
      return;
    }
    // If the socket dies again mid-watch, onDisconnect re-arms the flag and
    // restarts the rebuild — don't race it here.
    if (co.socketio?.connected === true) setTimeout(() => watchAuth(n - 1), 500);
  };
  let tries = 0;
  let retryId;
  const attempt = () => {
    retryId = undefined;
    if (co.socketio?.connected === true) {
      tries = 0;
      // Keep __lunaRebuilding until Authorized — the dead-window ops get
      // replayed/acked during rejoin, and their errors must stay swallowed
      // or the app's alert would disable editing all over again.
      watchAuth(20);
      return;
    }
    // ~60s of retries before conceding — long enough to ride out a lunad
    // restart without giving up on a momentary blip.
    if (++tries > 30) {
      tries = 0;
      co.__lunaRebuilding = false;
      // The rebuild path is exhausted — flag it so the host remounts the
      // editor against a fresh session (new session endpoint = new token,
      // which also heals a refused-auth loop), then run the original
      // uncoded-drop handler so the app shows its honest disconnect state
      // while the remount spins up.
      co.__lunaConceded = true;
      collabLog(w, "reconnect budget exhausted — conceding to remount");
      co.__lunaOnDisconnect?.();
      return;
    }
    co.__lunaRebuilding = true;
    collabLog(w, `socket rebuild attempt ${tries}`);
    try {
      co.socketio?.disconnect?.();
    } catch {
      // already dead — the point was a fresh manager anyway
    }
    co.isCloseCoAuthoring = false;
    try {
      co._initSocksJs();
      // lunad only speaks the websocket transport; the pack's own
      // connect_error handler would otherwise flip retries to a
      // polling-first order we can't serve.
      const opts = co.socketio?.io?.opts;
      if (opts) opts.transports = ["websocket"];
      // Host listeners (e.g. lunaSaved) bound to the old socket — re-attach.
      co.__lunaRebuiltCbs?.forEach((/** @type {() => void} */ fn) => {
        try {
          fn();
        } catch {
          // one bad listener must not break the rebuild
        }
      });
    } catch {
      // retry below
    }
    retryId = setTimeout(attempt, 2_000);
  };
  // The entry point: `co.onDisconnect` is called WITHOUT a code for raw
  // transport drops, but always WITH a code for server-initiated
  // disconnects. No code -> suppress the teardown and rebuild; coded ->
  // honest teardown. The original handler is captured fresh each re-wrap
  // because CDocsCoApi.init can clobber ours — keep the latest non-wrapped
  // one on `co` so retries never chain wrappers.
  if (typeof co.onDisconnect === "function" && co.onDisconnect.__lunaReconnect !== true) {
    co.__lunaOnDisconnect = co.onDisconnect.bind(co);
  }
  if (co.onDisconnect?.__lunaReconnect !== true) {
    const wrapped = (reason, code) => {
      // "reconnect_failed" is a socket.io *manager* event — it never arrives
      // as a message frame, and its code isn't in the sdk's refreshable set,
      // so the stock path would park the editor in view mode for good. The
      // manager is dead but _initSocksJs builds a fresh one, so treat it
      // like a raw transport drop and rebuild.
      if (code != null && reason !== "reconnect_failed") {
        // Server-directed disconnect — real teardown, suppression off.
        co.__lunaRebuilding = false;
        collabLog(w, `coded drop: ${String(reason)} code=${String(code)}`);
        co.__lunaOnDisconnect?.(reason, code);
        return;
      }
      collabLog(w, `drop: ${String(reason)} code=${String(code)} — rebuilding`);
      // Do NOT reset `tries` here: a refused/flapping CONNECT lands back in
      // this wrapper via connect_error on every failed rebuild, and resetting
      // the budget each time meant the concede path below was unreachable —
      // the editor spun in a rebuild loop forever instead of remounting.
      co.__lunaRebuilding = true;
      if (retryId == null) retryId = setTimeout(attempt, 800);
    };
    wrapped.__lunaReconnect = true;
    co.onDisconnect = wrapped;
  }
}

/**
 * Extension -> DocsAPI `documentType`. The table itself lives in
 * fileKinds.js — every entry there is verified by a real x2t conversion in
 * x2tFormats.test.js, so this is a straight lookup.
 * @param {string} pathOrName
 * @returns {"word"|"cell"|"slide"|null}
 */
export function euroOfficeDocumentType(pathOrName) {
  return OFFICE_FORMATS[fileExtension(pathOrName)] ?? null;
}

/**
 * True when this extension can round-trip through x2t (open + save). Other
 * office extensions may still open for viewing/conversion but must not
 * overwrite the original — macro-enabled formats would lose their VBA
 * project, and flat ODF / legacy xls/ppt have no writer in this build.
 * @param {string} ext
 */
export function canSaveOfficeExt(ext) {
  return OFFICE_SAVE_EXT.has(String(ext || "").toLowerCase().replace(/^\./, ""));
}
