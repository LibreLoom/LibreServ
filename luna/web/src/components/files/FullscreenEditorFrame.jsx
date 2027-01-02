import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import PropTypes from "prop-types";
import { motionIsInstant } from "@libreloom/ui/lib/motionPreference.js";
import { M3_TIME, PRESENCE_SLACK_MS } from "@libreloom/ui/motion/index.js";
import { cn } from "@libreloom/ui/lib/utils.js";
import { Download, Ellipsis, Pencil, RefreshCw, Save, X } from "lucide-react";
import Share from "@libreloom/ui/components/common/ShareIcon.jsx";
import Dropdown from "@libreloom/ui/components/common/Dropdown.jsx";
import ModalCard, { NESTED_OVERLAY_CLASS } from "@libreloom/ui/components/cards/ModalCard.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import InlineError from "@libreloom/ui/components/common/InlineError.jsx";
import { apiErrorMessage } from "../../lib/api.js";
import { downloadBlob } from "../../lib/downloadBlob.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { TooltipTargets } from "@libreloom/ui/components/ui/Tooltip.jsx";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { lockBodyScroll } from "@libreloom/ui/utils/bodyScrollLock.js";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import DocumentLoadingScreen from "./DocumentLoadingScreen.jsx";
import SlowLoadNotice from "./SlowLoadNotice.jsx";
import { EditorLoadingContext } from "./editorLoadingContext.js";

const MD_UP_QUERY = "(min-width: 768px)";
const editorLayers = [];
// Frame-owned topbar actions. An editor's `menuItems` may not take these
// values: the topbar already draws Share, Save and Close directly.
const FRAME_MENU_VALUES = new Set(["save", "share", "close"]);


/**
 * True once the overlay's entrance animation is over. The editor mounts then,
 * not during the fade: building a big document takes hundreds of
 * milliseconds on the main thread, and doing it mid-fade drops frames. A
 * browser without the Web Animations API (jsdom), reduced motion, or no
 * running animation mounts at once; a stuck animation can hold it back at
 * most SETTLE_MAX_MS.
 */
const SETTLE_MAX_MS = 600;
/** The loading screen's m-fade exit (effects-default 200ms) plus a frame of slack. */
const LOADER_EXIT_MS = M3_TIME.feedback;
/** The save chrome's state-colour transition (effects-fast) plus a frame of slack. */
const SAVE_COLOR_MS = M3_TIME.state + PRESENCE_SLACK_MS;

function useEntranceSettled(overlayRef, sessionKey, isClosing) {
  const canWait = () =>
    typeof document !== "undefined" &&
    typeof document.getAnimations === "function" &&
    !motionIsInstant();
  const [settled, setSettled] = useState(() => !canWait());
  const [scope, setScope] = useState(sessionKey);
  // While the frame is fading out, `sessionKey` changes because the parent
  // closed the file. That is not a new document: keep the editor mounted
  // through the fade, or it would be torn down while still on screen.
  if (scope !== sessionKey && !isClosing) {
    setScope(sessionKey);
    setSettled(!canWait());
  }
  useEffect(() => {
    if (settled || isClosing) return undefined;
    let cancelled = false;
    let frame = 0;
    const done = () => {
      if (!cancelled) frame = requestAnimationFrame(() => !cancelled && setSettled(true));
    };
    const el = overlayRef.current;
    const running = el && typeof el.getAnimations === "function"
      ? el.getAnimations().filter((a) => a.playState === "running")
      : [];
    if (!running.length) {
      done();
      return () => {
        cancelled = true;
        cancelAnimationFrame(frame);
      };
    }
    const timer = setTimeout(() => !cancelled && setSettled(true), SETTLE_MAX_MS);
    Promise.all(running.map((a) => a.finished.catch(() => {}))).then(done);
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [settled, overlayRef, sessionKey, isClosing]);
  return settled;
}

/**
 * True only during the effects-fast window after `value` changes. The save
 * button carries `m-color` for that window, so the clean/dirty colour change
 * springs while hover still answers instantly.
 */
function useStateColorMotion(value) {
  const [active, setActive] = useState(false);
  const previous = useRef(value);
  if (previous.current !== value) {
    previous.current = value;
    if (!motionIsInstant()) setActive(true);
  }
  useEffect(() => {
    if (!active) return undefined;
    const timer = setTimeout(() => setActive(false), SAVE_COLOR_MS);
    return () => clearTimeout(timer);
  }, [active, value]);
  return active;
}

/**
 * jsdom has no layout CSS, so the chrome picks one branch via matchMedia —
 * same convention as Table.jsx. Missing matchMedia (SSR / some tests) is
 * treated as desktop.
 */
function useIsMdUp() {
  const read = () => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return true;
    }
    return window.matchMedia(MD_UP_QUERY).matches;
  };
  const [isMdUp, setIsMdUp] = useState(read);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return undefined;
    const mq = window.matchMedia(MD_UP_QUERY);
    const onChange = () => setIsMdUp(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  return isMdUp;
}

/**
 * The standardized fullscreen editor shell: a portaled overlay with a
 * book-spine rail on desktop (filename down the left edge, Share + Save +
 * Close pinned to the bottom) or a thin topbar on mobile (filename on the
 * left, Share + Save + Close on the right, plus a three-dot menu only when
 * the editor registers extra actions). It owns all
 * the editor chrome — save button state machine, the
 * "Document Unsaved" guard modal, save-and-close, `beforeunload`, and
 * capture-phase Escape — so every editor gets identical behavior.
 *
 * The child editor plugs in through a render prop receiving the save
 * contract:
 *   - `onRegisterSave(fn, recovery?)` — register the save thunk once a
 *     writable session is up (null to unregister). Save stays disabled
 *     until then. `recovery.download()` returns `{ blob, filename? }` for
 *     the editor's current content (or null after saving a file itself);
 *     when a save fails the frame offers Try again / Download / Keep
 *     editing. An editor that shows its own failure dialog marks the error
 *     `recoveryHandled` so the frame stays quiet.
 *   - `onSaveStateChange(hasUnsaved)` — report dirty state. `false` means
 *     "everything is saved" and clears any save error, so only call it on
 *     a real save, not on initial load.
 *   - `requestClose()` — the guarded close path (dirty -> guard modal).
 *
 * A child surface that handles Escape itself (an inline cell editor) marks
 * the element with `data-escape-own`; the frame leaves Escape to it.
 *
 * `sessionKey` should change when a different file/editor mounts inside
 * the same frame — the save chrome resets so one file's dirty flag can't
 * leak into the next.
 *
 * `menuItems` lets an editor add its own actions to a three-dot menu in the
 * mobile topbar (hidden when empty). The desktop rail never draws them: there
 * the editor puts its actions in its own chrome. `save`, `share` and `close`
 * stay the frame's own buttons, so a menu item may not reuse those values.
 *
 * @param {{
 *   name: string,
 *   sessionKey: string,
 *   isClosing?: boolean,
 *   canWrite?: boolean,
 *   onShare?: (() => void) | null,
 *   menuItems?: Array<{
 *     value: string,
 *     label: string,
 *     icon?: import("react").ElementType,
 *     note?: string,
 *     sub?: string,
 *     disabled?: boolean,
 *     onSelect: () => void,
 *   }>,
 *   editorKind?: string,
 *   onClose: () => void,
 *   children: (api: {
 *     onRegisterSave: (
 *       save: (() => Promise<unknown>) | null,
 *       recovery?: { download?: () => Promise<{ blob: Blob, filename?: string } | null> } | null,
 *     ) => void,
 *     onSaveStateChange: (hasUnsaved: boolean) => void,
 *     requestClose: () => void,
 *   }) => import("react").ReactNode,
 * }} props
 */
export default function FullscreenEditorFrame({
  name,
  sessionKey,
  isClosing = false,
  canWrite = true,
  onShare = null,
  menuItems = [],
  editorKind = "office",
  onClose,
  children,
}) {
  const { addToast } = useToast();
  // Save chrome: the child editor registers a save thunk once a writable
  // session is up and reports dirty/saved via onSaveStateChange.
  const [saveReady, setSaveReady] = useState(false);
  const [hasUnsaved, setHasUnsaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingSession = useRef(/** @type {object | null} */ (null));
  const activeSession = useRef(/** @type {object | null} */ (null));
  const closeIntent = useRef(0);
  useLayoutEffect(() => {
    if (isClosing) return undefined;
    activeSession.current = {};
    return () => { activeSession.current = null; };
  }, [sessionKey, isClosing]);
  const [saveError, setSaveError] = useState("");
  const saveFnRef = useRef(/** @type {(() => Promise<unknown>) | null} */ (null));
  const recoveryRef = useRef(/** @type {{ download?: () => Promise<{ blob: Blob, filename?: string } | null> } | null} */ (null));
  // The "Couldn't save" dialog: what failed, and whether the person was
  // closing the editor when it did.
  const [failure, setFailure] = useState(/** @type {{ message: string, closing: boolean } | null} */ (null));
  const [downloadError, setDownloadError] = useState("");
  const [downloading, setDownloading] = useState(false);
  const retryRef = useRef(/** @type {HTMLButtonElement|null} */ (null));
  // "Document Unsaved" guard modal. The ref mirrors the state so the window
  // capture-phase Escape handler can yield to the modal without re-registering.
  const [confirmClose, setConfirmClose] = useState(false);
  const confirmCloseRef = useRef(false);
  confirmCloseRef.current = confirmClose;
  // Closing from a save can be reached twice (the saved-state report, then
  // the save-and-close flow); this makes the second call a no-op.
  const closeFired = useRef(false);
  // Set the moment Cancel starts closing the guard, before its exit animation
  // finishes and `confirmClose` flips, so a late save can't close the document.
  const guardDismissed = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const closeAfterSave = useCallback(() => {
    if (closeFired.current) return;
    closeFired.current = true;
    setConfirmClose(false);
    onCloseRef.current();
  }, []);
  // Desktop shows a left rail, mobile a thin bar — jsdom has no layout, so
  // the branch is chosen by matchMedia (see useIsMdUp).
  const isMdUp = useIsMdUp();
  const overlayRef = useRef(/** @type {HTMLDivElement|null} */ (null));
  const entered = useEntranceSettled(overlayRef, sessionKey, isClosing);
  useLayoutEffect(() => lockBodyScroll(), []);
  const closeRef = useRef(/** @type {HTMLButtonElement|null} */ (null));
  const cancelRef = useRef(/** @type {HTMLButtonElement|null} */ (null));
  // Tracks whether this session already claimed initial focus — keeps the
  // focus effect's focus() from re-stealing it on every dirty flip (the
  // editor must hold typing focus).
  const focusedRef = useRef(false);

  // One loading screen for the whole open. It stays up until the lazy editor
  // has downloaded (`mounted`) and every loader the editor registered has
  // cleared — it is one element in one place, so the dots never restart.
  const [mounted, setMounted] = useState(false);
  const [loaders, setLoaders] = useState(/** @type {Record<string, string>} */ ({}));
  const loadingApi = useMemo(
    () => ({
      markMounted: () => setMounted(true),
      setLoader: (id, label) =>
        setLoaders((prev) => {
          if (label == null) {
            if (!(id in prev)) return prev;
            const { [id]: _removed, ...rest } = prev;
            return rest;
          }
          return prev[id] === label ? prev : { ...prev, [id]: label };
        }),
    }),
    [],
  );
  const loaderLabels = Object.values(loaders);
  const showLoader = !mounted || loaderLabels.length > 0;
  const loaderLabel = loaderLabels[loaderLabels.length - 1] ?? `Opening ${name}`;
  // The loader hands off to the editor with an opacity fade (m-fade) instead
  // of snapping out of the way. It stays mounted (and keeps its dot field)
  // until the fade ends; a re-open mid-fade cancels the timer and keeps the
  // same element, so the dots never restart.
  const [loaderMounted, setLoaderMounted] = useState(showLoader);
  const loaderClosing = loaderMounted && !showLoader;
  if (showLoader && !loaderMounted) setLoaderMounted(true);
  useEffect(() => {
    if (showLoader || !loaderMounted) return undefined;
    const timer = setTimeout(
      () => setLoaderMounted(false),
      motionIsInstant() ? 0 : LOADER_EXIT_MS,
    );
    return () => clearTimeout(timer);
  }, [showLoader, loaderMounted]);

  // A different file inside the same frame — reset the save chrome so the
  // previous editor's dirty flag or save thunk can't leak across. Render-
  // phase reset, same pattern as FileViewer's previewKey scope.
  const [sessionScope, setSessionScope] = useState(sessionKey);
  // (Not while closing: the parent changes the key as it closes the file, and
  // resetting then would flash the loading screen over the fading document.)
  if (sessionScope !== sessionKey && !isClosing) {
    setSessionScope(sessionKey);
    saveFnRef.current = null;
    recoveryRef.current = null;
    setFailure(null);
    setDownloadError("");
    setSaveReady(false);
    setHasUnsaved(false);
    setSaving(false);
    setDownloading(false);
    setSaveError("");
    setConfirmClose(false);
    setMounted(false);
    setLoaders({});
  }

  // Unsaved-changes guard: every close path (X button, Escape) funnels
  // through here. Dirty -> open the "Document Unsaved" modal; clean -> close
  // straight away.
  const requestClose = useCallback(() => {
    if (isClosing) return;
    if (hasUnsaved) {
      setSaveError("");
      closeFired.current = false;
      guardDismissed.current = false;
      setConfirmClose(true);
    } else {
      onClose();
    }
  }, [hasUnsaved, isClosing, onClose]);

  useEffect(() => {
    if (isClosing) return undefined;
    // Focus the rail's Close button once per session — requestClose changes
    // identity on every dirty-state flip, so re-focusing here on each run
    // would yank typing focus out of the editor mid-keystroke.
    if (!focusedRef.current) {
      focusedRef.current = true;
      closeRef.current?.focus();
    }

    const handleKeyDown = (event) => {
      if (event.key === "Escape") {
        // While the guard modal is open it owns Escape — this is a window
        // capture listener and would otherwise eat the keypress before the
        // modal's document listener sees it.
        if (confirmCloseRef.current) return;
        // A second fullscreen editor opened on top (a database editor from
        // inside a form) owns Escape; only the topmost overlay closes.
        const overlays = document.querySelectorAll(
          '[data-slot="file-viewer-overlay"]',
        );
        if (
          overlays.length > 1 &&
          overlays[overlays.length - 1] !== overlayRef.current
        ) {
          return;
        }
        // An open document menu owns Escape: it closes itself and keeps the editor.
        if (document.querySelector('[data-slot="dropdown-menu"]')) return;
        // Any other open dialog owns Escape too — without this the frame
        // would close the editor out from under the modal, or stack the
        // unsaved-changes guard on top.
        if (document.querySelector('[data-slot="dialog-overlay"]')) return;
        // CodeMirror panels (search, etc.) own Escape while focus is inside
        // them — let the panel close instead of the whole editor.
        if (
          event.target instanceof Element &&
          event.target.closest(".cm-panel, .cm-tooltip")
        ) {
          return;
        }
        // A surface with its own Escape handling (an inline cell editor)
        // keeps the key: closing the whole editor mid-edit would lose the
        // value before it commits.
        if (
          event.target instanceof Element &&
          event.target.closest("[data-escape-own]")
        ) {
          return;
        }
        // Excalidraw owns Escape inside its surface: deselect, closing its
        // menus and dialogs, canceling a draw. Same carve-out the drawio
        // iframe gets by swallowing keys entirely.
        if (
          event.target instanceof Element &&
          event.target.closest(".excalidraw")
        ) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        haptic("light");
        requestClose();
      }
    };

    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [requestClose, isClosing]);

  // While the fullscreen overlay is mounted, flag the root element so
  // global chrome (the Navbar's mobile menu FAB floats above this overlay)
  // can hide over the editor surface.
  useEffect(() => {
    const layer = { kind: editorKind };
    editorLayers.push(layer);
    document.documentElement.dataset.lunaEditor = editorKind;
    return () => {
      editorLayers.splice(editorLayers.indexOf(layer), 1);
      const top = editorLayers.at(-1);
      if (top) document.documentElement.dataset.lunaEditor = top.kind;
      else delete document.documentElement.dataset.lunaEditor;
    };
  }, [editorKind]);

  // Tab close / navigation while the editor has unsaved changes. The browser
  // shows its own native prompt — a custom dialog is not an option here.
  useEffect(() => {
    if (!hasUnsaved) return undefined;
    const handleBeforeUnload = (event) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [hasUnsaved]);

  // Stable callbacks — child editors' mount effects depend on them, so an
  // inline identity change would tear their session down and remount it.
  const handleSaveState = useCallback((hasUnsavedChanges) => {
    if (hasUnsavedChanges) {
      setHasUnsaved(true);
    } else {
      setHasUnsaved(false);
      setSaveError("");
      // A save (or a resolved conflict) can land while the save-and-close
      // guard is open. The question is answered, so close the document.
      if (confirmCloseRef.current && !guardDismissed.current) closeAfterSave();
    }
  }, [closeAfterSave]);

  const handleRegisterSave = useCallback((save, recovery = null) => {
    saveFnRef.current = save || null;
    recoveryRef.current = save ? recovery : null;
    setSaveReady(Boolean(save));
  }, []);

  /** Run the registered save thunk. Returns true on success. */
  async function runSave({ closing = false } = {}) {
    const run = saveFnRef.current;
    const session = activeSession.current;
    if (!run || !session || savingSession.current === session) return false;
    savingSession.current = session;
    setSaving(true);
    setSaveError("");
    try {
      // Resolves true once the file is rewritten on Luna. False means the
      // save never ran (a peer's save holds the lock, or one is already in
      // flight) — surface it like a failure so the dirty flag and any
      // save-and-close flow can't slip through.
      const saved = await run();
      if (activeSession.current !== session) return false;
      if (saved === false) {
        haptic("error");
        setSaveError(
          "Couldn't save because another save is still running. Try again in a moment.",
        );
        return false;
      }
      // Every successful save announces itself once, here — a plain Save says
      // so just like save-and-close, and closing adds no second toast.
      addToast({ type: "success", message: "Changes saved." });
      return true;
    } catch (err) {
      if (activeSession.current !== session) return false;
      haptic("error");
      const message = apiErrorMessage(err, "Couldn't save. Try again.");
      setSaveError(message);
      // The editor's own dialog (a database conflict) already offers the
      // choices; every other failure gets the shared one.
      if (!err?.recoveryHandled) {
        setDownloadError("");
        setFailure({ message, closing });
      }
      return false;
    } finally {
      if (savingSession.current === session) savingSession.current = null;
      if (activeSession.current === session) setSaving(false);
    }
  }

  async function retryFromFailure() {
    const closing = failure?.closing ?? false;
    setFailure(null);
    const ok = await runSave({ closing });
    if (ok && closing) closeAfterSave();
  }

  async function downloadFromFailure() {
    const download = recoveryRef.current?.download;
    const session = activeSession.current;
    if (!download || downloading || !session) return;
    setDownloading(true);
    setDownloadError("");
    try {
      const result = await download();
      if (activeSession.current !== session) return;
      if (result?.blob) downloadBlob(result.blob, result.filename || name);
      addToast({ type: "success", message: "Downloaded your version." });
    } catch (err) {
      if (activeSession.current !== session) return;
      setDownloadError(
        apiErrorMessage(err, "Couldn't prepare your version. Keep editing and try again."),
      );
    } finally {
      if (activeSession.current === session) setDownloading(false);
    }
  }

  async function saveAndClose() {
    if (savingSession.current === activeSession.current) return;
    const intent = ++closeIntent.current;
    const ok = await runSave({ closing: true });
    if (!ok) return;
    // The user may have cancelled the modal while the save was in flight —
    // respect that and keep editing instead of closing underneath them.
    if (closeIntent.current !== intent) return;
    // runSave already announced the save; closing needs no second toast.
    closeAfterSave();
  }

  // The editor's element is built once per render, except while the frame
  // fades out: then the last one is reused. The same element object makes
  // React skip the whole editor subtree, so closing a big document doesn't
  // re-render all of it (a long form took hundreds of ms) while it fades.
  const editorNodeRef = useRef(/** @type {import("react").ReactNode} */ (null));
  if (!isClosing) {
    editorNodeRef.current = entered
      ? children({
          onRegisterSave: handleRegisterSave,
          onSaveStateChange: handleSaveState,
          requestClose,
        })
      : null;
  }
  const editorNode = editorNodeRef.current;

  // Exactly three save states — the file is either saved or it isn't, so
  // there is no "just now" window and no clock time. A failed save is not a
  // fourth state: its message takes the tooltip's place until the next save
  // clears it, on both the desktop rail and the mobile topbar.
  const saveLabel = saving
    ? "Saving…"
    : saveError
      ? saveError
      : hasUnsaved
        ? "Unsaved"
        : "Saved";

  const savePrimary = saveReady && hasUnsaved;
  const saveColorMotion = useStateColorMotion(savePrimary);
  const saveStatusId = useId();
  // Extra editor-only actions for the mobile overflow menu (hidden when empty).
  // An editor may pass null while it has no actions yet.
  const extraMenuItems = menuItems ?? [];
  const extraMenuOptions = extraMenuItems
    .filter((item) => !FRAME_MENU_VALUES.has(item.value))
    .map(({ value, label, icon, note, sub, disabled }) => ({
      value,
      label,
      icon,
      note,
      sub,
      disabled,
    }));
  const onMenuPick = (choice) => {
    extraMenuItems.find((item) => item.value === choice)?.onSelect();
  };

  return (
    <>
      {createPortal(
        <div
          ref={overlayRef}
          role="dialog"
          aria-modal="true"
          aria-label={name}
          data-slot="file-viewer-overlay"
          inert={isClosing || undefined}
          className="m-layer fixed inset-0 z-[80] flex flex-col surface-primary"
          data-state={isClosing ? "closed" : "open"}
        >
          <div className="flex min-h-0 flex-1">
            <div
              data-slot="editor-frame"
              className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden surface-secondary md:flex-row"
            >
              {canWrite ? (
                <span id={saveStatusId} className="sr-only" aria-live="polite">
                  {saveLabel}
                </span>
              ) : null}
              {isMdUp ? (
                /* Desktop rail: the filename runs down the left edge like a
                   book spine; save/close controls pin to the bottom. The
                   frame is squared and edge-to-edge, so the rail needs no
                   corner clipping. */
                <div
                  data-slot="editor-rail"
                  // Focus contract, half 1: chrome never takes DOM focus on
                  // mouse press (keyboard Tab/Enter is unaffected). The
                  // EuroOffice iframe types through a hidden sink that only
                  // re-arms on an element-focus event that never fires when
                  // the frame's focus leaves and returns — a rail click
                  // killed typing. The frame's focus watchdog (half 2,
                  // watchEuroOfficeFocus) heals whatever still slips through.
                  onMouseDown={(e) => e.preventDefault()}
                  className="flex w-14 shrink-0 flex-col items-center border-r border-primary/20 surface-secondary py-3"
                >
                  <TooltipTargets className="flex min-h-0 flex-1 items-start justify-center overflow-hidden">
                    <span
                      data-tooltip={name}
                      className="max-h-full truncate font-mono text-xs text-primary [writing-mode:vertical-rl]"
                    >
                      {name}
                    </span>
                  </TooltipTargets>
                  <div className="flex shrink-0 flex-col items-center gap-2 pt-2">
                    {onShare ? (
                      <Button
                        variant="ghost"
                        surface="secondary"
                        size="icon"
                        smoothResize={false}
                        haptic="light"
                        onClick={() => onShare()}
                        aria-label="Share"
                        tooltip="Share"
                      >
                        <Share size={ICON_SIZE.xl} aria-hidden="true" />
                      </Button>
                    ) : null}
                    {canWrite ? (
                      /* Dirty state reads on the button itself: inverted
                         primary fill when there are changes to save, muted
                         ghost when clean. The status text lives in the
                         tooltip only. */
                      <Button
                        variant={savePrimary ? "primary" : "ghost"}
                        surface="secondary"
                        size="icon"
                        smoothResize={false}
                        className={cn(saveColorMotion && "m-color")}
                        haptic="light"
                        loading={saving}
                        disabled={!saveReady || !hasUnsaved}
                        onClick={() => void runSave()}
                        aria-label="Save"
                        aria-describedby={saveStatusId}
                        tooltip={saveLabel}
                      >
                        <Save size={ICON_SIZE.xl} aria-hidden="true" />
                      </Button>
                    ) : null}
                    {/* React 19 ref-as-prop: Button spreads ...props onto the
                        <button>, so closeRef still reaches the DOM node the
                        focus effect above targets. */}
                    <Button
                      ref={closeRef}
                      variant="ghost"
                      surface="secondary"
                      size="icon"
                      smoothResize={false}
                      haptic="light"
                      onClick={requestClose}
                      aria-label="Close editor"
                    >
                      <X size={ICON_SIZE.xl} aria-hidden="true" />
                    </Button>
                  </div>
                </div>
              ) : (
                /* Mobile bar: one thin strip with the filename on the left and
                   direct Share, Save and Close icon buttons on the right in
                   the same order as the desktop rail. Editors that register
                   extra actions get a three-dot menu beside them. */
                <TooltipTargets
                  data-slot="editor-topbar"
                  // Same rule as the rail — a chrome click must not pull
                  // DOM focus out of the editor frame.
                  onMouseDown={(e) => e.preventDefault()}
                  className="flex h-10 shrink-0 items-center gap-2 border-b border-primary/20 surface-secondary pl-4 pr-1.5"
                >
                  <span
                    data-tooltip={name}
                    className="min-w-0 flex-1 truncate font-mono text-xs text-primary"
                  >
                    {name}
                  </span>
                  <div className="flex shrink-0 items-center gap-1">
                    {extraMenuOptions.length > 0 ? (
                      <Dropdown
                        menu
                        align="end"
                        options={extraMenuOptions}
                        value=""
                        onChange={onMenuPick}
                        menuLabel="Document options"
                        renderTrigger={({ open, toggle, onKeyDown }) => (
                          <Button
                            variant="ghost"
                            surface="secondary"
                            size="iconSm"
                            smoothResize={false}
                            haptic={false}
                            onClick={toggle}
                            onKeyDown={onKeyDown}
                            aria-label="Document options"
                            aria-haspopup="menu"
                            aria-expanded={open}
                          >
                            <Ellipsis size={ICON_SIZE.lg} aria-hidden="true" />
                          </Button>
                        )}
                      />
                    ) : null}
                    {onShare ? (
                      <Button
                        variant="ghost"
                        surface="secondary"
                        size="iconSm"
                        smoothResize={false}
                        haptic="light"
                        onClick={() => onShare()}
                        aria-label="Share"
                        tooltip="Share"
                      >
                        <Share size={ICON_SIZE.lg} aria-hidden="true" />
                      </Button>
                    ) : null}
                    {canWrite ? (
                      <Button
                        variant={savePrimary ? "primary" : "ghost"}
                        surface="secondary"
                        size="iconSm"
                        smoothResize={false}
                        className={cn(saveColorMotion && "m-color")}
                        haptic="light"
                        loading={saving}
                        disabled={!saveReady || !hasUnsaved}
                        onClick={() => void runSave()}
                        aria-label="Save"
                        aria-describedby={saveStatusId}
                        tooltip={saveLabel}
                      >
                        <Save size={ICON_SIZE.lg} aria-hidden="true" />
                      </Button>
                    ) : null}
                    <Button
                      ref={closeRef}
                      variant="ghost"
                      surface="secondary"
                      size="iconSm"
                      smoothResize={false}
                      haptic="light"
                      onClick={requestClose}
                      aria-label="Close editor"
                    >
                      <X size={ICON_SIZE.lg} aria-hidden="true" />
                    </Button>
                  </div>
                </TooltipTargets>
              )}
              <div className="relative flex min-h-0 min-w-0 flex-1 flex-col surface-primary">
                <EditorLoadingContext.Provider value={loadingApi}>
                  {editorNode}
                </EditorLoadingContext.Provider>
                {loaderMounted ? (
                  <>
                    <DocumentLoadingScreen
                      label={loaderLabel}
                      className={cn(
                        "m-fade absolute inset-0 z-[5]",
                        loaderClosing && "pointer-events-none opacity-0",
                      )}
                    />
                    {loaderClosing ? null : <SlowLoadNotice key={sessionKey} name={name} />}
                  </>
                ) : null}
              </div>
            </div>
          </div>
        </div>,
        document.body,
      )}
      {/* Unsaved-changes guard — z-[90] sits above the z-[80] editor overlay. */}
      <ModalCard
        open={confirmClose}
        onCloseStart={() => {
          closeIntent.current++;
          guardDismissed.current = true;
        }}
        onClose={() => setConfirmClose(false)}
        title="Document unsaved"
        showCloseButton={false}
        overlayClassName={NESTED_OVERLAY_CLASS}
        initialFocusRef={cancelRef}
      >
        {({ close }) => (
          <div className="space-y-4">
            <p className="text-sm text-primary">
              Closing now loses everything you changed since the last save.
            </p>
            {saveError ? <InlineError>{saveError}</InlineError> : null}
            <div className="flex flex-col gap-3">
              <Button
                ref={cancelRef}
                variant="outline"
                surface="secondary"
                fullWidth
                haptic={false}
                onClick={close}
              >
                <X size={ICON_SIZE.sm} aria-hidden="true" />
                Cancel
              </Button>
              <Button
                variant="primary"
                surface="secondary"
                fullWidth
                loading={saving}
                disabled={!saveReady}
                onClick={() => void saveAndClose()}
              >
                <Save size={ICON_SIZE.sm} aria-hidden="true" />
                Save and close
              </Button>
              <Button
                variant="accent"
                surface="secondary"
                fullWidth
                onClick={() => {
                  setConfirmClose(false);
                  onClose();
                }}
              >
                <X size={ICON_SIZE.sm} aria-hidden="true" />
                Close anyway
              </Button>
            </div>
          </div>
        )}
      </ModalCard>
      {/* Save failed — never leave the person with only "try again". */}
      <ModalCard
        open={failure != null}
        onClose={() => setFailure(null)}
        title="Couldn't save your changes"
        showCloseButton={false}
        overlayClassName={NESTED_OVERLAY_CLASS}
        initialFocusRef={retryRef}
        openHaptic={false}
      >
        {({ close }) => (
          <div className="space-y-4">
            <p className="text-sm text-primary">{failure?.message}</p>
            <p className="text-sm text-primary">
              Your changes are still open here. Nothing is lost until you close the editor.
            </p>
            {downloadError ? <InlineError>{downloadError}</InlineError> : null}
            <div className="flex flex-col gap-3">
              <Button
                ref={retryRef}
                variant="primary"
                surface="secondary"
                fullWidth
                disabled={!saveReady}
                onClick={() => void retryFromFailure()}
              >
                <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
                Try again
              </Button>
              {recoveryRef.current?.download ? (
                <Button
                  variant="outline"
                  surface="secondary"
                  fullWidth
                  loading={downloading}
                  onClick={() => void downloadFromFailure()}
                >
                  <Download size={ICON_SIZE.sm} aria-hidden="true" />
                  Download my version
                </Button>
              ) : null}
              <Button
                variant="outline"
                surface="secondary"
                fullWidth
                haptic={false}
                disabled={downloading}
                onClick={close}
              >
                <Pencil size={ICON_SIZE.sm} aria-hidden="true" />
                Keep editing
              </Button>
              {failure?.closing ? (
                <Button
                  variant="accent"
                  surface="secondary"
                  fullWidth
                  disabled={downloading}
                  onClick={() => {
                    setFailure(null);
                    setConfirmClose(false);
                    onClose();
                  }}
                >
                  <X size={ICON_SIZE.sm} aria-hidden="true" />
                  Close without saving
                </Button>
              ) : null}
            </div>
          </div>
        )}
      </ModalCard>
    </>
  );
}

FullscreenEditorFrame.propTypes = {
  name: PropTypes.string.isRequired,
  sessionKey: PropTypes.string.isRequired,
  isClosing: PropTypes.bool,
  canWrite: PropTypes.bool,
  onShare: PropTypes.func,
  menuItems: PropTypes.arrayOf(
    PropTypes.shape({
      value: PropTypes.string.isRequired,
      label: PropTypes.string.isRequired,
      icon: PropTypes.elementType,
      note: PropTypes.string,
      sub: PropTypes.string,
      disabled: PropTypes.bool,
      onSelect: PropTypes.func.isRequired,
    }),
  ),
  editorKind: PropTypes.string,
  onClose: PropTypes.func.isRequired,
  children: PropTypes.func.isRequired,
};
