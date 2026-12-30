import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Download, FileOutput, X } from "lucide-react";
import ModalCard from "@libreloom/ui/components/cards/ModalCard.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import { EditorMountedSignal } from "./EditorLoadingScreen.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import FullscreenEditorFrame from "./FullscreenEditorFrame.jsx";
import PhotoLightbox from "../photos/PhotoLightbox.jsx";
import { ApiError, apiErrorMessage, postForm } from "../../lib/api.js";
import { fileExtension, openableKind } from "../../lib/fileKinds.js";
import { officeConversionFor } from "../../lib/officeConvert.js";
import { useFileSource } from "../../lib/fileSource.jsx";
import { joinPath, parentPath, pathBasename } from "../../lib/paths.js";
import { perfStart } from "../../lib/perf.js";
import lazyWithPreload from "../../lib/lazyWithPreload.js";
import { FormBuilder } from "./editorWarm.js";
import { TextFileEditor } from "./editorWarm.js";
import { warmMermaid } from "./mermaidSvg.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { motionIsInstant } from "@libreloom/ui/lib/motionPreference.js";
import { M3_TIME } from "@libreloom/ui/motion/index.js";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";

// Heavy viewers and editors (CodeMirror, forms, diagrams, whiteboard, office)
// load only when a file of that kind is opened.
const KindViewer = lazy(() => import("./viewers/KindViewer.jsx"));
const OfficeEditor = lazyWithPreload(() => import("./office/OfficeEditor.jsx"));
const DiagramEditor = lazyWithPreload(() => import("./diagram/DiagramEditor.jsx"));
const WhiteboardEditor = lazyWithPreload(() => import("./whiteboard/WhiteboardEditor.jsx"));
const SqliteFileEditor = lazyWithPreload(() => import("./SqliteFileEditor.jsx"));
const MailbakEditor = lazyWithPreload(() => import("./mailbak/MailbakEditor.jsx"));
const PhotoEditor = lazyWithPreload(() => import("../photos/PhotoEditor.jsx"));

// The frame holds back the editor until its opening fade is over, so the
// editor's code is fetched the moment a file is opened instead of when the
// editor finally mounts.
const EDITOR_BY_KIND = {
  office: OfficeEditor,
  form: FormBuilder,
  diagram: DiagramEditor,
  whiteboard: WhiteboardEditor,
  sqlite: SqliteFileEditor,
  mailbak: MailbakEditor,
  text: TextFileEditor,
};

function ViewerFallback() {
  return (
    <div className="flex min-h-[30vh] items-center justify-center">
      <Spinner size="md" decorative />
    </div>
  );
}

/** Matches the m-layer exit (the effects-default fade the editor shell uses). */
const FULLSCREEN_EXIT_MS = M3_TIME.feedback;

/**
 * Hold a portaled fullscreen overlay mounted while its exit animation plays —
 * same deferred-unmount pattern as FileSearch/ModalCard. `present` follows
 * `active` up synchronously (so the enter animation starts on the same commit)
 * and drops one `file-viewer-out` duration after `active` goes false.
 *
 * @param {boolean} active
 * @returns {{ present: boolean, isClosing: boolean }}
 */
function useOverlayPresence(active) {
  const [present, setPresent] = useState(active);
  const exitTimerRef = useRef(/** @type {ReturnType<typeof setTimeout> | null} */ (null));
  const isClosing = present && !active;

  // Re-open synchronously so a reactivation mid-exit never drops a frame.
  if (active && !present) {
    setPresent(true);
  }

  useLayoutEffect(() => {
    if (active) {
      if (exitTimerRef.current != null) {
        clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
      return;
    }
    if (!present || exitTimerRef.current != null) return;
    exitTimerRef.current = setTimeout(() => {
      exitTimerRef.current = null;
      setPresent(false);
    }, motionIsInstant() ? 0 : FULLSCREEN_EXIT_MS);
  }, [active, present]);

  useEffect(() => () => {
    if (exitTimerRef.current != null) clearTimeout(exitTimerRef.current);
  }, []);

  return { present, isClosing };
}

/**
 * View or edit a drive file. Capability decides the shell:
 *
 * - Writable kinds (office formats, text/markdown with write permission)
 *   mount FullscreenEditorFrame immediately — the frame owns the rail,
 *   save chrome, and the unsaved-changes guard.
 * - Images and videos open directly in PhotoLightbox (the same viewer Photos
 *   uses), keeping the user in the Files section and returning to the same
 *   folder when closed or navigated back.
 * - Other preview-only kinds open in the small modal.
 * - A missing EuroOffice pack is discovered inside the editor mount when
 *   the DocsAPI script fails to load — OfficeEditor then shows its
 *   missing-editor card in the same frame.
 *
 * @param {{
 *   driveId: string,
 *   path: string,
 *   onClose: () => void,
 *   onSaved?: () => void,
 *   onOpenPath?: (path: string) => void,
 *   onNavigateMedia?: (path: string) => void,
 *   onShare?: (path?: string) => void,
 *   onTrash?: (path: string) => void,
 *   mediaItems?: Array<{ path: string, name: string, kind: "image"|"video", size?: number, modified?: number }>,
 *   open?: boolean,
 *   canWrite?: boolean,
 *   name?: string,
 *   initialMessageId?: number | null,
 * }} props
 */
export default function FileViewer({
  driveId,
  path,
  onClose,
  onSaved,
  onOpenPath,
  onNavigateMedia,
  onShare,
  onTrash,
  mediaItems,
  open = true,
  canWrite = true,
  name: nameProp = "",
  initialMessageId = null,
}) {
  const { addToast } = useToast();
  const source = useFileSource();
  const guest = source.guest === true;
  const name = nameProp || pathBasename(path) || path;
  const kind = openableKind(name);
  // Office-adjacent files get a conversion hint; ones we can convert in the
  // browser also get a Convert & open button that writes a copy next to the
  // original and opens it in the editing view.
  const conversion = officeConversionFor(name, kind);
  const isOffice = kind === "office";
  const isForm = kind === "form";
  const isDiagram = kind === "diagram";
  const isWhiteboard = kind === "whiteboard";
  const isSqlite = kind === "sqlite";
  const isMailbak = kind === "mailbak";
  const isMarkdown = kind === "markdown";
  const isTextLike = kind === "text" || isMarkdown;
  const isMedia = kind === "image" || kind === "video";
  // Text/markdown always get the fullscreen editor; without write permission
  // it opens read-only (no save, no typing, Markdown on its Read view).
  // Office, forms, and diagrams always take the fullscreen frame — they keep
  // a useful read-only view when the opener can't write, and link guests
  // reach all three through the scoped /s endpoints. Whiteboards too.
  const fullscreenEditor =
    isOffice || isForm || isDiagram || isWhiteboard || isSqlite || isMailbak || isTextLike;
  // Set when EuroOfficeHost reports the DocsAPI script failed to load —
  // OfficeEditor swaps to its "can't open office files" card inside the
  // same fullscreen frame.
  const [officeMissing, setOfficeMissing] = useState(false);
  // Presence string is plumbed through from the editor but not rendered yet —
  // collab presence UI will be redesigned separately.
  const [, setEditorPresence] = useState("");
  const [error, setError] = useState(/** @type {string|null} */ (null));
  const [converting, setConverting] = useState(false);
  const [slideshow, setSlideshow] = useState(false);
  const [editPhoto, setEditPhoto] = useState(/** @type {any} */ (null));
  // The email backup's own phone-menu actions (Settings, Sync now). The editor
  // registers them; the frame draws them beside Save, Share and Close.
  const [editorMenuItems, setEditorMenuItems] = useState(
    /** @type {Array<{
     *   value: string,
     *   label: string,
     *   icon?: import("react").ElementType,
     *   note?: string,
     *   sub?: string,
     *   disabled?: boolean,
     *   onSelect: () => void,
     * }>} */ ([]),
  );
  const previewKey = `${driveId}:${path}:${open}`;
  const [resetScope, setResetScope] = useState(previewKey);
  const conversionRequest = useRef(/** @type {AbortController|null} */ (null));
  useLayoutEffect(() => () => {
    conversionRequest.current?.abort();
    conversionRequest.current = null;
  }, [previewKey]);
  // Warm the diagram engine while a Markdown file loads: the file's own load
  // hides the download and Mermaid's first-layout compile, so the first
  // diagram paints in milliseconds instead of seconds.
  useEffect(() => {
    if (isMarkdown) warmMermaid();
  }, [isMarkdown]);
  // Snapshot of officeMissing for the exit animation — see below.
  const officeMissingViewRef = useRef(false);
  // Frozen identity of the mounted editor, for the same exit window: the
  // open->false reset clears `path` to "", which would otherwise swap the
  // office editor for a TextFileEditor on an empty path — a bogus content
  // fetch and an error flash for the last 250ms.
  const frameViewRef = useRef({
    key: previewKey,
    driveId,
    path,
    name,
    isOffice,
    isForm,
    isDiagram,
    isWhiteboard,
    isSqlite,
    isMailbak,
    isMarkdown,
  });

  if (resetScope !== previewKey) {
    setResetScope(previewKey);
    if (!open || !isMedia) {
      setSlideshow(false);
      setEditPhoto(null);
    }
    setError(null);
    setConverting(false);
    setOfficeMissing(false);
    setEditorPresence("");
    setEditorMenuItems([]);
  }

  // W12 (luna/perf): opening an office document; EuroOfficeHost ends it.
  useEffect(() => {
    if (open && isOffice && path) perfStart("W12", { fromInput: true, keep: true });
  }, [open, isOffice, path, driveId]);


  // EuroOfficeHost reports a missing pack when the DocsAPI script fails to
  // load — the only "is EuroOffice installed" check, riding on the load the
  // editor was going to do anyway.
  const handleOfficeUnavailable = useCallback(() => setOfficeMissing(true), []);

  /** Convert to the adjacent office format, upload the copy, open it. */
  async function convertAndOpen() {
    if (!conversion?.convert || conversionRequest.current) return;
    const request = new AbortController();
    conversionRequest.current = request;
    setConverting(true);
    setError(null);
    try {
      const bytes = await source.fetchBytes(driveId, path, request.signal);
      if (request.signal.aborted) return;
      const blob = await conversion.convert(bytes, fileExtension(name));
      if (request.signal.aborted) return;
      const folder = parentPath(path) ?? "";
      const ext = fileExtension(name);
      const stem = ext ? name.slice(0, name.length - ext.length - 1) : name;
      // `budget.csv` -> `budget.xlsx`, then `budget (2).xlsx`, … — the upload
      // refuses to overwrite (409), so a taken name just means try the next.
      let targetPath = null;
      for (let i = 0; i < 50 && !targetPath; i += 1) {
        if (request.signal.aborted) return;
        const fileName = i === 0
          ? `${stem}.${conversion.targetExt}`
          : `${stem} (${i + 1}).${conversion.targetExt}`;
        const candidate = joinPath(folder, fileName);
        const file = new File([blob], fileName, {
          type: blob.type || "application/octet-stream",
        });
        const form = new FormData();
        form.append("path", folder);
        form.append("file", file);
        try {
          await postForm(
            `/api/v1/drives/${driveId}/files/upload?path=${encodeURIComponent(folder)}&overwrite=0`,
            form,
            { signal: request.signal },
          );
          targetPath = candidate;
        } catch (err) {
          // Only a name clash means "try the next name". Other 409s (a
          // read-only drive) carry their own message.
          if (!(err instanceof ApiError && err.status === 409 && err.code === "exists")) throw err;
        }
      }
      if (request.signal.aborted) return;
      if (!targetPath) {
        throw new Error(
          "Couldn't make the converted copy: this folder has too many files with that name. Rename or remove one, then try again.",
        );
      }
      addToast({ type: "success", message: "Converted. The new file is open." });
      onSaved?.();
      onOpenPath?.(targetPath);
    } catch (err) {
      if (request.signal.aborted) return;
      haptic("error");
      setError(apiErrorMessage(err, "Couldn't convert that file. Try again."));
    } finally {
      if (conversionRequest.current === request) {
        conversionRequest.current = null;
        setConverting(false);
      }
    }
  }

  // The parent's `open` follows the URL, which lands a router transition
  // later. Dismissing here as well starts the exit fade in the click's own
  // commit instead of after that round trip. The flag is scoped to the open
  // session (`previewKey` changes once the parent closes it).
  const [dismissedKey, setDismissedKey] = useState(/** @type {string|null} */ (null));
  const dismissed = dismissedKey === previewKey;
  if (dismissedKey !== null && !dismissed) setDismissedKey(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const handleClose = useCallback(() => {
    setDismissedKey(previewKey);
  }, [previewKey]);
  // The fullscreen frame clears its URL only after its own exit. Calling the
  // parent on the same tick would re-render the file list underneath the fade
  // and block its frames; defer it to the end of the exit, the way ModalCard
  // does for the preview dialog. The preview's own exit has already finished
  // when it calls this, so it closes right away.
  useEffect(() => {
    if (!dismissed) return undefined;
    const delay = fullscreenEditor && !motionIsInstant() ? FULLSCREEN_EXIT_MS : 0;
    const timer = setTimeout(() => onCloseRef.current(), delay);
    return () => clearTimeout(timer);
  }, [dismissed, fullscreenEditor]);

  const editorActive = open && fullscreenEditor && !dismissed;
  // The preview dialog closes through the same flag. Its parent closes by
  // rewriting the URL, which lands a render (or more) later; without the flag
  // ModalCard's `open` stays true through the exit, its own close state resets,
  // and the dialog re-enters for one fade before the route catches up.
  const previewOpen = open && !isMedia && !dismissed;
  // Start the editor's download as soon as the file opens.
  const editorKindKey = isOffice
    ? "office"
    : isForm
      ? "form"
      : isDiagram
        ? "diagram"
        : isWhiteboard
          ? "whiteboard"
          : isSqlite
            ? "sqlite"
            : isMailbak
              ? "mailbak"
              : "text";
  useEffect(() => {
    if (editorActive) void EDITOR_BY_KIND[editorKindKey].preload().catch(() => {});
  }, [editorActive, editorKindKey]);
  useEffect(() => {
    if (open && isMedia && !guest && canWrite) void PhotoEditor.preload().catch(() => {});
  }, [open, isMedia, guest, canWrite]);
  // Fullscreen shells animate out after `open` drops — keep them mounted
  // until the exit keyframes finish.
  const editorOverlay = useOverlayPresence(editorActive);

  const lightboxPhotos = useMemo(() => {
    if (!isMedia || !path) return [];
    if (mediaItems && mediaItems.length > 0) {
      const mapped = mediaItems.map((item) => ({
        drive_id: driveId,
        path: item.path,
        name: item.name,
        kind: item.kind,
        size: item.size,
        taken_at: item.modified || undefined,
        date_estimated: Boolean(item.modified),
        content: source.contentHref(driveId, item.path),
        download: source.downloadHref(driveId, item.path),
      }));
      if (mapped.some((p) => p.path === path)) return mapped;
    }
    return [
      {
        drive_id: driveId,
        path,
        name,
        kind,
        content: source.contentHref(driveId, path),
        download: source.downloadHref(driveId, path),
      },
    ];
  }, [isMedia, path, mediaItems, driveId, name, kind, source]);

  const lightboxIndex = useMemo(() => {
    const idx = lightboxPhotos.findIndex((p) => p.path === path);
    return idx >= 0 ? idx : 0;
  }, [lightboxPhotos, path]);

  const lightboxSrcFor = useCallback(
    (p) => p.content || source.contentHref(driveId, p.path),
    [driveId, source],
  );

  // Freeze the missing-pack swap and the editor identity while exiting —
  // the open->false reset clears officeMissing and `path` mid-animation,
  // which would trade the mounted editor for a fresh one on an empty path.
  if (!editorOverlay.isClosing) {
    officeMissingViewRef.current = officeMissing;
    frameViewRef.current = {
      key: previewKey,
      driveId,
      path,
      name,
      isOffice,
      isForm,
      isDiagram,
      isWhiteboard,
      isSqlite,
      isMailbak,
      isMarkdown,
    };
  }
  const officeMissingView = editorOverlay.isClosing
    ? officeMissingViewRef.current
    : officeMissing;
  const frameView = frameViewRef.current;

  if (editorActive || editorOverlay.present) {
    return (
      <FullscreenEditorFrame
        name={frameView.name}
        sessionKey={frameView.key}
        isClosing={editorOverlay.isClosing}
        canWrite={canWrite}
        onShare={onShare}
        menuItems={editorMenuItems}
        editorKind={frameView.isOffice ? "office" : frameView.isForm ? "form" : frameView.isDiagram ? "diagram" : frameView.isWhiteboard ? "whiteboard" : frameView.isMailbak ? "mailbak" : "text"}
        onClose={handleClose}
      >
        {({ onRegisterSave, onSaveStateChange, requestClose }) => (
          <Suspense fallback={null}>
          <EditorMountedSignal />
          {frameView.isOffice ? (
            <OfficeEditor
              driveId={frameView.driveId}
              path={frameView.path}
              canWrite={canWrite}
              onSaved={onSaved}
              onClose={handleClose}
              onPresenceChange={setEditorPresence}
              onSaveStateChange={onSaveStateChange}
              onRegisterSave={onRegisterSave}
              onUnavailable={handleOfficeUnavailable}
              requestClose={requestClose}
              missing={officeMissingView}
            />
          ) : frameView.isDiagram ? (
            <DiagramEditor
              driveId={frameView.driveId}
              path={frameView.path}
              canWrite={canWrite}
              onSaved={onSaved}
              onClose={handleClose}
              onPresenceChange={setEditorPresence}
              onSaveStateChange={onSaveStateChange}
              onRegisterSave={onRegisterSave}
              requestClose={requestClose}
            />
          ) : frameView.isWhiteboard ? (
            <WhiteboardEditor
              driveId={frameView.driveId}
              path={frameView.path}
              canWrite={canWrite}
              onSaved={onSaved}
              onClose={handleClose}
              onPresenceChange={setEditorPresence}
              onSaveStateChange={onSaveStateChange}
              onRegisterSave={onRegisterSave}
              requestClose={requestClose}
            />
          ) : frameView.isSqlite ? (
            <SqliteFileEditor
              driveId={frameView.driveId}
              path={frameView.path}
              name={frameView.name}
              canWrite={canWrite}
              onSaved={onSaved}
              onRegisterSave={onRegisterSave}
              onSaveStateChange={onSaveStateChange}
            />
          ) : frameView.isForm ? (
            <FormBuilder
              driveId={frameView.driveId}
              path={frameView.path}
              name={frameView.name}
              canWrite={canWrite}
              onSaved={onSaved}
              onRegisterSave={onRegisterSave}
              onSaveStateChange={onSaveStateChange}
            />
          ) : frameView.isMailbak ? (
            guest ? (
              <div className="p-6">
                <PageNotice variant="info">
                  Email backups open only for people signed in to this Luna.{" "}
                  <a className="underline" href="/login">
                    Sign in
                  </a>
                  , then open the share link again.
                </PageNotice>
              </div>
            ) : (
              <MailbakEditor
                driveId={frameView.driveId}
                path={frameView.path}
                name={frameView.name}
                canWrite={canWrite}
                onSaved={onSaved}
                onRegisterSave={onRegisterSave}
                onSaveStateChange={onSaveStateChange}
                onMenuItems={setEditorMenuItems}
                initialMessageId={initialMessageId}
              />
            )
          ) : (
            <TextFileEditor
              driveId={frameView.driveId}
              path={frameView.path}
              name={frameView.name}
              isMarkdown={frameView.isMarkdown}
              canWrite={canWrite}
              onSaved={onSaved}
              onRegisterSave={onRegisterSave}
              onSaveStateChange={onSaveStateChange}
            />
          )}
          </Suspense>
        )}
      </FullscreenEditorFrame>
    );
  }

  if (isMedia) {
    if (!open || dismissed || lightboxPhotos.length === 0) return null;
    return (
      <>
        <PhotoLightbox
          photos={lightboxPhotos}
          index={lightboxIndex}
          mode={guest ? "guest" : "owner"}
          srcFor={lightboxSrcFor}
          showOpenFolder={false}
          slideshow={slideshow}
          onSlideshowChange={lightboxPhotos.length > 1 ? setSlideshow : undefined}
          onClose={() => {
            setSlideshow(false);
            setEditPhoto(null);
            handleClose();
          }}
          onIndexChange={(nextIndex) => {
            const next = lightboxPhotos[nextIndex];
            if (next && next.path !== path) {
              (onNavigateMedia || onOpenPath)?.(next.path);
            }
          }}
          onEdit={!guest && canWrite ? (p) => {
            setSlideshow(false);
            setEditPhoto(p);
          } : undefined}
          onShare={onShare ? (p) => onShare(p.path) : undefined}
          onTrash={onTrash ? (p) => onTrash(p.path) : undefined}
        />
        {editPhoto && (
          <Suspense fallback={null}>
            <PhotoEditor
              photo={editPhoto}
              src={lightboxSrcFor(editPhoto)}
              onClose={() => setEditPhoto(null)}
              onSaved={(saved) => {
                onSaved?.();
                if (saved.mode === "copy" && onOpenPath) {
                  onOpenPath(saved.path);
                }
              }}
            />
          </Suspense>
        )}
      </>
    );
  }

  return (
    <ModalCard
      open={previewOpen}
      title={name}
      size="lg"
      onClose={handleClose}
    >
      {({ close }) => (
        <>
          {error && <PageNotice variant="error" className="mb-3">{error}</PageNotice>}

          {open && kind && !isMedia && !isTextLike && kind !== "office" && kind !== "form" && kind !== "diagram" && kind !== "whiteboard" && (
            <Suspense fallback={<ViewerFallback />}>
              <KindViewer
                kind={kind}
                driveId={driveId}
                path={path}
                canWrite={canWrite}
                onSaved={onSaved}
                onClose={onClose}
              />
            </Suspense>
          )}

          {!kind && (
            <p className="text-primary text-sm">
              Luna cannot open this kind of file yet. You can download it instead.
            </p>
          )}

          {conversion && !guest && canWrite && (
            <p className="mt-3 text-sm text-primary">
              To edit this file, convert it to a{" "}
              <InlinePill>.{conversion.targetExt}</InlinePill> file.
              {conversion.convert
                ? ""
                : " Convert it on another device, then upload the copy here."}
            </p>
          )}

          <div className="mt-4 flex flex-wrap gap-3">
            {conversion?.convert && canWrite && !guest && (
              <Button
                surface="secondary"
                loading={converting}
                onClick={() => void convertAndOpen()}
              >
                <FileOutput size={ICON_SIZE.sm} aria-hidden="true" />
                Convert & open
              </Button>
            )}
            <Button variant="outline" surface="secondary" asChild>
              <a href={source.downloadHref(driveId, path)}>
                <Download size={ICON_SIZE.sm} aria-hidden="true" />
                Download
              </a>
            </Button>
            <Button variant="outline" surface="secondary" onClick={close}>
              <X size={ICON_SIZE.sm} aria-hidden="true" />
              Close
            </Button>
          </div>
        </>
      )}
    </ModalCard>
  );
}

FileViewer.propTypes = {
  driveId: PropTypes.string.isRequired,
  path: PropTypes.string.isRequired,
  onClose: PropTypes.func.isRequired,
  onSaved: PropTypes.func,
  onOpenPath: PropTypes.func,
  onNavigateMedia: PropTypes.func,
  onShare: PropTypes.func,
  onTrash: PropTypes.func,
  mediaItems: PropTypes.arrayOf(PropTypes.object),
  open: PropTypes.bool,
  canWrite: PropTypes.bool,
  name: PropTypes.string,
  initialMessageId: PropTypes.number,
};
