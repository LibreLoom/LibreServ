import { useEffect, useId, useRef, useState } from "react";
import PropTypes from "prop-types";
import EditorLoadingScreen from "../EditorLoadingScreen.jsx";
import EditorFilePicker from "../EditorFilePicker.jsx";
import OfficeIssueCard from "./OfficeIssueCard.jsx";
import { useOptionalAuth } from "../../../context/AuthContext.jsx";
import { useTheme } from "@libreloom/ui/hooks/useTheme.jsx";
import { useFileSource } from "../../../lib/fileSource.jsx";
import { parentPath, pathBasename } from "../../../lib/paths.js";
import { perfEnd } from "../../../lib/perf.js";
import {
  canSaveOfficeExt,
  createEuroOfficeSession,
  bundleUrl,
  emitEuroOfficeSaved,
  getEuroOfficeHistoryIndex,
  resetEuroOfficeModified,
  EuroOfficeUnavailableError,
  requestEuroOfficeSaveLock,
  releaseEuroOfficeSaveLock,
  restoreEuroOfficeEditing,
  listEuroOfficeVersions,
  prepareEuroOfficeHistoryVersion,
  restoreEuroOfficeVersion,
  ensureOfficeBundle,
  euroOfficeDocumentType,
  isEuroOfficeApiUrlCurrent,
  watchEuroOfficeFocus,
  loadEuroOfficeDocsApi,
  withEuroOfficeDocsApiLock,
  downloadEuroOfficeDocument,
  patchEuroOfficeDownloadAs,
  patchEuroOfficeImages,
  patchEuroOfficeReconnect,
  patchEuroOfficeSaveState,
  saveEuroOfficeDocument,
  watchEuroOfficeChanges,
  watchEuroOfficeSaved,
  watchEuroOfficeSocket,
} from "./euroOfficeApi.js";
import { collabPresenceLabel } from "../collabPresence.js";
import { CollabSocket } from "./collabSocket.js";

const OPEN_TIMEOUT_MS = 60_000;
// Autosave is debounced: it fires once the user pauses for AUTOSAVE_IDLE_MS
// (serializing mid-keystroke would jank the editor), but never lets the doc
// stay stale past AUTOSAVE_MAX_MS during continuous typing. Failed saves
// retry after AUTOSAVE_RETRY_MS instead of hot-looping.
const AUTOSAVE_IDLE_MS = 2_000;
const AUTOSAVE_MAX_MS = 15_000;
const AUTOSAVE_RETRY_MS = 5_000;
const AUTOSAVE_TICK_MS = 250;
// A save that never resolves (dead converter worker, stalled upload) must
// still release the save lock — otherwise autosave and the Save button
// stay wedged forever behind savingRef.
const SAVE_TIMEOUT_MS = 180_000;

/**
 * @typedef {{
 *   destroyEditor?: () => void,
 *   refreshHistory?: (data: any) => void,
 *   setHistoryData?: (data: any) => void,
 *   showMessage?: (title: string, msg?: string) => void,
 * }} EuroOfficeEditor
 */

/**
 * Absolute URL for a public Luna web asset (DocsAPI logo must be absolute).
 * @param {string} path
 */
function publicAssetUrl(path) {
  if (typeof window === "undefined") return path;
  const base = window.location.origin.replace(/\/$/, "");
  return `${base}${path.startsWith("/") ? path : `/${path}`}`;
}

/**
 * EuroOffice DocsAPI host. The editor runs fully in this browser: x2t.wasm
 * converts the file to the editor's internal format, lunad stores the bundle
 * and relays co-editing between open tabs, and saving is the same path —
 * serialize live, convert back, upload. FileViewer owns the fullscreen
 * chrome; this component mounts the editor and reports presence upward.
 *
 * @param {{
 *   driveId: string,
 *   path: string,
 *   canWrite?: boolean,
 *   onSaved?: () => void,
 *   onPresenceChange?: (label: string) => void,
 *   onSaveStateChange?: (hasUnsaved: boolean) => void,
 *   onRegisterSave?: (save: (() => Promise<unknown>) | null, recovery?: { download?: () => Promise<{ blob: Blob, filename?: string } | null> } | null) => void,
 *   onUnavailable?: () => void,
 *   onClose?: () => void,
 *   requestClose?: () => void,
 * }} props
 */
export default function EuroOfficeHost({
  driveId,
  path,
  canWrite = false,
  onSaved,
  onPresenceChange,
  onSaveStateChange,
  onRegisterSave,
  onUnavailable,
  onClose,
  requestClose,
}) {
  const mountId = useId().replace(/:/g, "");
  const placeholderId = `luna-eurooffice-${mountId}`;
  const mountRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const editorRef = useRef(/** @type {EuroOfficeEditor | null} */ (null));
  const dirtyRef = useRef(false);
  const dirtySinceRef = useRef(0);
  // Bumped on every edit (local or foreign). A save only clears the dirty
  // flag if this hasn't moved since the document was serialized — edits that
  // land during the convert + upload are not in the file being written.
  const editSeqRef = useRef(0);
  // Undo-history position at the last save (or at open). The sdk only
  // reports "modified" on a false -> true flip, so a mismatch here marks edits
  // it didn't announce.
  const savedHistoryIdxRef = useRef(/** @type {number | null} */ (null));
  const lastEditRef = useRef(0);
  // Highest op index known to be persisted (our own save or a peer's
  // lunaSaved). Ops at or below it can't dirty the doc.
  const lastSavedIdxRef = useRef(/** @type {number | null} */ (null));
  // A peer's lunaSaved awaiting verification — `undefined` when none is
  // pending, `null` when the saver didn't report an index (clear at idle),
  // else the snapshot's op index.
  const peerSavedRef = useRef(/** @type {number | null | undefined} */ (undefined));
  const lastSaveAttemptRef = useRef(0);
  const savingRef = useRef(false);
  const saveFnRef = useRef(/** @type {(() => Promise<unknown>) | null} */ (null));
  const activeSaveRef = useRef(/** @type {Promise<boolean> | null} */ (null));
  const liveDownloadRef = useRef(/** @type {(() => Promise<null>) | null} */ (null));
  const errorHasUnsavedRef = useRef(false);
  const saveKeyHandlerRef = useRef(/** @type {((e: KeyboardEvent) => void) | null} */ (null));
  const saveKeyDocRef = useRef(/** @type {Document | null} */ (null));
  // Callbacks via refs so a parent passing an unstable function identity
  // can't tear the whole DocsAPI editor down and remount it — an inline
  // `onSaved`/`onSaveStateChange` previously re-ran the mount effect on
  // every parent render (including the listing refresh each save triggers).
  const onSavedRef = useRef(onSaved);
  const onSaveStateChangeRef = useRef(onSaveStateChange);
  const onRegisterSaveRef = useRef(onRegisterSave);
  const onUnavailableRef = useRef(onUnavailable);
  onSavedRef.current = onSaved;
  onSaveStateChangeRef.current = onSaveStateChange;
  onRegisterSaveRef.current = onRegisterSave;
  onUnavailableRef.current = onUnavailable;
  // Bumped to force a full editor remount — the recovery path for the sdk's
  // coded "your document is stale" disconnects (it would otherwise park the
  // app in permanent view mode).
  const [reloadTick, setReloadTick] = useState(0);
  const [editorDoc, setEditorDoc] = useState(/** @type {Document | null} */ (null));
  // Whether the current mount reached "ready" — a failure after that is a
  // crash while editing ("it opened fine, it broke"), not a failed open.
  const sawReadyRef = useRef(false);
  // Font-load failures (errorCode -26) are retried by remounting once — a
  // single dropped font fetch is otherwise fatal to a healthy editing
  // session. Bounded so a genuinely broken pack still surfaces the card.
  const fontRetryAtRef = useRef(0);
  // Bounded to one automatic retry per open if the installed EuroOffice pack
  // rolls to a new content-addressed version mid-open.
  const packVersionRetriedRef = useRef(false);
  const source = useFileSource();
  // Guests have no AuthProvider — and even when one is present (a signed-in
  // visitor previewing a link), the scoped session's identity is canonical.
  const auth = useOptionalAuth();
  const user = source.guest ? null : auth?.user;
  const { resolvedTheme } = useTheme();
  const [status, setStatus] = useState(
    /** @type {"loading" | "error" | "ready"} */ ("loading"),
  );
  const [phase, setPhase] = useState("Starting EuroOffice…");
  const [error, setError] = useState("");
  const [errorHasUnsaved, setErrorHasUnsaved] = useState(false);
  const [peers, setPeers] = useState(/** @type {{ peer_id: number, username: string }[]} */ ([]));
  const [selfPeerId, setSelfPeerId] = useState(/** @type {number | null} */ (null));
  const name = pathBasename(path) || path;
  // The pack's Modern Dark / Modern Light themes are `theme-night` /
  // `theme-white`; `theme-dark` / `theme-light` are the older editor styles.
  const uiTheme = resolvedTheme === "dark" ? "theme-night" : "theme-white";

  useEffect(() => {
    // No room without a real file — an empty path 404s the upgrade, which
    // surfaces in the console as a failed connection. Guest sources have no
    // presence hub (the docstorage engine inside the editor still runs).
    if (!driveId || !path || source.collab === false) return;
    const sock = new CollabSocket(driveId, path);
    sock.onMessage = (/** @type {import("../collabDocSync.js").CollabFrame} */ msg) => {
      if (msg?.type === "welcome") {
        setPeers(Array.isArray(msg.peers) ? msg.peers : []);
        setSelfPeerId(typeof msg.peer_id === "number" ? msg.peer_id : null);
        return;
      }
      if (msg?.type === "peer_join" && msg.peer) {
        setPeers((prev) => {
          if (prev.some((p) => p.peer_id === msg.peer.peer_id)) return prev;
          return [...prev, msg.peer];
        });
        return;
      }
      if (msg?.type === "peer_leave") {
        setPeers((prev) => prev.filter((p) => p.peer_id !== msg.peer_id));
      }
    };
    sock.connect();
    return () => {
      sock.close();
    };
  }, [driveId, path, source]);

  const selfName = user?.display_name || user?.username || "";

  useEffect(() => {
    onPresenceChange?.(collabPresenceLabel(status, peers, canWrite, selfName, selfPeerId));
  }, [status, peers, canWrite, onPresenceChange, selfName, selfPeerId]);

  useEffect(() => {
    packVersionRetriedRef.current = false;
  }, [driveId, path, source]);

  useEffect(() => {
    // No file, no session — an empty path must not mint one or fall into
    // the unsupported-type branch (its "cannot open" error is a lie here).
    if (!driveId || !path) return;
    let cancelled = false;
    let timedOut = false;
    const isExpired = () => cancelled || timedOut;
    let editor = /** @type {EuroOfficeEditor | null} */ (null);
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timeoutId;
    /** @type {ReturnType<typeof setInterval> | undefined} */
    let autosaveId;
    /** @type {ReturnType<typeof setInterval> | undefined} */
    let watchdogId;
    /** @type {ReturnType<typeof setInterval> | undefined} */
    let downloadPatchId;
    /** @type {(() => void) | undefined} */
    let unsubSaved;
    /** @type {(() => void) | undefined} */
    let unsubChanges;
    /** @type {(() => void) | undefined} */
    let unsubStale;
    /** @type {(() => void) | undefined} */
    let unsubFocus;
    /** @type {(() => void) | undefined} */
    let unsubIframeStale;

    // A coded drop (error/disconnectReason: restore 4010, updateVersion
    // 4008, noCache 4009) is the server telling the client its document
    // view is stale. The sdk parks those in permanent view mode because we
    // don't implement its in-place refreshFile — remounting against the
    // current bundle IS the refresh.
    let reloadRequested = false;
    let recoveryPending = false;
    let recoveryInFlight = false;
    let canSave = false;
    /** @type {{ currentVersion: number, history: any[] } | null} */
    let officeHistory = null;
    /** @type {Set<number>} */
    const preparedPreviews = new Set();
    const hasLiveUnsavedEdits = () => {
      if (dirtyRef.current) return true;
      const liveFrame = /** @type {HTMLIFrameElement | null} */ (
        mountRef.current?.querySelector('iframe[name="frameEditor"]') ?? null
      );
      const histIdx = getEuroOfficeHistoryIndex(liveFrame);
      return (
        histIdx != null &&
        savedHistoryIdxRef.current != null &&
        histIdx !== savedHistoryIdxRef.current
      );
    };
    const enterRecovery = (message) => {
      recoveryPending = true;
      dirtyRef.current = true;
      onSaveStateChangeRef.current?.(true);
      errorHasUnsavedRef.current = true;
      setErrorHasUnsaved(true);
      setError(message);
      setStatus("error");
    };
    const requestReload = ({ force = false } = {}) => {
      if (reloadRequested || cancelled) return;
      if ((recoveryPending || errorHasUnsavedRef.current) && !force) return;
      if (!force && canSave && sawReadyRef.current && hasLiveUnsavedEdits()) {
        // A coded drop / reconnect exhaustion arrived while unsaved edits are
        // still in memory: flush them first, and if saving fails keep the live
        // iframe mounted for recovery instead of remounting over it.
        if (recoveryInFlight) return;
        recoveryInFlight = true;
        recoveryPending = true;
        dirtyRef.current = true;
        onSaveStateChangeRef.current?.(true);
        void (async () => {
          try {
            if (activeSaveRef.current) {
              await activeSaveRef.current.catch(() => false);
            }
            if (isExpired()) return;
            if (hasLiveUnsavedEdits() && saveFnRef.current) {
              await saveFnRef.current().catch(() => false);
            }
            if (isExpired()) return;
            if (!hasLiveUnsavedEdits()) {
              recoveryPending = false;
              requestReload({ force: true });
              return;
            }
            enterRecovery(
              "The editor lost its connection, and your latest changes may not be saved. Save and reopen, or download a copy before closing.",
            );
          } finally {
            recoveryInFlight = false;
          }
        })();
        return;
      }
      reloadRequested = true;
      setReloadTick((n) => n + 1);
    };

    (async () => {
      setStatus("loading");
      setPhase("Starting EuroOffice…");
      setError("");
      errorHasUnsavedRef.current = false;
      setErrorHasUnsaved(false);
      sawReadyRef.current = false;
      savedHistoryIdxRef.current = null;
      const docType = euroOfficeDocumentType(path);
      if (!docType) {
        setStatus("error");
        setError("EuroOffice cannot open this file type.");
        return;
      }
      try {
        // Mint the session and prepare the Editor.bin bundle first, then hold
        // the DocsAPI lock only across bounded script load + synchronous
        // `new DocEditor` so an overlapping open for another pack version
        // cannot swap `<script>` before EuroOffice's `getBasePath()` reads it,
        // while session refreshes and bundle preparation stay outside the lock.
        let session = await createEuroOfficeSession(driveId, path, source);
        if (cancelled) return;

        let userName = "";
        let userId = "luna-user";
        let write = false;
        let ext = "";
        const folder = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";

        // First opener converts the file to Editor.bin in this browser and
        // uploads the bundle; joiners find it already on Luna. Kept inside the
        // retry loop (outside the DocsAPI lock) so a pack roll right after
        // session creation refreshes the session once instead of flashing the
        // missing-pack card.
        setPhase("Opening with EuroOffice…");
        let preparedKey = null;
        let activeSavePromise = /** @type {Promise<boolean> | null} */ (null);
        let mounted = false;
        while (!mounted) {
          if (isExpired()) return;
          try {
            if (session.key !== preparedKey) {
              await ensureOfficeBundle(driveId, path, session, source);
              if (isExpired()) return;
              preparedKey = session.key;
            }

            // Arm the open timeout before DocsAPI bootstrap + lock acquisition so
            // a stalled bootstrap, refresh, or iframe still reaches a terminal
            // error state. Mark expired immediately before awaiting the bounded
            // stale-pack HEAD probe so no queued open or late callback can race it.
            if (!timeoutId) {
              timeoutId = setTimeout(async () => {
                if (isExpired() || sawReadyRef.current) return;
                timedOut = true;
                if (session?.api_url && !packVersionRetriedRef.current) {
                  const current = await isEuroOfficeApiUrlCurrent(session.api_url);
                  if (cancelled || sawReadyRef.current) return;
                  if (!current) {
                    packVersionRetriedRef.current = true;
                    requestReload();
                    return;
                  }
                }
                setStatus((prev) => {
                  if (prev !== "loading") return prev;
                  setError("EuroOffice is taking too long to open. Close the file and try again.");
                  return "error";
                });
              }, OPEN_TIMEOUT_MS);
            }

            mounted = await withEuroOfficeDocsApiLock(async () => {
              if (isExpired()) return false;
              const DocsAPI = await loadEuroOfficeDocsApi(session?.api_url);
              if (isExpired()) return false;

              userName =
                user?.display_name ||
                user?.username ||
                session?.user?.name ||
                (canWrite ? "Editor" : "Viewer");
              userId =
                user?.id != null
                  ? String(user.id)
                  : session?.user?.id != null
                    ? String(session.user.id)
                    : "luna-user";
              write =
                typeof session?.can_write === "boolean" ? session.can_write && canWrite : canWrite;
              ext = session.file_type || (name.split(".").pop() || "").toLowerCase();
              canSave = write && canSaveOfficeExt(ext);

              // DocsAPI replaces the placeholder node with the editor iframe, so
              // the placeholder is created imperatively — never as a JSX child of
              // mountRef. Any React-owned child here breaks reconciliation when
              // the iframe replaces it (insertBefore on a stale node crashes the
              // whole page, not just the editor). Recreate it if a previous mount
              // (or dev StrictMode double-mount) consumed it.
              if (!document.getElementById(placeholderId) && mountRef.current) {
                const div = document.createElement("div");
                div.id = placeholderId;
                div.className = "h-full w-full";
                mountRef.current.appendChild(div);
              }
              editor = new DocsAPI.DocEditor(placeholderId, {
                width: "100%",
                height: "100%",
                type: "desktop",
                documentType: session.document_type || docType,
                document: {
                  title: session.title || name,
                  url: session.document_url,
                  fileType: ext,
                  key: session.key,
                  permissions: {
                    edit: Boolean(write),
                    download: true,
                    print: true,
                    review: Boolean(write),
                    comment: Boolean(write),
                  },
                },
                // Flows into the docstorage handshake auth — lunad verifies it
                // against the drive+path the key was registered for.
                token: session.token,
                editorConfig: {
                  // Editable only when Luna can actually write the format back —
                  // letting a user edit an unsaveable format (e.g. legacy .doc)
                  // silently loses their work, since the editor's own "changes
                  // saved" caption only means "synced to the coauthoring session".
                  mode: canSave ? "edit" : "view",
                  lang: "en",
                  canCoAuthoring: true,
                  canBackToFolder: false,
                  canCreateNew: false,
                  // Must stay false: the app copies it into DocInfo
                  // .SupportsOnSaveDocument, which routes every user save
                  // (toolbar button, File -> Save, Ctrl+S) through the Document
                  // Server /downloadas endpoint we deliberately don't run —
                  // that path ends in the "error while trying to work with the
                  // document" toast. Real saves go through saveFnRef below.
                  canSaveDocumentToBinary: false,
                  user: { id: userId, name: userName },
                  customization: {
                    // help/feedback chrome is disabled and the logo is Luna's.
                    // AGPL attribution is kept in luna/THIRD_PARTY_EUROOFFICE.md
                    // rather than in the editor chrome.
                    anonymous: { request: false },
                    compactHeader: true,
                    compactToolbar: false,
                    feedback: false,
                    // The in-editor Save command expects a Document Server
                    // (/downloadas) we deliberately don't run — hide it and let
                    // FileViewer's Save button + autosave do the real browser-side
                    // save instead.
                    forcesave: false,
                    save: false,
                    help: false,
                    hideRightMenu: false,
                    autosave: true,
                    uiTheme,
                    logo: {
                      image: publicAssetUrl("/favicon.svg"),
                      imageDark: publicAssetUrl("/favicon-dark.svg"),
                      url: typeof window !== "undefined" ? window.location.origin : "",
                    },
                  },
                },
                events: {
                  onAppReady: () => {
                    if (isExpired()) return;
                    sawReadyRef.current = true;
                    packVersionRetriedRef.current = false;
                    setStatus("ready");
                  },
                  onDocumentReady: () => {
                    if (isExpired()) return;
                    // W12 (luna/perf): the document is open and editable.
                    perfEnd("W12");
                    sawReadyRef.current = true;
                    packVersionRetriedRef.current = false;
                    setStatus("ready");
                    // The iframe has navigated by now — hide the pack's statusbar
                    // caption ("All changes saved"), which means "changes synced to
                    // the collaboration server", not "file written to Luna storage".
                    // The rail save button is our single source of truth.
                    const hostIframe = /** @type {HTMLIFrameElement | null} */ (
                      mountRef.current?.querySelector('iframe[name="frameEditor"]') ?? null
                    );
                    if (savedHistoryIdxRef.current == null) {
                      savedHistoryIdxRef.current = getEuroOfficeHistoryIndex(hostIframe);
                    }
                    patchEuroOfficeImages(hostIframe);
                    const hostDoc = hostIframe?.contentDocument;
                    if (hostDoc) setEditorDoc(hostDoc);
                    if (hostDoc && !hostDoc.getElementById("luna-hide-status-action")) {
                      const style = hostDoc.createElement("style");
                      style.id = "luna-hide-status-action";
                      style.textContent = "#status-action,#label-action{visibility:hidden}";
                      hostDoc.head.appendChild(style);
                    }
                    // The frame owns a focus watchdog: while it is the focused
                    // browsing context and no real input inside owns DOM focus,
                    // the keyboard sink holds it. Luna chrome clicks blur the
                    // frame and the sdk never re-arms the sink on its own, so
                    // typing stayed dead until a window blur->focus.
                    unsubFocus?.();
                    unsubFocus = watchEuroOfficeFocus(hostIframe);
                    // Attach Ctrl+S interception to the live document (attaching
                    // right after `new DocEditor` hits the pre-navigation document,
                    // which the load throws away).
                    if (canSave && !saveKeyDocRef.current && hostDoc) {
                      saveKeyHandlerRef.current = (e) => {
                        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
                          e.preventDefault();
                          e.stopImmediatePropagation();
                          saveFnRef.current?.().catch(() => {});
                        }
                      };
                      hostDoc.addEventListener("keydown", saveKeyHandlerRef.current, true);
                      saveKeyDocRef.current = hostDoc;
                    }
                  },
                  onDocumentStateChange: (event) => {
                    if (event?.data === true) {
                      const now = Date.now();
                      if (!dirtyRef.current) dirtySinceRef.current = now;
                      lastEditRef.current = now;
                      editSeqRef.current += 1;
                      dirtyRef.current = true;
                      onSaveStateChangeRef.current?.(true);
                    }
                    // `false` (clean) is driven by our own save completion — the
                    // editor's internal flag never clears on this save path.
                  },
                  onRequestRefreshFile: () => {
                    // The sdk asks the host for a fresh document version after a
                    // coded "stale" drop — without this callback it falls back to
                    // setViewModeDisconnect and permanently flips the app to view
                    // mode. Remounting against the current bundle is our refresh.
                    requestReload();
                  },
                  // Version history is on by default: DocsAPI enables it only
                  // when this callback exists. Earlier versions are listed from
                  // Luna's drive store, previewed through the session's scoped
                  // URL, and restored server-side.
                  onRequestHistory: () => {
                    if (isExpired()) return;
                    void (async () => {
                      try {
                        // Flush any save already running, then unsaved edits,
                        // so the list's current version matches what the
                        // person sees.
                        if (activeSaveRef.current) {
                          await activeSaveRef.current.catch(() => false);
                        }
                        if (dirtyRef.current && saveFnRef.current) {
                          await saveFnRef.current().catch(() => false);
                        }
                        if (activeSaveRef.current) {
                          await activeSaveRef.current.catch(() => false);
                        }
                        if (isExpired()) return;
                        const data = await listEuroOfficeVersions(session);
                        if (isExpired()) return;
                        officeHistory = data;
                        editor?.refreshHistory?.(data);
                      } catch (err) {
                        if (isExpired()) return;
                        editor?.refreshHistory?.({
                          error:
                            err instanceof Error
                              ? err.message
                              : "Couldn't load version history. Try again.",
                        });
                      }
                    })();
                  },
                  onRequestHistoryData: (event) => {
                    if (isExpired()) return;
                    const payload =
                      event && typeof event === "object" && "data" in event
                        ? event.data
                        : event;
                    const version = Number(payload);
                    if (!Number.isFinite(version)) return;
                    void (async () => {
                      try {
                        const data = officeHistory ?? (await listEuroOfficeVersions(session));
                        if (isExpired()) return;
                        officeHistory = data;
                        const entry = data.history?.find((v) => v.version === version);
                        if (!entry) throw new Error("That version is no longer available.");
                        const fileType = entry.fileType || session.file_type || ext;
                        const isCurrent = version === data.currentVersion;
                        let url;
                        let token;
                        if (isCurrent) {
                          url = bundleUrl(session, `origin.${fileType}`);
                          token = session.token;
                        } else {
                          if (!preparedPreviews.has(version)) {
                            await prepareEuroOfficeHistoryVersion(session, version, fileType);
                            if (isExpired()) return;
                            preparedPreviews.add(version);
                          }
                          if (!entry.previewToken) {
                            throw new Error("Couldn't load that version. Try again.");
                          }
                          url = `${session.bundle_url}/__history/${version}/v.${encodeURIComponent(fileType)}`;
                          token = entry.previewToken;
                        }
                        editor?.setHistoryData?.({
                          version,
                          key: entry.key,
                          url,
                          fileType,
                          token,
                        });
                      } catch (err) {
                        if (isExpired()) return;
                        editor?.setHistoryData?.({
                          error:
                            err instanceof Error
                              ? err.message
                              : "Couldn't load that version. Try again.",
                        });
                      }
                    })();
                  },
                  ...(canSave
                    ? {
                        onRequestRestore: (event) => {
                          const payload =
                            event && typeof event === "object" && "data" in event
                              ? event.data
                              : event;
                          const version = Number(payload?.version ?? payload);
                          if (!Number.isFinite(version)) return;
                          void (async () => {
                            try {
                              if (activeSaveRef.current) {
                                await activeSaveRef.current.catch(() => false);
                              }
                              if (dirtyRef.current && saveFnRef.current) {
                                await saveFnRef.current().catch(() => false);
                              }
                              if (activeSaveRef.current) {
                                await activeSaveRef.current.catch(() => false);
                              }
                              if (isExpired()) return;
                              await restoreEuroOfficeVersion(session, version);
                              if (isExpired()) return;
                              requestReload({ force: true });
                            } catch (err) {
                              editor?.showMessage?.(
                                err instanceof Error
                                  ? err.message
                                  : "Couldn't restore that version. Try again.",
                              );
                            }
                          })();
                        },
                      }
                    : {}),
                  onRequestHistoryClose: () => {
                    // Leaving history mode remounts against the current bundle;
                    // requestReload flushes any unsaved edits first.
                    requestReload();
                  },
                  onError: (event) => {
                    if (isExpired()) return;
                    // The sdk's data is often an object/code, not a string — log the
                    // raw event so a real failure is diagnosable from the console.
                    if (/** @type {any} */ (import.meta).env?.DEV) {
                      console.warn("EuroOffice onError", event);
                    }
                    const code = event?.data?.errorCode;
                    // -26 (LoadingFontError): the editor died because one font fetch
                    // failed three times (including after a pack update retired this
                    // iframe's versioned URL). Preserve any unsaved edits before
                    // remounting so a mid-session pack swap never discards work.
                    if (code === -26) {
                      const showFontError = (unsaved) => {
                        if (unsaved) {
                          enterRecovery(
                            "The editor stopped because it couldn't load a font, and your latest changes may not be saved. Save and reopen, or download a copy before closing.",
                          );
                          return;
                        }
                        setError(
                          "The editor stopped because it couldn't load a font. If reopening the file doesn't help, this Luna's EuroOffice fonts are missing or out of date.",
                        );
                        setStatus("error");
                      };
                      if (hasLiveUnsavedEdits() && canSave) {
                        if (recoveryInFlight) return;
                        recoveryInFlight = true;
                        // Block background watchdog/socket remounts and keep the
                        // editor frame aware of unsaved edits while flushing.
                        recoveryPending = true;
                        dirtyRef.current = true;
                        onSaveStateChangeRef.current?.(true);
                        void (async () => {
                          try {
                            if (activeSavePromise) {
                              await activeSavePromise.catch(() => false);
                            }
                            if (isExpired()) return;
                            if (hasLiveUnsavedEdits() && saveFnRef.current) {
                              await saveFnRef.current().catch(() => false);
                            }
                            if (isExpired()) return;
                            const unsavedAfter = hasLiveUnsavedEdits();
                            if (!unsavedAfter && Date.now() - fontRetryAtRef.current > 60_000) {
                              recoveryPending = false;
                              fontRetryAtRef.current = Date.now();
                              requestReload({ force: true });
                              return;
                            }
                            if (!unsavedAfter) recoveryPending = false;
                            showFontError(unsavedAfter);
                          } finally {
                            recoveryInFlight = false;
                          }
                        })();
                        return;
                      }
                      if (Date.now() - fontRetryAtRef.current > 60_000) {
                        fontRetryAtRef.current = Date.now();
                        requestReload();
                        return;
                      }
                      showFontError(false);
                      return;
                    }
                    const unsavedOnCrash = sawReadyRef.current && hasLiveUnsavedEdits() && canSave;
                    if (unsavedOnCrash) {
                      enterRecovery(
                        typeof event?.data === "string"
                          ? event.data
                          : "The editor crashed, and your latest changes may not be saved. Save and reopen, or download a copy before closing.",
                      );
                      return;
                    }
                    let message;
                    if (typeof event?.data === "string") {
                      message = event.data;
                    } else if (sawReadyRef.current) {
                      message = "The editor crashed. Reopen the file to keep going.";
                    } else {
                      message =
                        "EuroOffice couldn't open this file. It may be damaged or in a format it can't read.";
                    }
                    setError(message);
                    setStatus("error");
                  },
                },
              });
              editorRef.current = editor;

              // If DocsAPI came from browser/memory cache while the appliance
              // rolled to a new pack version, the first uncached iframe request
              // gets a 404. Detect that on iframe load/error and retry once with
              // a fresh session.
              const mountedIframe = /** @type {HTMLIFrameElement | null} */ (
                mountRef.current?.querySelector('iframe[name="frameEditor"]') ?? null
              );
              if (mountedIframe && session?.api_url) {
                let staleCheckRunning = false;
                const checkStalePackIframe = async (forceFailIfRetried = false) => {
                  if (isExpired() || sawReadyRef.current || staleCheckRunning || !session?.api_url) {
                    return;
                  }
                  staleCheckRunning = true;
                  try {
                    const current = await isEuroOfficeApiUrlCurrent(session.api_url);
                    if (isExpired() || sawReadyRef.current) return;
                    if (!current) {
                      if (!packVersionRetriedRef.current) {
                        packVersionRetriedRef.current = true;
                        requestReload();
                        return;
                      }
                      if (forceFailIfRetried) {
                        if (onUnavailableRef.current) {
                          onUnavailableRef.current();
                        } else {
                          setStatus("error");
                          setError("EuroOffice couldn't start. Reopen the file to try again.");
                        }
                      }
                    }
                  } finally {
                    staleCheckRunning = false;
                  }
                };
                const onIframeLoad = () => {
                  if (isExpired() || sawReadyRef.current) return;
                  let hasScripts = true;
                  try {
                    const doc = mountedIframe.contentDocument;
                    if (doc) hasScripts = Boolean(doc.querySelector("script"));
                  } catch {
                    /* cross-origin guard; probe api_url directly */
                  }
                  void checkStalePackIframe(!hasScripts);
                };
                const onIframeError = () => {
                  if (isExpired() || sawReadyRef.current) return;
                  void checkStalePackIframe(true);
                };
                mountedIframe.addEventListener("load", onIframeLoad);
                mountedIframe.addEventListener("error", onIframeError);
                unsubIframeStale = () => {
                  mountedIframe.removeEventListener("load", onIframeLoad);
                  mountedIframe.removeEventListener("error", onIframeError);
                };
              }
              return true;
            });
          } catch (loadErr) {
            if (
              !(loadErr instanceof EuroOfficeUnavailableError) ||
              !session?.api_url ||
              packVersionRetriedRef.current ||
              isExpired()
            ) {
              throw loadErr;
            }
            // Refresh outside the lock and reuse the refreshed session directly
            // (preparing its bundle if the server issued a new key, e.g. for a
            // read-only open) instead of discarding it and minting a third key.
            const refreshed = await createEuroOfficeSession(driveId, path, source);
            if (isExpired()) return;
            if (!refreshed?.api_url || refreshed.api_url === session.api_url) {
              throw loadErr;
            }
            packVersionRetriedRef.current = true;
            session = refreshed;
            continue;
          }
          if (!mounted || isExpired()) return;
        }

        // Returns true only when the file was actually serialized and
        // uploaded — callers (Save button, save-and-close) must be able to
        // tell "nothing happened" from "saved" so failures never pass as
        // success.
        const doSave = async () => {
          if (savingRef.current) return false;
          savingRef.current = true;
          const run = (async () => {
            // DocsAPI replaceChild()s the placeholder with the iframe, so
            // it's a direct child of our mount — never inside the id'd div.
            const iframe = /** @type {HTMLIFrameElement | null} */ (
              mountRef.current?.querySelector('iframe[name="frameEditor"]') ?? null
            );
            const co = /** @type {any} */ (iframe?.contentWindow)?.Asc?.editor
              ?.CoAuthoringApi?._CoAuthoringApi;
            let saveLocked = false;
            try {
              // Cross-client save exclusion over Luna's own election frame —
              // the sdk's isSaveLock/unSaveLock would park its connection in
              // AskSaveChanges for the whole serialize+upload, buffering every
              // askLock (i.e. freezing the saver's own typing), and an
              // unanswered unSaveLock wedges it for good. Denial means a peer
              // is mid-save: leave the doc dirty so the next autosave tick
              // retries.
              saveLocked = await requestEuroOfficeSaveLock(iframe);
              if (!saveLocked) return false;
              // The op index our live doc holds right now — the serialized
              // Editor.bin will contain every op up to this point. Sent with
              // the lunaSaved notice so peers can tell whether their own edits
              // made the snapshot (a peer holding newer ops stays dirty and
              // autosaves the tail itself).
              const snapshotIndex =
                typeof co?.changesIndex === "number" ? co.changesIndex : null;
              const snapshotSeq = editSeqRef.current;
              const snapshotHistoryIdx = getEuroOfficeHistoryIndex(iframe);
              const saveAbort = typeof AbortController !== "undefined" ? new AbortController() : null;
              let timeout;
              const timedOut = new Promise((_, reject) => {
                timeout = setTimeout(() => {
                  saveAbort?.abort();
                  reject(new Error("Saving took too long. Try again."));
                }, SAVE_TIMEOUT_MS);
              });
              try {
                await Promise.race([
                  saveEuroOfficeDocument(
                    iframe,
                    driveId,
                    session,
                    name,
                    folder,
                    snapshotIndex,
                    source,
                    saveAbort?.signal,
                  ),
                  timedOut,
                ]);
              } finally {
                clearTimeout(timeout);
              }
              // Tell peers the live state is persisted — they clear their own
              // dirty flags and stand down their autosaves.
              emitEuroOfficeSaved(iframe, snapshotIndex);
              if (typeof snapshotIndex === "number") {
                lastSavedIdxRef.current = Math.max(
                  lastSavedIdxRef.current ?? -1,
                  snapshotIndex,
                );
              }
              savedHistoryIdxRef.current = snapshotHistoryIdx;
              const postSaveHistIdx = getEuroOfficeHistoryIndex(iframe);
              const historyMovedDuringSave =
                postSaveHistIdx != null &&
                snapshotHistoryIdx != null &&
                postSaveHistIdx !== snapshotHistoryIdx;
              if (editSeqRef.current === snapshotSeq && !historyMovedDuringSave) {
                peerSavedRef.current = undefined;
                dirtyRef.current = false;
                onSaveStateChangeRef.current?.(false);
                resetEuroOfficeModified(iframe);
              } else {
                // Edited while saving: the file lacks those changes, so stay
                // dirty and let the next autosave tick write them.
                dirtyRef.current = true;
                onSaveStateChangeRef.current?.(true);
                dirtySinceRef.current = Date.now();
              }
              onSavedRef.current?.();
              return true;
            } finally {
              if (saveLocked) releaseEuroOfficeSaveLock(iframe);
              // A finished (or failed) save can leave the sdk's input disarmed
              // — parked save state, stale load mask, or a keyboard sink that
              // lost DOM focus. The stock app's only recovery for that is a
              // window blur->focus; run the equivalent here so editing just
              // keeps working.
              restoreEuroOfficeEditing(iframe);
              savingRef.current = false;
            }
          })();
          activeSavePromise = run;
          activeSaveRef.current = run;
          try {
            return await run;
          } finally {
            if (activeSavePromise === run) activeSavePromise = null;
            if (activeSaveRef.current === run) activeSaveRef.current = null;
          }
        };
        saveFnRef.current = canSave ? doSave : null;
        // Drop watchdog — NOT gated on canSave: a view-mode editor that hits
        // a coded drop or exhausts reconnects is just as dead as an edit one.
        // A coded server drop (error/disconnectReason) marks
        // isCloseCoAuthoring and parks the app in view mode; a rebuild loop
        // that gave up sets __lunaConceded. Neither recovers in place — the
        // only cure is a remount against a fresh session + bundle.
        watchdogId = setInterval(() => {
          const wdCo = /** @type {any} */ (
            mountRef.current?.querySelector('iframe[name="frameEditor"]')
          )?.contentWindow?.Asc?.editor?.CoAuthoringApi?._CoAuthoringApi;
          if (wdCo?.isCloseCoAuthoring === true || wdCo?.__lunaConceded === true) {
            requestReload();
          }
        }, AUTOSAVE_TICK_MS);
        if (canSave) {
          // Autosave: same path as the Save button, on a dirty flag.
          autosaveId = setInterval(() => {
            const now = Date.now();
            // A peer's save may already cover our doc state — re-check
            // every tick instead of once at lunaSaved time, since foreign
            // ops keep bumping lastEditRef right up to the save and a
            // one-shot check there is almost always skipped (and dropped).
            if (dirtyRef.current && peerSavedRef.current !== undefined) {
              const savedIdx = peerSavedRef.current;
              const w = /** @type {any} */ (
                mountRef.current?.querySelector('iframe[name="frameEditor"]')
              )?.contentWindow;
              const collab = w?.AscCommon?.CollaborativeEditing;
              const coApi = w?.Asc?.editor?.CoAuthoringApi?._CoAuthoringApi;
              // GetAllChangesCount counts applied + pending ops on the
              // same axis as the server's changesIndex — the strictest
              // "everything I have is in the file" test available.
              const ourIndex =
                typeof collab?.GetAllChangesCount === "function"
                  ? collab.GetAllChangesCount()
                  : typeof coApi?.changesIndex === "number"
                    ? coApi.changesIndex
                    : null;
              const covered =
                savedIdx == null || (ourIndex != null && ourIndex <= savedIdx);
              if (covered && now - lastEditRef.current >= AUTOSAVE_IDLE_MS) {
                peerSavedRef.current = undefined;
                dirtyRef.current = false;
                dirtySinceRef.current = now;
                onSaveStateChangeRef.current?.(false);
                return;
              }
            }
            if (!savingRef.current) {
              const histIdx = getEuroOfficeHistoryIndex(
                mountRef.current?.querySelector('iframe[name="frameEditor"]') ?? null,
              );
              if (histIdx != null) {
                if (savedHistoryIdxRef.current == null) {
                  savedHistoryIdxRef.current = histIdx;
                } else if (!dirtyRef.current && histIdx !== savedHistoryIdxRef.current) {
                  dirtySinceRef.current = now;
                  lastEditRef.current = now;
                  editSeqRef.current += 1;
                  dirtyRef.current = true;
                  onSaveStateChangeRef.current?.(true);
                }
              }
            }
            if (!dirtyRef.current || savingRef.current) return;
            if (now - lastSaveAttemptRef.current < AUTOSAVE_RETRY_MS) return;
            const idle = now - lastEditRef.current;
            const stale = now - dirtySinceRef.current;
            if (idle >= AUTOSAVE_IDLE_MS || stale >= AUTOSAVE_MAX_MS) {
              lastSaveAttemptRef.current = now;
              doSave().catch(() => {
                // keep editing; the tick retries after AUTOSAVE_RETRY_MS
              });
            }
          }, AUTOSAVE_TICK_MS);
        }

        // Route the editor's File -> Download menu and print commands through
        // our browser-side pipeline (the stock path needs a Document Server
        // `downloadas` endpoint that doesn't exist). Viewers may download and
        // print too, so this is not gated on canSave. Asc.editor can lag
        // editor creation, so retry until the patch lands.
        let patchTries = 0;
        const tryPatchDownload = () => {
          const iframe = /** @type {HTMLIFrameElement | null} */ (
            mountRef.current?.querySelector('iframe[name="frameEditor"]') ?? null
          );
          const api = /** @type {any} */ (iframe?.contentWindow)?.Asc?.editor;
          if (!api) return false;
          patchEuroOfficeImages(iframe);
          patchEuroOfficeReconnect(iframe);
          patchEuroOfficeSaveState(iframe);
          patchEuroOfficeDownloadAs(iframe, name, session?.api_url);
          // Peer save notices — a peer's completed save persisted the live
          // doc. Record the snapshot index and let the autosave tick clear
          // our dirty flag once our state is verifiably inside it; a
          // one-shot clear here would race the op stream (foreign ops bump
          // lastEditRef right up to the save) and get dropped, leaving the
          // flag stuck until our own save cycle.
          unsubSaved ??= watchEuroOfficeSaved(iframe, (data) => {
            const idx =
              typeof data?.changesIndex === "number" ? data.changesIndex : null;
            peerSavedRef.current = idx;
            if (idx != null && idx > (lastSavedIdxRef.current ?? -1)) {
              lastSavedIdxRef.current = idx;
            }
          });
          // Foreign op batches mean the shared document is ahead of the file
          // on disk — mark ourselves dirty so the save-state indicator stays
          // symmetric across clients (the editor's own document-state flag
          // only tracks local edits). Ops already inside a known-saved
          // snapshot (e.g. the saver's pending ops flushing after its own
          // lunaSaved) are persisted work, not new dirt. lastEdit bumps too:
          // autosave should wait for a pause in collaborative activity,
          // bounded by AUTOSAVE_MAX_MS.
          unsubChanges ??= watchEuroOfficeChanges(iframe, (data) => {
            const idx =
              typeof data?.changesIndex === "number" ? data.changesIndex : null;
            if (idx != null && lastSavedIdxRef.current != null && idx <= lastSavedIdxRef.current) {
              return;
            }
            const now = Date.now();
            if (!dirtyRef.current) dirtySinceRef.current = now;
            lastEditRef.current = now;
            editSeqRef.current += 1;
            dirtyRef.current = true;
            onSaveStateChangeRef.current?.(true);
          });
          // Coded server drops arrive as `error`/`drop` frames — the sdk
          // routes both to _onDrop -> disconnect() -> onDisconnect(code) ->
          // setViewModeDisconnect, permanent view mode. lunad only emits
          // error:4010 today, but every drop frame means "your document view
          // is stale, reload" — remount on any of them rather than
          // enumerating codes.
          unsubStale ??= watchEuroOfficeSocket(iframe, (data) => {
            if (data?.type === "error" || data?.type === "drop") {
              requestReload();
            }
          });
          const co = api.CoAuthoringApi?._CoAuthoringApi;
          return (
            !!api.__lunaDownloadPatched &&
            co?.onDisconnect?.__lunaReconnect === true
          );
        };
        if (!tryPatchDownload()) {
          downloadPatchId = setInterval(() => {
            if (tryPatchDownload() || ++patchTries > 80) {
              clearInterval(downloadPatchId);
            }
          }, 250);
        }
        if (!cancelled && canSave) {
          const downloadLive = async () => {
            const live = /** @type {HTMLIFrameElement | null} */ (
              mountRef.current?.querySelector('iframe[name="frameEditor"]') ?? null
            );
            await downloadEuroOfficeDocument(live, name, ext, session?.api_url);
            return null;
          };
          liveDownloadRef.current = downloadLive;
          // The thunk must always settle to a boolean — FileViewer treats
          // false as "didn't save" and keeps the doc dirty/open.
          onRegisterSaveRef.current?.(
            () => saveFnRef.current?.() ?? Promise.resolve(false),
            {
              // The editor builds the file itself and hands it to the browser.
              download: downloadLive,
            },
          );
        }
      } catch (err) {
        if (isExpired()) return;
        // Pack missing or incomplete (DocsAPI or the x2t converter) — the
        // parent swaps in its install card rather than an error notice.
        if (err instanceof EuroOfficeUnavailableError && onUnavailableRef.current) {
          onUnavailableRef.current();
          return;
        }
        setStatus("error");
        setError(
          err instanceof Error
            ? err.message
            : "EuroOffice couldn't start. Reopen the file to try again.",
        );
      }
    })();

    return () => {
      cancelled = true;
      if (timeoutId) clearTimeout(timeoutId);
      if (autosaveId) clearInterval(autosaveId);
      if (watchdogId) clearInterval(watchdogId);
      if (downloadPatchId) clearInterval(downloadPatchId);
      unsubSaved?.();
      unsubChanges?.();
      unsubStale?.();
      unsubFocus?.();
      unsubIframeStale?.();
      try {
        editor?.destroyEditor?.();
      } catch {
        // ignore destroy races
      }
      editorRef.current = null;
      saveFnRef.current = null;
      activeSaveRef.current = null;
      liveDownloadRef.current = null;
      errorHasUnsavedRef.current = false;
      if (saveKeyDocRef.current && saveKeyHandlerRef.current) {
        saveKeyDocRef.current.removeEventListener("keydown", saveKeyHandlerRef.current, true);
      }
      saveKeyDocRef.current = null;
      saveKeyHandlerRef.current = null;
      onRegisterSaveRef.current?.(null);
      const node = document.getElementById(placeholderId);
      if (node) node.replaceChildren();
    };
    // Callback props are deliberately NOT deps — they're read through refs
    // so an unstable caller identity can't remount the editor. reloadTick
    // is the explicit remount signal.
  }, [
    driveId,
    path,
    canWrite,
    name,
    placeholderId,
    user,
    uiTheme,
    source,
    reloadTick,
  ]);

  const handleRetry = async () => {
    if (errorHasUnsavedRef.current) {
      try {
        if (activeSaveRef.current) {
          await activeSaveRef.current.catch(() => false);
        }
        const liveFrame = /** @type {HTMLIFrameElement | null} */ (
          mountRef.current?.querySelector('iframe[name="frameEditor"]') ?? null
        );
        const histIdx = getEuroOfficeHistoryIndex(liveFrame);
        const stillDirty =
          dirtyRef.current ||
          (histIdx != null &&
            savedHistoryIdxRef.current != null &&
            histIdx !== savedHistoryIdxRef.current);
        if (stillDirty && saveFnRef.current) {
          await saveFnRef.current();
        }
      } catch {
        // Keep the recovery card and live iframe mounted if saving still fails.
      }
      const afterFrame = /** @type {HTMLIFrameElement | null} */ (
        mountRef.current?.querySelector('iframe[name="frameEditor"]') ?? null
      );
      const afterHistIdx = getEuroOfficeHistoryIndex(afterFrame);
      const stillUnsaved =
        dirtyRef.current ||
        (afterHistIdx != null &&
          savedHistoryIdxRef.current != null &&
          afterHistIdx !== savedHistoryIdxRef.current);
      if (stillUnsaved) {
        dirtyRef.current = true;
        onSaveStateChangeRef.current?.(true);
        setError(
          "Still couldn't save your latest changes. Try saving again or download a copy before closing.",
        );
        return;
      }
      errorHasUnsavedRef.current = false;
      setErrorHasUnsaved(false);
    }
    setError("");
    setStatus("loading");
    setReloadTick((n) => n + 1);
  };

  const handleLiveDownload = async () => {
    try {
      await liveDownloadRef.current?.();
    } catch {
      setError(
        "Couldn't prepare a download of your unsaved copy. Try again before closing.",
      );
    }
  };

  return (
    <div className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col surface-primary">
      {/* Keep mountRef (and any live editor iframe) mounted while the error card
          is visible so Retry Save and recovery Download can still serialize
          unsaved edits from the live document until the user explicitly reopens
          or closes the file. mountRef itself must own zero React children
          because DocsAPI replaceChild()s its imperative placeholder with the
          editor iframe. */}
      <div
        className={
          status === "error"
            ? "pointer-events-none invisible absolute inset-0 overflow-hidden"
            : "relative min-h-0 flex-1"
        }
        aria-hidden={status === "error" || undefined}
      >
        {status === "loading" ? (
          <EditorLoadingScreen
            label={phase}
            className="absolute inset-0 z-[1]"
          />
        ) : null}
        <div ref={mountRef} className="h-full w-full" />
      </div>
      <EditorFilePicker
        driveId={driveId}
        initialPath={parentPath(path) ?? ""}
        enabled={canWrite}
        listenDocument
        iframeDocument={editorDoc}
        options={{
          title: "Choose a file",
          note: "Luna adds this file to the file you have open.",
          confirmLabel: "Use file",
        }}
      />
      {status === "error" ? (
        /* A failed open gets a real card, not a raw converter message over
           a void — name the file, say what happened in plain language, and
           offer the things a person can actually do next. A crash after a
           successful open reads differently from a file that never opened. */
        <OfficeIssueCard
          title={
            sawReadyRef.current ? `${name} stopped working` : `Couldn't open ${name}`
          }
          downloadUrl={
            errorHasUnsaved || error === "This file doesn't exist anymore."
              ? undefined
              : source.downloadHref(driveId, path)
          }
          downloadName={name}
          onDownload={errorHasUnsaved ? handleLiveDownload : undefined}
          onClose={requestClose ?? onClose}
          onRetry={error === "This file doesn't exist anymore." ? undefined : handleRetry}
          retryLabel={errorHasUnsaved ? "Save and reopen" : "Reopen"}
        >
          {error ||
            "EuroOffice couldn't open this file. It may be damaged or in a format it can't read."}
        </OfficeIssueCard>
      ) : null}
    </div>
  );
}

EuroOfficeHost.propTypes = {
  driveId: PropTypes.string.isRequired,
  path: PropTypes.string.isRequired,
  canWrite: PropTypes.bool,
  onSaved: PropTypes.func,
  onPresenceChange: PropTypes.func,
  onSaveStateChange: PropTypes.func,
  onRegisterSave: PropTypes.func,
  onUnavailable: PropTypes.func,
  onClose: PropTypes.func,
  requestClose: PropTypes.func,
};
