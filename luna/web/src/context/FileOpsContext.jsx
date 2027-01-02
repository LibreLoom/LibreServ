/* eslint-disable react-refresh/only-export-components */
// One file operation store per browser tab. It mounts above <Routes>, so route
// changes never unmount it and /s/:token (outside AppShell) shares it.
//
// The fileOps store and its upload/job/request runners stay out of the initial
// entry bundle: most page loads never start a file task. A small proxy holds
// the empty state until the first task starts or sessionStorage reports jobs
// that need resuming after a reload.

import { createContext, useContext, useEffect, useRef, useSyncExternalStore } from "react";
import PropTypes from "prop-types";
import { useQueryClient } from "@tanstack/react-query";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { withCsrfHeaders } from "../lib/api.js";

/** @typedef {import("../lib/fileOps/store.js").FileOpsState} FileOpsState */
/** @typedef {ReturnType<typeof import("../lib/fileOps/store.js").createFileOpsStore>} FileOpsStore */

/** @type {FileOpsState} */
const EMPTY_STATE = { ops: [] };
const JOBS_STORAGE_KEY = "luna.fileOps.jobs";

/** @type {import("react").Context<FileOpsStore|null>} */
const FileOpsContext = createContext(null);

function hasPersistedJobs() {
  try {
    if (typeof sessionStorage === "undefined") return false;
    const raw = sessionStorage.getItem(JOBS_STORAGE_KEY);
    if (!raw) return false;
    const data = JSON.parse(raw);
    return Array.isArray(data?.jobs) && data.jobs.some((j) => j && j.jobId && j.opId);
  } catch {
    return false;
  }
}

/**
 * Leaving the page drops uploads that are still going, so the browser asks first.
 * Jobs Luna has already accepted keep running, so they don't count.
 * @param {FileOpsStore} store
 */
function attachWindowGuards(store) {
  const onBeforeUnload = (/** @type {BeforeUnloadEvent} */ event) => {
    if (!store.hasBrowserWork()) return;
    event.preventDefault();
    event.returnValue = "";
  };
  // Chunked uploads leave a half-written session on Luna; ask it to forget them.
  const onPageHide = () => {
    for (const session of store.openUploadSessions()) {
      const target = session.source.cancelUploadUrl?.(session.uploadId);
      if (!target) continue;
      try {
        void fetch(target.url, {
          method: "DELETE",
          keepalive: true,
          credentials: "include",
          headers: withCsrfHeaders("DELETE", target.headers),
        }).catch(() => {});
      } catch {
        // The page is going away; nothing to report to.
      }
    }
  };
  const onOnline = () => store.retryOffline();
  window.addEventListener("beforeunload", onBeforeUnload);
  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("online", onOnline);
  return () => {
    window.removeEventListener("beforeunload", onBeforeUnload);
    window.removeEventListener("pagehide", onPageHide);
    window.removeEventListener("online", onOnline);
  };
}

/**
 * Proxy store that preserves FileOpsStore's exact shape and referential
 * identity across renders while deferring store.js until the first file task
 * starts or persisted jobs need resuming.
 *
 * @param {{
 *   queryClient: import("@tanstack/react-query").QueryClient,
 *   addToast: (toast: any) => unknown,
 * }} deps
 */
function createLazyFileOpsStore({ queryClient, addToast }) {
  /** @type {FileOpsStore|null} */
  let realStore = null;
  /** @type {Promise<FileOpsStore|null>|null} */
  let loadPromise = null;
  /** @type {(() => void)|null} */
  let realUnsub = null;
  /** @type {(() => void)|null} */
  let detachGuards = null;
  let mounted = false;
  let destroyed = false;
  /** @type {Set<() => void>} */
  const listeners = new Set();
  /** @type {Array<(store: FileOpsStore) => void>} */
  const pending = [];

  function notify() {
    for (const fn of [...listeners]) fn();
  }

  function syncGuards() {
    if (mounted && realStore && !detachGuards && !destroyed) {
      detachGuards = attachWindowGuards(realStore);
    } else if ((!mounted || destroyed) && detachGuards) {
      detachGuards();
      detachGuards = null;
    }
  }

  function ensureLoaded() {
    if (destroyed || realStore || loadPromise) return;
    loadPromise = import("../lib/fileOps/store.js")
      .then(({ createFileOpsStore }) => {
        if (destroyed || !mounted) {
          if (!destroyed) loadPromise = null;
          pending.length = 0;
          return null;
        }
        const created = createFileOpsStore({
          queryClient,
          addToast,
          haptic,
        });
        realStore = created;
        realUnsub = created.subscribe(notify);
        syncGuards();
        const queued = pending.splice(0, pending.length);
        for (const run of queued) {
          try {
            run(created);
          } catch (err) {
            console.error(err);
          }
        }
        // Notify once even if queued was empty: createFileOpsStore may have
        // restored persisted jobs from sessionStorage before we subscribed.
        notify();
        return created;
      })
      .catch(() => {
        if (realStore) return realStore;
        loadPromise = null;
        const hadWork = pending.length > 0;
        pending.length = 0;
        if (hadWork && mounted && !destroyed) {
          addToast({
            type: "error",
            message: "Luna couldn't start that file task.",
            description: "Check your connection and try again.",
          });
        }
        return null;
      });
  }

  /** @param {(store: FileOpsStore) => string} fn @returns {string} */
  function runOrQueueStart(fn) {
    if (destroyed) return "";
    if (realStore) return fn(realStore);
    pending.push((s) => {
      fn(s);
    });
    ensureLoaded();
    return "";
  }

  /** @param {(store: FileOpsStore) => void} fn */
  function runIfActive(fn) {
    if (destroyed) return;
    if (realStore) {
      fn(realStore);
      return;
    }
    if (loadPromise) pending.push(fn);
  }

  /** @type {FileOpsStore} */
  const store = {
    startUpload(input) {
      return runOrQueueStart((s) => s.startUpload(input));
    },
    startJobs(input) {
      return runOrQueueStart((s) => s.startJobs(input));
    },
    startRequest(input) {
      return runOrQueueStart((s) => s.startRequest(input));
    },
    decide(opId, itemId, choice) {
      runIfActive((s) => s.decide(opId, itemId, choice));
    },
    decideAll(opId, choice) {
      runIfActive((s) => s.decideAll(opId, choice));
    },
    retry(opId, itemId) {
      runIfActive((s) => s.retry(opId, itemId));
    },
    renameUpload(opId, itemId, name) {
      if (destroyed) return undefined;
      if (realStore) return realStore.renameUpload(opId, itemId, name);
      if (loadPromise) {
        pending.push((s) => {
          s.renameUpload(opId, itemId, name);
        });
      }
      return undefined;
    },
    retryOffline() {
      runIfActive((s) => s.retryOffline());
    },
    cancel(opId, itemId) {
      runIfActive((s) => s.cancel(opId, itemId));
    },
    clearFailed(opId) {
      runIfActive((s) => s.clearFailed(opId));
    },
    dismiss(opId) {
      runIfActive((s) => s.dismiss(opId));
    },
    hasBrowserWork() {
      return realStore ? realStore.hasBrowserWork() : false;
    },
    openUploadSessions() {
      return realStore ? realStore.openUploadSessions() : [];
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    getState() {
      return realStore ? realStore.getState() : EMPTY_STATE;
    },
    destroy() {
      destroyed = true;
      pending.length = 0;
      syncGuards();
      realUnsub?.();
      realUnsub = null;
      realStore?.destroy();
      listeners.clear();
    },
  };

  /**
   * Tie window guards and persisted-job restoration to the provider's mount
   * lifecycle without destroying the store across StrictMode re-mounts.
   */
  function attach() {
    mounted = true;
    syncGuards();
    if (!realStore && hasPersistedJobs()) ensureLoaded();
    return () => {
      mounted = false;
      syncGuards();
    };
  }

  return { store, attach };
}

/**
 * @param {{ children?: import("react").ReactNode, store?: FileOpsStore }} props
 *   `store` lets a test hand in its own store.
 */
export function FileOpsProvider({ children, store: injected }) {
  const queryClient = useQueryClient();
  const { addToast } = useToast();
  const toastRef = useRef(addToast);
  toastRef.current = addToast;
  const lazyRef = useRef(/** @type {ReturnType<typeof createLazyFileOpsStore>|null} */ (null));
  if (!injected && !lazyRef.current) {
    lazyRef.current = createLazyFileOpsStore({
      queryClient,
      addToast: (toast) => toastRef.current(toast),
    });
  }
  const store = injected || /** @type {ReturnType<typeof createLazyFileOpsStore>} */ (lazyRef.current).store;

  useEffect(() => {
    if (injected) return attachWindowGuards(injected);
    return lazyRef.current?.attach();
  }, [injected]);

  return <FileOpsContext.Provider value={store}>{children}</FileOpsContext.Provider>;
}

FileOpsProvider.propTypes = {
  children: PropTypes.node,
  store: PropTypes.object,
};

/**
 * The actions: startUpload, startJobs, startRequest, decide, decideAll, retry,
 * cancel, clearFailed, dismiss, hasBrowserWork. The object never changes.
 * @returns {FileOpsStore}
 */
export function useFileOps() {
  const store = useContext(FileOpsContext);
  if (!store) throw new Error("useFileOps must be used within a FileOpsProvider");
  return store;
}

/**
 * Read state through a selector. The selector must return a stable value for
 * the same state (a field, or one of the memoized helpers in
 * lib/fileOps/selectors.js), never a fresh array or object.
 * @template T
 * @param {(state: FileOpsState) => T} [selector]
 * @returns {T}
 */
export function useFileOpsState(selector) {
  const store = useFileOps();
  const read = () => {
    const state = store.getState();
    return selector ? selector(state) : /** @type {any} */ (state);
  };
  return useSyncExternalStore(store.subscribe, read, read);
}
