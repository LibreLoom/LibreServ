// Uploads: one global pool for the whole tab (3 at a time, across every
// operation), a cheap name check before any bytes move, decisions for name
// clashes that park one item while the others keep going, and a folder walk
// that streams into the queue.

import { walkDropped } from "../collectUploadFiles.js";
import { joinPath, parentPath } from "../paths.js";
import { classifyError, existsDecision, isAbort } from "./errors.js";
import { folderBlocked, text } from "./copy.js";
import { createWorkQueue } from "./workQueue.js";

export const UPLOAD_PARALLEL = 3;

/** @param {string} relPath @returns {{ dir: string, name: string }} */
function splitRel(relPath) {
  const parts = String(relPath || "").replace(/^\/+/, "").split("/").filter(Boolean);
  const name = parts.pop() || "file";
  return { dir: parts.join("/"), name };
}

/** Coalesce small progress events from parallel chunk requests. */
function progressStep(size) {
  return Math.max(16 * 1024, Math.ceil(size / 200));
}

/** @param {any} env */
export function createUploadRunner(env) {
  const ready = createWorkQueue();
  let active = 0;

  // -- name check ------------------------------------------------------------

  /**
   * The names already in `destPath`, as Map<name, "file"|"dir">, or null when
   * unknown (a listing failed: the server's 409 is the safety net). Nested
   * folders are only listed when their parent has a folder with that name.
   */
  function knownNames(/** @type {any} */ op, /** @type {string} */ destPath) {
    const cache = env.rt(op).nameMaps;
    if (cache.has(destPath)) return cache.get(destPath);
    const promise = (async () => {
      try {
        if (destPath !== op.destFolder) {
          const parent = parentPath(destPath) ?? "";
          const parentNames = await knownNames(op, parent);
          if (!parentNames) return null;
          const leaf = destPath.slice(parent ? parent.length + 1 : 0);
          if (parentNames.get(leaf) !== "dir") return new Map();
        }
        const entries = await op.source.listDir(op.driveId, destPath);
        const map = new Map();
        for (const e of Array.isArray(entries) ? entries : []) {
          if (e?.name) map.set(e.name, e.kind === "dir" ? "dir" : "file");
        }
        return map;
      } catch {
        return null;
      }
    })();
    cache.set(destPath, promise);
    return promise;
  }

  // -- starting an operation ---------------------------------------------------

  function start(/** @type {any} */ op, /** @type {{ dropped?: any, files?: File[] }} */ { dropped, files }) {
    const droppedCount = dropped ? (dropped.entries?.length || 0) + (dropped.files?.length || 0) : 0;
    const count = files ? files.length : droppedCount;

    // The name shown in the pill: a lone file, or the folder that was dropped.
    if (files && files.length) {
      const firstSegments = new Set(files.map((f) => String(f.webkitRelativePath || "").split("/")[0]));
      const allNested = files.every((f) => String(f.webkitRelativePath || "").includes("/"));
      if (allNested && firstSegments.size === 1) {
        op.title = [...firstSegments][0];
        op.rootFolder = true;
      } else if (files.length === 1) {
        op.title = files[0].name;
      }
    } else if (dropped && droppedCount === 1) {
      if (dropped.entries?.length === 1) {
        op.title = dropped.entries[0].name;
        op.rootFolder = !!dropped.entries[0].isDirectory;
      } else {
        op.title = dropped.files[0].name;
      }
    }

    // A dropped folder counts as one entry but holds many files, and the walk
    // only finds that out later. A single-file link has room for one file, so
    // refuse it now instead of starting an upload that can't finish.
    const droppedFolder = Boolean(dropped?.entries?.some((e) => e?.isDirectory));
    if (op.source.isFile && (count > 1 || droppedFolder)) {
      env.patchOp(op, { error: text.singleFileLink, state: "failed" });
      env.settle(op);
      return;
    }

    if (files) {
      for (const file of files) {
        const { dir, name } = splitRel(file.webkitRelativePath || file.name);
        addFile(op, file, dir, name, file.webkitRelativePath || file.name);
      }
      env.settle(op);
      return;
    }

    const controller = new AbortController();
    env.rt(op).walkAbort = controller;
    op.walking = true;
    env.patchOp(op, {});
    walkDropped(dropped || { entries: [], files: [] }, {
      signal: controller.signal,
      onFile(file, relPath) {
        const { dir, name } = splitRel(relPath);
        addFile(op, file, dir, name, relPath);
      },
      onDir(relPath) {
        addFolder(op, relPath);
      },
      onError(relPath, err) {
        const { dir, name } = splitRel(relPath);
        void err; // the person can't act on the browser's reason; the row says what happened
        const item = env.makeItem({
          name,
          relPath,
          destPath: dir ? joinPath(op.destFolder, dir) : op.destFolder,
          state: "failed",
          error: text.unreadable,
          retryable: false,
        });
        env.addItem(op, item);
        env.notify(op, "error");
      },
    })
      .catch(() => {})
      .finally(() => {
        op.walking = false;
        env.settle(op);
      });
  }

  function addFile(
    /** @type {any} */ op,
    /** @type {File} */ file,
    /** @type {string} */ dir,
    /** @type {string} */ name,
    /** @type {string} */ relPath,
  ) {
    const item = env.makeItem({
      name,
      relPath,
      destPath: dir ? joinPath(op.destFolder, dir) : op.destFolder,
      size: file.size,
      file,
      conflict: null,
    });
    env.addItem(op, item);
    if (op.state !== "running") env.settle(op);
    void prepare(op, item);
  }

  /** Empty folders become real folders on Luna (every missing level). */
  function addFolder(/** @type {any} */ op, /** @type {string} */ relPath) {
    const { dir, name } = splitRel(relPath);
    const item = env.makeItem({
      name,
      relPath,
      destPath: dir ? joinPath(op.destFolder, dir) : op.destFolder,
      isDir: true,
      state: "running",
    });
    env.addItem(op, item);
    if (op.state !== "running") env.settle(op);
    void makeFolders(op, item, relPath);
  }

  /**
   * What is already at `path`: "file", "dir", or undefined when it isn't there
   * (or the source can't be asked). lunad answers 409 "A folder with this name
   * is already here." for a *file* of that name too, so its words can't tell
   * the two apart — asking the folder can.
   */
  async function kindAt(/** @type {any} */ op, /** @type {string} */ path) {
    if (typeof op.source.stat !== "function") return undefined;
    try {
      const stat = await op.source.stat(op.driveId, path);
      return stat?.kind === "dir" ? "dir" : "file";
    } catch {
      return undefined;
    }
  }

  async function makeFolders(/** @type {any} */ op, /** @type {any} */ item, /** @type {string} */ relPath) {
    const parts = relPath.split("/").filter(Boolean);
    let path = op.destFolder;
    // How many levels this call actually created, so the card can count
    // folders instead of files when a drop held no files at all.
    let made = 0;
    const stop = () => {
      env.patchItem(op, item, { state: "cancelled", foldersMade: made });
      env.settle(op);
    };
    try {
      for (const part of parts) {
        // Cancelling stops the levels that are left. A folder already made
        // stays, because Luna has it and nothing here can take it back.
        if (item.state === "cancelled") {
          stop();
          return;
        }
        path = joinPath(path, part);
        try {
          await op.source.mkdir(op.driveId, path);
          made += 1;
        } catch (err) {
          const e = /** @type {any} */ (err);
          const taken = e?.status === 409 || /already/i.test(String(e?.message || ""));
          if (!taken) throw err;
          // A folder of that name is what we wanted. A file of that name is
          // not: the folder can't be made through it, and saying it was made
          // would be untrue.
          if ((await kindAt(op, path)) === "file") {
            env.patchItem(op, item, {
              state: "failed",
              error: folderBlocked(item.name, part),
              retryable: true,
              offline: false,
              foldersMade: made,
            });
            env.notify(op, "error");
            env.settle(op);
            return;
          }
        }
      }
      if (item.state === "cancelled") {
        stop();
        return;
      }
      env.noteFolder(op, parentPath(path) ?? "");
      env.patchItem(op, item, { state: "done", foldersMade: made });
    } catch (err) {
      if (isAbort(err) || item.state === "cancelled") {
        stop();
        return;
      }
      const c = classifyError(err, op.kind);
      env.patchItem(op, item, {
        state: "failed",
        error: c.message,
        retryable: c.retryable,
        offline: c.offline,
        foldersMade: made,
      });
      env.notify(op, "error");
    }
    env.settle(op);
  }

  // -- name check and queueing -------------------------------------------------

  async function prepare(/** @type {any} */ op, /** @type {any} */ item) {
    if (!op.source.isFile) {
      const names = await knownNames(op, item.destPath);
      if (item.state !== "queued") return; // cancelled meanwhile
      const hit = names?.get(item.name);
      if (hit) {
        clash(op, item, hit);
        return;
      }
    }
    enqueue(op, item);
  }

  function enqueue(/** @type {any} */ op, /** @type {any} */ item) {
    ready.push({ op, item });
    pump();
  }

  /** A clash, found early or answered by the server. The policy decides without asking. */
  function clash(
    /** @type {any} */ op,
    /** @type {any} */ item,
    /** @type {"file"|"dir"} */ existingKind,
    /** @type {{ completeOnly?: boolean, uploadId?: string|null }} */ session = {},
  ) {
    const decision = existsDecision(existingKind);
    if (session.completeOnly) {
      item.completeOnly = true;
      item.uploadId = session.uploadId;
    }
    // An earlier bulk answer did not cover a name the person just entered.
    if (!item.renamed && op.policy && decision.options.includes(op.policy)) {
      apply(op, item, op.policy);
      return;
    }
    env.patchItem(op, item, { state: "needs-decision", decision, error: null, retrying: false });
    env.notify(op, "warning");
    env.settle(op);
  }

  function apply(/** @type {any} */ op, /** @type {any} */ item, /** @type {string} */ choice) {
    if (choice === "skip") {
      endSession(op, item);
      env.patchItem(op, item, { state: "skipped", decision: null });
      env.settle(op);
      return;
    }
    env.patchItem(op, item, {
      state: "queued",
      decision: null,
      conflict: choice === "replace" ? "replace" : "keep_both",
    });
    enqueue(op, item);
  }

  /** A chunked upload whose bytes are on Luna but won't be used: drop the session. */
  function endSession(/** @type {any} */ op, /** @type {any} */ item) {
    if (item.uploadId && item.completeOnly) {
      void Promise.resolve(op.source.cancelUpload?.(op.driveId, item.uploadId)).catch(() => {});
    }
    item.uploadId = null;
    item.completeOnly = false;
  }

  // -- the pool ---------------------------------------------------------------

  function pump() {
    while (active < UPLOAD_PARALLEL && ready.length) {
      const entry = ready.shift();
      if (!entry || entry.item.state !== "queued") continue;
      if (!env.isAlive(entry.op)) continue;
      active += 1;
      void run(entry.op, entry.item).finally(() => {
        active -= 1;
        pump();
      });
    }
  }

  async function run(/** @type {any} */ op, /** @type {any} */ item) {
    const controller = new AbortController();
    const completeOnly = !!item.completeOnly;
    env.patchItem(op, item, {
      state: completeOnly ? "finishing" : "uploading",
      abort: controller,
      error: null,
      retrying: false,
    });
    const size = item.size || 0;
    try {
      /** @type {any} */
      let entry;
      if (completeOnly) {
        if (typeof op.source.completeUpload !== "function") throw new Error("This link can't finish an upload.");
        entry = await op.source.completeUpload(op.driveId, item.uploadId, item.conflict);
      } else {
        entry = await op.source.uploadFile(op.driveId, item.file, item.destPath, item.name, {
          signal: controller.signal,
          onConflict: item.conflict || undefined,
          onSession: (/** @type {string} */ id) => {
            item.uploadId = id;
          },
          onProgress: (/** @type {number} */ loaded) => {
            const received = Math.min(loaded, size);
            const finishing = size > 0 && received >= size;
            const tiny = received <= item.received || received - item.received < progressStep(size);
            if (tiny && !item.retrying && !(finishing && item.state === "uploading")) return;
            env.patchItem(op, item, {
              received,
              retrying: false,
              ...(finishing && item.state === "uploading" ? { state: "finishing" } : {}),
            });
          },
          onRetry: () => env.patchItem(op, item, { retrying: true }, { urgent: true }),
        });
      }
      env.noteFolder(op, item.destPath);
      env.patchItem(op, item, {
        state: "done",
        received: size,
        abort: null,
        uploadId: null,
        completeOnly: false,
        retrying: false,
        finalName: typeof entry?.name === "string" ? entry.name : item.name,
      });
    } catch (err) {
      handleError(op, item, err);
    }
    env.settle(op);
  }

  function handleError(/** @type {any} */ op, /** @type {any} */ item, /** @type {unknown} */ err) {
    if (item.state === "cancelled") return;
    if (isAbort(err)) {
      env.patchItem(op, item, { state: "cancelled", abort: null });
      return;
    }
    const e = /** @type {any} */ (err);
    const c = classifyError(err, op.kind);
    if (c.decision?.type === "exists" && !op.source.isFile) {
      env.patchItem(op, item, { abort: null, retrying: false });
      clash(op, item, c.decision.existingKind, {
        completeOnly: !!e?.completeOnly,
        uploadId: e?.uploadId ?? null,
      });
      return;
    }
    env.patchItem(op, item, {
      state: "failed",
      abort: null,
      retrying: false,
      error: c.message,
      retryable: c.retryable,
      offline: c.offline,
      renameable: !!c.renameable && !op.source.isFile,
    });
    env.notify(op, "error");
  }

  // -- the store's actions -----------------------------------------------------

  return {
    start,

    decide(/** @type {any} */ op, /** @type {any} */ item, /** @type {string} */ choice) {
      apply(op, item, choice);
    },

    rename(/** @type {any} */ op, /** @type {any} */ item, /** @type {string} */ name) {
      endSession(op, item);
      if (!op.rootFolder && op.items.length === 1 && op.title === item.name) {
        env.patchOp(op, { title: name });
      }
      env.patchItem(op, item, {
        name,
        state: "queued",
        error: null,
        renameable: false,
        renamed: true,
        conflict: null,
        received: 0,
      });
      enqueue(op, item);
      env.settle(op);
    },

    retry(/** @type {any} */ op, /** @type {any[]} */ targets) {
      for (const item of targets) {
        if (item.isDir) {
          env.patchItem(op, item, { state: "running", error: null, offline: false });
          void makeFolders(op, item, item.relPath);
          continue;
        }
        if (!item.file) continue;
        item.uploadId = null;
        item.completeOnly = false;
        env.patchItem(op, item, {
          state: "queued",
          error: null,
          offline: false,
          received: 0,
        });
        enqueue(op, item);
      }
      env.settle(op);
    },

    cancel(/** @type {any} */ op, /** @type {any|undefined} */ item = undefined) {
      const stop = (/** @type {any} */ it) => {
        if (it.state === "uploading" || it.state === "finishing") {
          env.patchItem(op, it, { state: "cancelled" });
          it.abort?.abort();
        } else if (it.state === "queued") {
          env.patchItem(op, it, { state: "cancelled" });
        } else if (it.state === "running" && it.isDir) {
          // A folder being made: makeFolders checks this before its next level.
          env.patchItem(op, it, { state: "cancelled" });
        } else if (it.state === "needs-decision") {
          endSession(op, it);
          env.patchItem(op, it, { state: "cancelled", decision: null });
        } else if (it.state === "failed") {
          endSession(op, it);
        }
      };
      if (item) {
        stop(item);
        return;
      }
      env.rt(op).walkAbort?.abort();
      op.walking = false;
      for (const it of op.items) stop(it);
    },

    hasWork() {
      return env.ops.some(
        (op) =>
          (op.kind === "upload" || op.kind === "gallery") &&
          (op.walking ||
            op.items.some((i) => ["queued", "uploading", "finishing", "needs-decision"].includes(i.state))),
      );
    },

    /** Chunked sessions still open on Luna, for the `pagehide` clean-up. */
    sessions() {
      const out = [];
      for (const op of env.ops) {
        if (op.kind !== "upload" && op.kind !== "gallery") continue;
        for (const item of op.items) {
          if (item.uploadId && ["uploading", "finishing", "needs-decision"].includes(item.state)) {
            out.push({ source: op.source, driveId: op.driveId, uploadId: item.uploadId });
          }
        }
      }
      return out;
    },
  };
}
