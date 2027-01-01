import { useEffect, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import PropTypes from "prop-types";
import { motionIsInstant } from "@libreloom/ui/lib/motionPreference.js";
import {
  PhotoEditorDesktopPanel,
  PhotoEditorDiscardModal,
  PhotoEditorHeaderActions,
  PhotoEditorMobilePanel,
  PhotoEditorStage,
  usePhotoEditorSession,
} from "./PhotoEditor.jsx";

/**
 * Lazy-loaded inline editor bridge for PhotoLightbox. Keeping the session hook
 * and editor panels behind this boundary avoids downloading PhotoEditor when
 * someone only views photos.
 *
 * @param {{
 *   active: boolean,
 *   open: boolean,
 *   canEditPhoto: boolean,
 *   photo: import("./PhotoThumb.jsx").PhotosPhoto | null | undefined,
 *   src: string,
 *   onExit: () => void,
 *   onSaved?: (result: { mode: "overwrite" | "copy", driveId: string, path: string, name: string }) => void,
 *   requestCloseRef: import("react").MutableRefObject<(() => void) | null>,
 *   onLoadStateChange: (state: "idle" | "loading" | "ready" | "error") => void,
 *   headerSlot: HTMLElement | null,
 *   stageSlot: HTMLElement | null,
 *   mobileSlot: HTMLElement | null,
 *   desktopSlot: HTMLElement | null,
 * }} props
 */
export default function PhotoEditorInline({
  active,
  open,
  canEditPhoto,
  photo,
  src,
  onExit,
  onSaved,
  requestCloseRef,
  onLoadStateChange,
  headerSlot,
  stageSlot,
  mobileSlot,
  desktopSlot,
}) {
  const session = usePhotoEditorSession({
    active,
    photo,
    src,
    onExit,
    onSaved,
  });

  // Start closed for one frame on first mount when motion is enabled so the
  // desktop and mobile panels glide open instead of snapping in.
  const [panelOpen, setPanelOpen] = useState(() => !open || motionIsInstant());
  useEffect(() => {
    if (panelOpen) return undefined;
    const frame = requestAnimationFrame(() => setPanelOpen(true));
    return () => cancelAnimationFrame(frame);
  }, [panelOpen]);

  useLayoutEffect(() => {
    requestCloseRef.current = session.requestClose;
    return () => {
      requestCloseRef.current = null;
    };
  }, [requestCloseRef, session.requestClose]);

  useEffect(() => {
    onLoadStateChange(session.loadState);
  }, [onLoadStateChange, session.loadState]);

  useEffect(() => () => onLoadStateChange("idle"), [onLoadStateChange]);

  const showPanels = open && panelOpen;

  return (
    <>
      {open && headerSlot ? createPortal(<PhotoEditorHeaderActions session={session} />, headerSlot) : null}
      {open && stageSlot ? createPortal(<PhotoEditorStage session={session} className="absolute inset-0 z-10" />, stageSlot) : null}
      {canEditPhoto && mobileSlot ? createPortal(<PhotoEditorMobilePanel session={session} open={showPanels} />, mobileSlot) : null}
      {canEditPhoto && desktopSlot ? createPortal(<PhotoEditorDesktopPanel session={session} open={showPanels} />, desktopSlot) : null}
      <PhotoEditorDiscardModal session={session} />
    </>
  );
}

PhotoEditorInline.propTypes = {
  active: PropTypes.bool.isRequired,
  open: PropTypes.bool.isRequired,
  canEditPhoto: PropTypes.bool.isRequired,
  photo: PropTypes.object,
  src: PropTypes.string.isRequired,
  onExit: PropTypes.func.isRequired,
  onSaved: PropTypes.func,
  requestCloseRef: PropTypes.shape({ current: PropTypes.any }).isRequired,
  onLoadStateChange: PropTypes.func.isRequired,
  headerSlot: PropTypes.object,
  stageSlot: PropTypes.object,
  mobileSlot: PropTypes.object,
  desktopSlot: PropTypes.object,
};
