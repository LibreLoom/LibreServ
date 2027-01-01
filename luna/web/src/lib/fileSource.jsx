/* eslint-disable react-refresh/only-export-components */
// A FileSource is the seam between the file UI and the wire. The drive
// source talks to /api/v1/drives/{id}; a share source talks to /s/{token}
// with the link password header. Components call source.* — they never
// know which side they're on, so the real browser, viewers, and editors
// run unchanged for link guests.
//
// Methods take (driveId, path) like the drive API; the share source
// ignores driveId and treats `path` as relative to the link root.

import { createContext, useContext } from "react";
import PropTypes from "prop-types";
import {
  ApiError,
  apiFetch,
  deleteJson,
  getJson,
  postForm,
  postFormProgress,
  postJson,
  putBinaryProgress,
  statusHasCause,
  statusMessage,
} from "./api.js";
import { capsBits, CAP } from "./access.js";
import { contentHref, downloadHref, joinPath, parentPath, pathBasename } from "./paths.js";
import { sendChunkWithRetry } from "./uploadRetry.js";

// lunad buffers each chunk in RAM (8-16 MiB depending on MemAvailable), so
// 8 MiB is the one size that always fits. Pipelining chunks hides request
// latency without raising that ceiling.
const CHUNK_SIZE = 8 * 1024 * 1024;
const MULTIPART_LIMIT = 32 * 1024 * 1024;
const CHUNK_PARALLEL = 3;
// Leave room on HTTP/1.1's six connections for /complete and status reads.
const MAX_CHUNK_INFLIGHT = 4;

export async function requireOk(res, fallback) {
  if (res.ok) return res;
  let message = "";
  let code = null;
  let data;
  try {
    data = await res.json();
    message = data.error || "";
    if (typeof data.code === "string") code = data.code;
  } catch {
    // fall through
  }
  // A 404 can also mean a missing drive or a link that stopped working, and
  // lunad then says so. Only a file-not-found answer gets this sentence.
  if (code === "not_found" || (res.status === 404 && !message)) {
    message = "This file doesn't exist anymore.";
  }
  // With no message from Luna, a status that names a cause (busy, too large) beats the fallback.
  throw new ApiError(
    res.status,
    message || (statusHasCause(res.status) ? statusMessage(res.status) : fallback),
    code,
    data,
  );
}

/**
 * @typedef {{ questionId: string, op: string, text?: string }} FormAnswerFilter
 * @typedef {{ q?: string, filters?: FormAnswerFilter[], from?: string, to?: string }} FormAnswerQuery
 */

/**
 * Put the search, filter and date-range params on a URL. Each filter goes out
 * as one `filter=questionId:op:text` pair (the question id percent-encoded, the
 * text raw, so lunad can split on the first two colons), so the list and the export apply
 * the same conditions. Filters without a question or an operator are dropped.
 * @param {URLSearchParams} params
 * @param {FormAnswerQuery} [query]
 * @returns {URLSearchParams}
 */
function applyAnswerQuery(params, query = {}) {
  const q = String(query.q ?? "").trim();
  if (q) params.set("q", q);
  for (const f of query.filters ?? []) {
    if (!f?.questionId || !f?.op) continue;
    // The toolbar says "is"; lunad names that operator "equals".
    const op = f.op === "is" ? "equals" : f.op;
    params.append("filter", `${encodeURIComponent(f.questionId)}:${op}:${f.text ?? ""}`);
  }
  if (query.from) params.set("from", query.from);
  if (query.to) params.set("to", query.to);
  return params;
}

/**
 * One page of form answers. `total` counts live responses (edits don't add
 * one); `next_offset` is null on the last page. `revision` identifies the
 * answers file snapshot the page came from, when Luna sends one.
 *
 * @typedef {{
 *   responses: import("./formDocument.js").FormResponse[],
 *   total: number,
 *   next_offset: number | null,
 *   notice: string,
 *   revision: string | number | null,
 * }} FormAnswersPage
 */

/**
 * Per-question totals for the Responses tab. `values` holds one stored answer
 * value with how many responses carry it; text-ish questions only need
 * `answered`, so their values may be empty. A grid sends `matrix` totals and a
 * ranking sends `ranking` position totals instead of values.
 *
 * @typedef {{ value: unknown, count: number }} FormSummaryValue
 * @typedef {{ rows: string[], columns: string[], counts: number[][] }} FormSummaryMatrix
 * @typedef {{ rows: Array<{ label: string, total: number, count: number }> }} FormSummaryRanking
 * @typedef {{
 *   id: string,
 *   answered: number,
 *   values: FormSummaryValue[],
 *   matrix?: FormSummaryMatrix,
 *   ranking?: FormSummaryRanking,
 * }} FormSummaryQuestion
 * @typedef {{ total: number, questions: FormSummaryQuestion[] }} FormSummary
 */

/**
 * @typedef {{
 *   kind: "drive" | "share",
 *   guest: boolean,
 *   collab: boolean,
 *   token?: string,
 *   capsBits?: number,
 *   isFile?: boolean,
 *   fetch: (url: string, options?: object) => Promise<Response>,
 *   contentHref: (driveId: string, path: string) => string,
 *   formFileHref: (driveId: string, formPath: string, name: string) => string,
 *   downloadHref: (driveId: string, path: string, kind?: string) => string,
 *   collabWsUrl: (driveId: string, path: string) => string,
 *   listDir: (driveId: string, path: string, signal?: AbortSignal) => Promise<object[]>,
 *   stat: (driveId: string, path: string, signal?: AbortSignal) => Promise<object>,
 *   fetchBytes: (driveId: string, path: string, signal?: AbortSignal) => Promise<ArrayBuffer>,
 *   fetchText: (driveId: string, path: string, signal?: AbortSignal) => Promise<string>,
 *   saveFile: (driveId: string, path: string, name: string, blob: Blob, opts?: { headers?: object, coverage?: number, signal?: AbortSignal }) => Promise<unknown>,
 *   mkdir: (driveId: string, path: string, opts?: { private?: boolean }) => Promise<unknown>,
 *   createFile: (driveId: string, path: string, opts?: { private?: boolean }) => Promise<unknown>,
 *   rename: (driveId: string, path: string, newName: string) => Promise<unknown>,
 *   remove: (driveId: string, path: string) => Promise<unknown>,
 *   move: (driveId: string, paths: string[], dest: string) => Promise<unknown>,
 *   uploadFile: (driveId: string, file: File, destPath: string, name: string, opts?: UploadFileOptions) => Promise<any>,
 *   completeUpload?: (driveId: string, uploadId: string, onConflict?: "replace" | "keep_both") => Promise<any>,
 *   cancelUpload: (driveId: string, uploadId: string) => Promise<unknown>,
 *   cancelUploadUrl?: (uploadId: string) => { url: string, headers: Record<string, string> },
 *   officeSession: (driveId: string, path: string) => Promise<any>,
 *   formAnswers: (driveId: string, path: string, opts?: FormAnswerQuery & { offset?: number, limit?: number }) => Promise<FormAnswersPage>,
 *   formResponses: (driveId: string, path: string) => Promise<object[]>,
 *   formResponseCount: (driveId: string, path: string) => Promise<number>,
 *   formSummary: (driveId: string, path: string) => Promise<FormSummary>,
 *   formUsage?: (driveId: string, path: string) => Promise<{ used_bytes: number, quota_bytes: number, free_bytes: number }>,
 *   formExportUrl?: (driveId: string, path: string, opts?: FormAnswerQuery & { format?: "csv" | "xlsx" }) => string,
 *   formSqlite?: (driveId: string, path: string) => Promise<{ bytes: Uint8Array, revision: number }>,
 *   saveFormSqlite?: (driveId: string, path: string, bytes: Uint8Array, revision: number) => Promise<{ revision: number }>,
 *   deleteFormResponse: (driveId: string, path: string, id: string) => Promise<unknown>,
 *   deleteFormResponses: (driveId: string, path: string, ids: string[]) => Promise<unknown>,
 *   clearFormResponses?: (driveId: string, path: string) => Promise<unknown>,
 *   copyFormPicture: (driveId: string, formPath: string, source: string) => Promise<string>,
 *   uploadFormPicture: (driveId: string, formPath: string, file: File) => Promise<string>,
 *   uploadBlob?: (path: string, name: string, blob: Blob, opts?: { overwrite?: boolean, keepBoth?: boolean, signal?: AbortSignal, headers?: object, onSession?: (uploadId: string) => void, onProgress?: (loaded: number, total: number) => void, onRetry?: (attempt: number) => void }) => Promise<any>,
 * }} FileSource
 */

/**
 * @typedef {{
 *   signal?: AbortSignal,
 *   onSession?: (uploadId: string) => void,
 *   onProgress?: (loaded: number, total: number) => void,
 *   onConflict?: "replace" | "keep_both",
 *   onRetry?: (attempt: number) => void,
 * }} UploadFileOptions
 *   `onConflict` answers a name clash up front: "replace" overwrites in place,
 *   "keep_both" lets Luna add a number (name (1).ext). Resolves with the entry
 *   Luna saved, so the final name is known.
 */

/** @param {"replace" | "keep_both" | undefined} onConflict */
function conflictQuery(onConflict) {
  if (onConflict === "replace") return "overwrite=1";
  if (onConflict === "keep_both") return "keep_both=1";
  return "";
}

/**
 * A name clash at `/complete`. The session is still good (the bytes are on
 * Luna), so the upload keeps it and the person decides: the error carries
 * `uploadId` and `completeOnly: true`.
 * @param {unknown} err
 */
function isNameClash(err) {
  const e = /** @type {any} */ (err);
  return e?.status === 409 && (!e.code || e.code === "exists");
}

/** @param {unknown} err @param {string} uploadId */
function keepSessionError(err, uploadId) {
  return Object.assign(/** @type {object} */ (err), { uploadId, completeOnly: true });
}

/** @type {number} */
let chunkInflight = 0;
/** @type {Array<() => void>} */
const chunkWaiters = [];

function releaseChunkSlot() {
  chunkInflight -= 1;
  chunkWaiters.shift()?.();
}

/**
 * Cap chunk PUTs across the tab so several large files and several opens
 * cannot pile up unbounded 8 MiB buffers or fill every browser connection.
 * @param {AbortSignal} [signal]
 * @returns {Promise<() => void>}
 */
function acquireChunkSlot(signal) {
  if (signal?.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
  if (chunkInflight < MAX_CHUNK_INFLIGHT) {
    chunkInflight += 1;
    return Promise.resolve(releaseChunkSlot);
  }
  return new Promise((resolve, reject) => {
    /** @type {() => void} */
    let onAbort = () => {};
    const grant = () => {
      signal?.removeEventListener("abort", onAbort);
      chunkInflight += 1;
      resolve(releaseChunkSlot);
    };
    onAbort = () => {
      const i = chunkWaiters.indexOf(grant);
      if (i >= 0) chunkWaiters.splice(i, 1);
      reject(new DOMException("Aborted", "AbortError"));
    };
    chunkWaiters.push(grant);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Send a blob's chunks with a small window in flight. lunad writes chunks at
 * their Content-Range offset and only verifies contiguous coverage at
 * `/complete`, so out-of-order arrivals are safe. A local abort stops sibling
 * chunks when one fails without turning that failure into "cancelled".
 *
 * @param {{
 *   blob: Blob,
 *   url: string,
 *   headers?: Record<string, string>,
 *   signal?: AbortSignal,
 *   onProgress?: (loaded: number, total: number) => void,
 *   onRetry?: (attempt: number) => void,
 * }} opts
 */
async function sendChunks({ blob, url, headers, signal, onProgress, onRetry }) {
  const size = blob.size;
  const count = Math.ceil(size / CHUNK_SIZE);
  /** @type {Map<number, number>} */
  const loadedByChunk = new Map();
  let reported = 0;
  const report = () => {
    if (!onProgress) return;
    let loaded = 0;
    for (const value of loadedByChunk.values()) loaded += value;
    if (loaded <= reported) return;
    reported = loaded;
    onProgress(Math.min(size, loaded), size);
  };

  const chunkAbort = new AbortController();
  const onCallerAbort = () => chunkAbort.abort();
  signal?.addEventListener("abort", onCallerAbort, { once: true });
  if (signal?.aborted) chunkAbort.abort();

  let next = 0;
  /** @type {unknown} */
  let failure = null;
  async function worker() {
    for (;;) {
      if (failure || chunkAbort.signal.aborted) return;
      const index = next;
      if (index >= count) return;
      next += 1;
      const start = index * CHUNK_SIZE;
      const end = Math.min(start + CHUNK_SIZE, size) - 1;
      const chunkLength = end - start + 1;
      let release;
      try {
        release = await acquireChunkSlot(chunkAbort.signal);
        if (failure || chunkAbort.signal.aborted) return;
        await sendChunkWithRetry(
          () =>
            putBinaryProgress(url, blob.slice(start, end + 1), {
              signal: chunkAbort.signal,
              headers: { ...headers, "Content-Range": `bytes ${start}-${end}/${size}` },
              onProgress: (loaded) => {
                const prev = loadedByChunk.get(index) || 0;
                if (loaded > prev) {
                  loadedByChunk.set(index, Math.min(chunkLength, loaded));
                  report();
                }
              },
            }),
          { signal: chunkAbort.signal, onRetry },
        );
        loadedByChunk.set(index, chunkLength);
        report();
      } catch (err) {
        if (!failure) {
          failure = err;
          chunkAbort.abort();
        }
        return;
      } finally {
        release?.();
      }
    }
  }

  try {
    await Promise.all(Array.from({ length: Math.min(CHUNK_PARALLEL, count) }, () => worker()));
  } finally {
    signal?.removeEventListener("abort", onCallerAbort);
  }
  if (failure) throw failure;
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
}

/**
 * The answers payload both form routes return: one page of records plus the
 * total, the next page's offset, and a plain sentence when the server had to
 * skip an older answers segment.
 * @param {any} data
 * @returns {FormAnswersPage}
 */
function answersPayload(data) {
  const responses = Array.isArray(data?.responses) ? data.responses : [];
  const total = Number(data?.total);
  const next = data?.next_offset;
  const nextOffset = next == null || next === "" ? null : Number(next);
  return {
    responses,
    // An older Luna doesn't send totals yet; one page is all it returns.
    total: Number.isFinite(total) && total >= 0 ? total : responses.length,
    next_offset: Number.isFinite(nextOffset) ? nextOffset : null,
    notice: typeof data?.notice === "string" ? data.notice : "",
    revision: data?.revision ?? null,
  };
}

/**
 * Narrow a summary payload to the shape the Responses tab reads. A newer Luna
 * may add fields; they are ignored rather than trusted.
 * @param {any} data
 * @returns {FormSummary}
 */
function summaryPayload(data) {
  return {
    total: Number(data?.total) || 0,
    questions: Array.isArray(data?.questions)
      ? data.questions
          .filter((q) => q && typeof q.id === "string" && q.id)
          .map((q) => ({
            id: q.id,
            answered: Number(q.answered) || 0,
            values: Array.isArray(q.values)
              ? q.values
                  .filter((v) => v && typeof v === "object" && "value" in v)
                  .map((v) => ({ value: v.value, count: Number(v.count) || 0 }))
              : [],
            // Matrix and ranking answers are folded into objects by lunad.
            // Dropping them made the summary say "No answers yet" next to a
            // nonzero count.
            ...(q.matrix && typeof q.matrix === "object" ? { matrix: q.matrix } : {}),
            ...(q.ranking && typeof q.ranking === "object" ? { ranking: q.ranking } : {}),
          }))
      : [],
  };
}

/** Same-origin ws(s) base — mirrors the member collab socket. */
function wsBase() {
  const proto = window.location.protocol === "https:" ? "wss" : "ws";
  return `${proto}://${window.location.host}`;
}

/** @type {FileSource} */
export const driveSource = {
  kind: "drive",
  guest: false,
  collab: true,
  fetch: (url, options) => apiFetch(url, options),
  contentHref: (driveId, path) => contentHref(driveId, path),
  // A form's pictures and attachments live in a hidden folder the files
  // API won't serve; this route checks the same access as the answers.
  formFileHref: (driveId, formPath, name) =>
    `/api/v1/forms/file?drive_id=${encodeURIComponent(driveId)}&path=${encodeURIComponent(formPath)}&name=${encodeURIComponent(name)}`,
  downloadHref: (driveId, path) => downloadHref(driveId, path), // dirs zip server-side
  collabWsUrl: (driveId, path) =>
    `${wsBase()}/api/v1/collab/ws` +
    `?drive_id=${encodeURIComponent(driveId || "")}` +
    `&path=${encodeURIComponent(path || "")}`,
  listDir: (driveId, path, signal) =>
    getJson(`/api/v1/drives/${driveId}/files?path=${encodeURIComponent(path)}`, { signal }),
  stat: (driveId, path, signal) =>
    getJson(`/api/v1/drives/${driveId}/files/stat?path=${encodeURIComponent(path)}`, { signal }),
  async fetchBytes(driveId, path, signal) {
    const res = await apiFetch(contentHref(driveId, path), { signal });
    await requireOk(res, "Luna couldn't open this file.");
    return res.arrayBuffer();
  },
  async fetchText(driveId, path, signal) {
    const res = await apiFetch(contentHref(driveId, path), { signal });
    await requireOk(res, "Luna couldn't open this file.");
    return res.text();
  },
  async saveFile(driveId, path, name, blob, opts = {}) {
    const folder = parentPath(path) ?? "";
    const file = new File([blob], name, { type: blob.type || "text/plain" });
    const form = new FormData();
    form.append("path", folder);
    form.append("file", file);
    const coverage =
      typeof opts.coverage === "number" ? `&coverage=${opts.coverage}` : "";
    await postForm(
      `/api/v1/drives/${driveId}/files/upload?path=${encodeURIComponent(folder)}&overwrite=1${coverage}`,
      form,
      { headers: opts.headers, ...(opts.signal ? { signal: opts.signal } : {}) },
    );
  },
  mkdir: (driveId, path, opts) =>
    postJson(`/api/v1/drives/${driveId}/files/mkdir`, opts?.private ? { path, private: true } : { path }),
  createFile: (driveId, path, opts) =>
    postJson(`/api/v1/drives/${driveId}/files/create`, opts?.private ? { path, private: true } : { path }),
  rename: (driveId, path, newName) =>
    postJson(`/api/v1/drives/${driveId}/files/rename`, { path, new_name: newName }),
  remove: (driveId, path) =>
    deleteJson(`/api/v1/drives/${driveId}/files?path=${encodeURIComponent(path)}`),
  // Same-drive moves ride the job queue — there is no synchronous endpoint.
  move: async (driveId, paths, dest) => {
    for (const fromPath of paths) {
      await postJson("/api/v1/jobs", {
        kind: "move",
        from_drive: driveId,
        from_path: fromPath,
        to_drive: driveId,
        to_path: dest,
      });
    }
  },
  async uploadFile(driveId, file, destPath, name, { signal, onSession, onProgress, onConflict, onRetry } = {}) {
    if (file.size <= MULTIPART_LIMIT) {
      const form = new FormData();
      form.append("path", destPath);
      // Directory picks can send webkitRelativePath as the multipart filename
      // unless we supply the basename explicitly. The folder goes in "path".
      form.append("file", file, name);
      const conflict = conflictQuery(onConflict);
      return postFormProgress(
        `/api/v1/drives/${driveId}/files/upload?path=${encodeURIComponent(destPath)}${conflict ? `&${conflict}` : ""}`,
        form,
        {
          signal,
          onProgress: (loaded, total) => {
            onProgress?.(Math.min(loaded, total > 0 ? total : file.size), file.size);
          },
        },
      );
    }
    const session = await postJson(
      "/api/v1/uploads",
      {
        drive_id: driveId,
        path: destPath,
        name,
        size: file.size,
        ...(onConflict ? { on_conflict: onConflict } : {}),
      },
      { signal },
    );
    onSession?.(session.upload_id);
    let completing = false;
    try {
      await sendChunks({
        blob: file,
        url: `/api/v1/uploads/${session.upload_id}`,
        signal,
        onProgress,
        onRetry,
      });
      completing = true;
      const conflict = conflictQuery(onConflict);
      return await postJson(
        `/api/v1/uploads/${session.upload_id}/complete${conflict ? `?${conflict}` : ""}`,
        {},
        { signal },
      );
    } catch (err) {
      if (completing && isNameClash(err)) throw keepSessionError(err, session.upload_id);
      void deleteJson(`/api/v1/uploads/${session.upload_id}`).catch(() => {});
      throw err;
    }
  },
  // Finish an upload whose bytes are all on Luna after a name clash was answered.
  async completeUpload(_driveId, uploadId, onConflict) {
    const conflict = conflictQuery(onConflict);
    try {
      return await postJson(`/api/v1/uploads/${uploadId}/complete${conflict ? `?${conflict}` : ""}`, {});
    } catch (err) {
      if (isNameClash(err)) throw keepSessionError(err, uploadId);
      void deleteJson(`/api/v1/uploads/${uploadId}`).catch(() => {});
      throw err;
    }
  },
  cancelUploadUrl: (uploadId) => ({ url: `/api/v1/uploads/${uploadId}`, headers: {} }),
  cancelUpload: (_driveId, uploadId) => deleteJson(`/api/v1/uploads/${uploadId}`),
  officeSession: (driveId, path) =>
    postJson("/api/v1/office/session", { drive_id: driveId, path }),
  /** @type {(driveId: string, path: string, opts?: FormAnswerQuery & { offset?: number, limit?: number }) => Promise<FormAnswersPage>} */
  formAnswers: async (driveId, path, { offset = null, limit = null, ...query } = {}) => {
    const params = new URLSearchParams({ drive_id: driveId, path });
    if (Number.isFinite(offset)) params.set("offset", String(Math.max(0, Math.trunc(offset))));
    if (Number.isFinite(limit)) params.set("limit", String(Math.max(1, Math.trunc(limit))));
    applyAnswerQuery(params, query);
    return answersPayload(
      await getJson(`/api/v1/forms/responses?${params.toString()}`),
    );
  },
  formResponses: async (driveId, path) =>
    (await driveSource.formAnswers(driveId, path)).responses,
  formResponseCount: async (driveId, path) => {
    const data = await getJson(
      `/api/v1/forms/responses?drive_id=${encodeURIComponent(driveId)}&path=${encodeURIComponent(path)}&count=1`,
    );
    return Number(data?.count) || 0;
  },
  formSummary: async (driveId, path) =>
    summaryPayload(
      await getJson(
        `/api/v1/forms/summary?drive_id=${encodeURIComponent(driveId)}&path=${encodeURIComponent(path)}`,
      ),
    ),
  // The server builds the whole CSV, so exporting ten thousand responses
  // never has to hold the rows in this tab.
  formUsage: async (driveId, path) =>
    getJson(
      `/api/v1/forms/usage?drive_id=${encodeURIComponent(driveId)}&path=${encodeURIComponent(path)}`,
    ),
  /** @type {(driveId: string, path: string, opts?: FormAnswerQuery & { format?: "csv" | "xlsx" }) => string} */
  formExportUrl: (driveId, path, { format = "csv", ...query } = {}) => {
    const params = new URLSearchParams({ drive_id: driveId, path });
    applyAnswerQuery(params, query);
    params.set("format", format === "xlsx" ? "xlsx" : "csv");
    return `/api/v1/forms/export?${params.toString()}`;
  },
  formSqlite: async (driveId, path) => {
    const params = new URLSearchParams({ drive_id: driveId, path });
    const res = await apiFetch(`/api/v1/forms/sqlite?${params.toString()}`);
    await requireOk(res, "Luna couldn't open this form's answers.");
    return {
      bytes: new Uint8Array(await res.arrayBuffer()),
      revision: Number(res.headers.get("x-form-revision")) || 0,
    };
  },
  saveFormSqlite: async (driveId, path, bytes, revision) => {
    const params = new URLSearchParams({
      drive_id: driveId,
      path,
      revision: String(revision),
    });
    const res = await apiFetch(`/api/v1/forms/sqlite?${params.toString()}`, {
      method: "PUT",
      headers: { "Content-Type": "application/vnd.sqlite3" },
      body: bytes,
    });
    await requireOk(res, "Luna couldn't save this form's answers.");
    return await res.json();
  },
  deleteFormResponse: (driveId, path, id) =>
    deleteJson(
      `/api/v1/forms/responses?drive_id=${encodeURIComponent(driveId)}&path=${encodeURIComponent(path)}&id=${encodeURIComponent(id)}`,
    ),
  // One request for many answers. Ids go in the body, not the URL, so a long
  // selection never runs into URL length limits.
  deleteFormResponses: (driveId, path, ids) =>
    postJson("/api/v1/forms/responses/delete", {
      drive_id: driveId,
      path,
      ids: Array.from(ids, String),
    }),
  clearFormResponses: (driveId, path) =>
    deleteJson(
      `/api/v1/forms/responses?drive_id=${encodeURIComponent(driveId)}&path=${encodeURIComponent(path)}&clear=1`,
    ),
  // Pictures are copied beside the form, so the answer link only ever
  // shows files that belong to it. Both return the stored picture's name.
  copyFormPicture: async (driveId, formPath, sourcePath) => {
    const data = await postJson("/api/v1/forms/picture", {
      drive_id: driveId,
      path: formPath,
      source: sourcePath,
    });
    return String(data?.name || "");
  },
  uploadFormPicture: async (driveId, formPath, file) => {
    const form = new FormData();
    form.append("file", file);
    const data = await postForm(
      `/api/v1/forms/picture-upload?drive_id=${encodeURIComponent(driveId)}&path=${encodeURIComponent(formPath)}`,
      form,
    );
    return String(data?.name || "");
  },
};

/**
 * Build the guest-side source for one share link. `meta.kind` decides how
 * paths resolve: a file link has one fixed target (path stays ""), a folder
 * link treats paths as relative to the shared folder.
 *
 * @param {{ token: string, password?: string, kind?: string, fileName?: string, caps?: string|number }} opts
 */
export function shareSource({ token, password = "", kind = "folder", fileName = "", caps = 0 }) {
  const capsNum = capsBits(caps);
  const canView = (capsNum & CAP.VIEW) !== 0;
  const canEdit = (capsNum & CAP.EDIT) !== 0;
  const isFile = kind === "file";
  // Header values cannot carry non-Latin-1 text, so an emoji or em dash in a
  // share password would otherwise fail before the request left the browser.
  const headers = () =>
    password
      ? {
          "X-Share-Password-Utf8": btoa(
            String.fromCharCode(...new TextEncoder().encode(password)),
          ),
        }
      : {};
  const fetchWithAuth = (url, options = {}) =>
    apiFetch(url, { ...options, headers: { ...headers(), ...(options.headers || {}) } });
  // A file link has exactly one target — the shared file itself. The guest
  // path space is empty, so any `path` a component carries is dropped.
  const rel = (path) => (isFile ? "" : path);

  /**
   * Chunked guest upload — same pipeline as the signed-in one. `opts.headers`
   * carries optional per-save headers.
   * @param {string} path
   * @param {string} name
   * @param {Blob} blob
   * @param {{ overwrite?: boolean, keepBoth?: boolean, signal?: AbortSignal, headers?: object, onSession?: (uploadId: string) => void, onProgress?: (loaded: number, total: number) => void, onRetry?: (attempt: number) => void, coverage?: number }} [opts]
   */
  async function uploadBlob(path, name, blob, { overwrite = false, keepBoth = false, signal, headers: extraHeaders, onSession, onProgress, onRetry, coverage } = {}) {
    const reqHeaders = () => ({ ...headers(), ...(extraHeaders || {}) });
    const folder = isFile ? "" : (parentPath(path) ?? "");
    const session = await postJson(
      `/s/${token}/upload`,
      {
        name: isFile ? fileName || name : name,
        size: blob.size,
        ...(folder ? { path: folder } : {}),
      },
      { headers: reqHeaders(), signal },
    );
    let uploadId = session.upload_id;
    onSession?.(uploadId);
    let completing = false;
    try {
      await sendChunks({
        blob,
        url: `/s/${token}/upload/${session.upload_id}`,
        headers: reqHeaders(),
        signal,
        onProgress,
        onRetry,
      });
      completing = true;
      const complete = new URLSearchParams();
      if (overwrite) complete.set("overwrite", "1");
      else if (keepBoth) complete.set("keep_both", "1");
      if (typeof coverage === "number") complete.set("coverage", String(coverage));
      const completeQuery = complete.toString();
      return await postJson(
        `/s/${token}/upload/${session.upload_id}/complete${completeQuery ? `?${completeQuery}` : ""}`,
        {},
        { headers: reqHeaders(), signal },
      );
    } catch (err) {
      if (completing && isNameClash(err)) throw keepSessionError(err, uploadId);
      void deleteJson(`/s/${token}/upload/${uploadId}`, { headers: reqHeaders() }).catch(() => {});
      throw err;
    }
  }

  /**
   * Finish a guest upload whose bytes are all on Luna after a name clash was answered.
   * @param {string} _driveId
   * @param {string} uploadId
   * @param {"replace" | "keep_both"} [onConflict]
   */
  async function completeUpload(_driveId, uploadId, onConflict) {
    const conflict = conflictQuery(onConflict);
    try {
      return await postJson(
        `/s/${token}/upload/${uploadId}/complete${conflict ? `?${conflict}` : ""}`,
        {},
        { headers: headers() },
      );
    } catch (err) {
      if (isNameClash(err)) throw keepSessionError(err, uploadId);
      void deleteJson(`/s/${token}/upload/${uploadId}`, { headers: headers() }).catch(() => {});
      throw err;
    }
  }

  // Dropping files on a file link replaces the shared file — the server
  // pins the name; `overwrite` is only honored on edit-capable links.
  /**
   * @param {string} _driveId
   * @param {File} file
   * @param {string} destPath
   * @param {string} name
   * @param {UploadFileOptions} [opts]
   */
  const uploadFile = (_driveId, file, destPath, name, { signal, onSession, onProgress, onConflict, onRetry } = {}) =>
    uploadBlob(joinPath(destPath, name), name, file, {
      overwrite: (isFile && canEdit) || onConflict === "replace",
      keepBoth: onConflict === "keep_both",
      signal,
      onSession,
      onProgress,
      onRetry,
    });

  /**
   * @param {string} _driveId
   * @param {string} path
   * @param {FormAnswerQuery & { offset?: number, limit?: number }} [opts]
   */
  async function fetchAnswers(_driveId, path, { offset = null, limit = null, ...query } = {}) {
    const params = new URLSearchParams();
    const p = rel(path);
    if (p) params.set("path", p);
    if (Number.isFinite(offset)) params.set("offset", String(Math.max(0, Math.trunc(offset))));
    if (Number.isFinite(limit)) params.set("limit", String(Math.max(1, Math.trunc(limit))));
    applyAnswerQuery(params, query);
    const q = params.toString();
    return answersPayload(
      await getJson(`/s/${token}/responses${q ? `?${q}` : ""}`, { headers: headers() }),
    );
  }

  /**
   * Totals for a guest who can manage this form. The member route is
   * `/api/v1/forms/summary`; the link-scoped twin carries the same data.
   * @param {string} _driveId
   * @param {string} path
   */
  async function fetchSummary(_driveId, path) {
    const params = new URLSearchParams();
    const p = rel(path);
    if (p) params.set("path", p);
    const q = params.toString();
    return summaryPayload(
      await getJson(`/s/${token}/summary${q ? `?${q}` : ""}`, { headers: headers() }),
    );
  }

  return {
    kind: "share",
    guest: true,
    // Guests share the same Yjs rooms as members: a view link joins read-only
    // and an edit link may send ops. The hub allows text, form, diagram and
    // whiteboard rooms; other kinds simply fail the socket and stay offline.
    collab: true,
    token,
    capsBits: capsNum,
    isFile,
    fetch: fetchWithAuth,
    contentHref: (_driveId, path) => {
      const params = new URLSearchParams();
      const p = rel(path);
      if (p) params.set("path", p);
      const q = params.toString();
      return `/s/${token}/file${q ? `?${q}` : ""}`;
    },
    formFileHref: (_driveId, formPath, name) => {
      const params = new URLSearchParams();
      const p = rel(formPath);
      if (p) params.set("path", p);
      params.set("name", name);
      return `/s/${token}/form-file?${params}`;
    },
    downloadHref: (_driveId, path, kind) => {
      const params = new URLSearchParams();
      const p = rel(path);
      if (p) params.set("path", p);
      // Folders travel as zip; single files stream with download=1.
      if (kind === "dir") return `/s/${token}/zip?${params}`;
      params.set("download", "1");
      return `/s/${token}/file?${params}`;
    },
    collabWsUrl: (_driveId, path) =>
      `${wsBase()}/s/${token}/collab/ws?path=${encodeURIComponent(rel(path) || "")}`,
    listDir: async (_driveId, path, signal = undefined) => {
      // Upload-only links (drop boxes) can't see inside — the browser shows
      // its empty state with the upload affordances, no 403 noise.
      if (!canView) return [];
      const params = new URLSearchParams();
      if (path) params.set("path", path);
      const data = await getJson(`/s/${token}/list?${params}`, { headers: headers(), signal });
      return Array.isArray(data?.entries) ? data.entries : [];
    },
    stat: (_driveId, path, signal) => {
      const params = new URLSearchParams();
      const p = rel(path);
      if (p) params.set("path", p);
      return getJson(`/s/${token}/stat?${params}`, { headers: headers(), signal });
    },
    async fetchBytes(_driveId, path, signal) {
      const p = rel(path);
      const res = await fetchWithAuth(
        `/s/${token}/file${p ? `?path=${encodeURIComponent(p)}` : ""}`,
        { signal },
      );
      await requireOk(res, "Luna couldn't open this file.");
      return res.arrayBuffer();
    },
    async fetchText(_driveId, path, signal) {
      const p = rel(path);
      const res = await fetchWithAuth(
        `/s/${token}/file${p ? `?path=${encodeURIComponent(p)}` : ""}`,
        { signal },
      );
      await requireOk(res, "Luna couldn't open this file.");
      return res.text();
    },
    saveFile: (_driveId, path, name, blob, opts = {}) =>
      uploadBlob(path, name || pathBasename(path), blob, { overwrite: true, ...opts }),
    mkdir: (_driveId, path) =>
      postJson(`/s/${token}/mkdir`, { path }, { headers: headers() }),
    createFile: (_driveId, path) =>
      postJson(`/s/${token}/create`, { path }, { headers: headers() }),
    rename: (_driveId, path, newName) =>
      postJson(`/s/${token}/rename`, { path, new_name: newName }, { headers: headers() }),
    remove: (_driveId, path) =>
      deleteJson(`/s/${token}/file?path=${encodeURIComponent(path)}`, { headers: headers() }),
    move: (_driveId, paths, dest) =>
      postJson(`/s/${token}/move`, { paths, dest }, { headers: headers() }),
    uploadFile,
    completeUpload,
    cancelUpload: (_driveId, uploadId) =>
      deleteJson(`/s/${token}/upload/${uploadId}`, { headers: headers() }),
    cancelUploadUrl: (uploadId) => ({ url: `/s/${token}/upload/${uploadId}`, headers: headers() }),
    officeSession: (_driveId, path) =>
      postJson(`/s/${token}/office/session`, { path: rel(path) }, { headers: headers() }),
    formAnswers: fetchAnswers,
    formResponses: async (driveId, path) => (await fetchAnswers(driveId, path)).responses,
    formSummary: fetchSummary,
    /** @type {(driveId: string, path: string, opts?: FormAnswerQuery & { format?: "csv" | "xlsx" }) => string} */
    formExportUrl: (_driveId, path, { format = "csv", ...query } = {}) => {
      const params = new URLSearchParams();
      const p = rel(path);
      if (p) params.set("path", p);
      applyAnswerQuery(params, query);
      params.set("format", format === "xlsx" ? "xlsx" : "csv");
      return `/s/${token}/export?${params.toString()}`;
    },
    formResponseCount: async (_driveId, path) => {
      const params = new URLSearchParams();
      const p = rel(path);
      if (p) params.set("path", p);
      params.set("count", "1");
      const data = await getJson(`/s/${token}/responses?${params}`, { headers: headers() });
      return Number(data?.count) || 0;
    },
    deleteFormResponse: (_driveId, path, id) => {
      const params = new URLSearchParams();
      const p = rel(path);
      if (p) params.set("path", p);
      params.set("id", id);
      return deleteJson(`/s/${token}/responses?${params}`, { headers: headers() });
    },
    deleteFormResponses: (_driveId, path, ids) =>
      postJson(
        `/s/${token}/responses/delete`,
        { path: rel(path), ids: Array.from(ids, String) },
        { headers: headers() },
      ),
    copyFormPicture: async (_driveId, formPath, sourcePath) => {
      const data = await postJson(
        `/s/${token}/form-picture`,
        { path: rel(formPath), source: sourcePath },
        { headers: headers() },
      );
      return String(data?.name || "");
    },
    uploadFormPicture: async (_driveId, formPath, file) => {
      const params = new URLSearchParams();
      const p = rel(formPath);
      if (p) params.set("path", p);
      const form = new FormData();
      form.append("file", file);
      const q = params.toString();
      const data = await postForm(`/s/${token}/form-picture-upload${q ? `?${q}` : ""}`, form, {
        headers: headers(),
      });
      return String(data?.name || "");
    },
    uploadBlob,
  };
}

export function fileSourceScope(source, driveId) {
  return source.kind === "share" ? `share:${source.token}` : driveId;
}

export function fileListKey(source, driveId, path) {
  const key = ["files", fileSourceScope(source, driveId)];
  return path === undefined ? key : [...key, path];
}

export function fileListPreviewKey(source, driveId, path) {
  return ["files", fileSourceScope(source, driveId), path, "preview"];
}

/** @type {import("react").Context<FileSource>} */
const FileSourceContext = createContext(driveSource);

export function FileSourceProvider({ source, children }) {
  return <FileSourceContext.Provider value={source}>{children}</FileSourceContext.Provider>;
}

FileSourceProvider.propTypes = {
  source: PropTypes.object.isRequired,
  children: PropTypes.node,
};

/** The active file source — the signed-in drive API unless overridden. */
export function useFileSource() {
  return useContext(FileSourceContext) || driveSource;
}
