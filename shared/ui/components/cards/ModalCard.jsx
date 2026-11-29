/* eslint-disable react-refresh/only-export-components -- useModalClose is the paired hook for ModalCard */
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { cn } from "../../lib/utils.js";
import Card from "../../components/cards/Card.jsx";
import { useAnimatedHeight } from "../../hooks/useAnimatedHeight.jsx";
import { haptic } from "../../utils/haptics.js";
import { lockBodyScroll } from "../../utils/bodyScrollLock.js";
import { useShortcut } from "../../context/shortcutsRegistry.js";
import { ICON_SIZE } from "../../lib/ui-tokens.js";

/** @type {import('react').Context<(() => void) | null>} */
const ModalCloseContext = createContext(null);

/** Animated close — waits for exit transition before calling onClose. */
export function useModalClose() {
  const close = useContext(ModalCloseContext);
  if (!close) {
    throw new Error("useModalClose must be used within ModalCard");
  }
  return close;
}

/** Close to unmount in ms: the exit animation plus slack for a late frame. */
export const EXIT_ANIMATION_MS = 200;

/** How long the dialog, dim and blur take to leave. */
const EXIT_DURATION_MS = 160;

/** Dialog `.pop-in` duration in `index.css` (fallback if `animationend` is skipped). */
export const POP_IN_ANIMATION_MS = 200;

/** Raise a second ModalCard above the default `z-50` overlay (same layer as lightbox-over dialogs). */
export const NESTED_OVERLAY_CLASS = "z-[90]";

/** Present overlays, last entry is topmost for Escape / Tab / overflow. */
const overlayStack = [];

function prefersReducedMotion() {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * @typedef {object} ModalCardProps
 * @property {import('react').ReactNode} [title]
 * @property {import('react').ReactNode | ((args: {close: () => void}) => import('react').ReactNode)} [children]
 * @property {() => void} [onClose]
 * @property {() => void} [onCloseStart] Called when the person dismisses the dialog, before the animation.
 * @property {boolean} [open] Controlled visibility. When set to false, plays the exit
 *   animation then unmounts. Prefer `<ModalCard open={!!x} onClose={() => setX(null)}>`
 *   over `{x && <ModalCard>}` so parents that clear state still get animate-out.
 *   Defaults to true when omitted (legacy always-mounted / conditionally rendered usage).
 * @property {boolean} [showCloseButton]
 * @property {string} [size]
 * @property {boolean} [mobileFullscreen]
 * @property {import('react').ReactNode | ((args: {close: () => void}) => import('react').ReactNode)} [footer]
 * @property {string} [className]
 * @property {import('react').RefObject} [initialFocusRef]
 * @property {boolean} [loading] Show a skeleton body until content is ready.
 * @property {string} [overlayClassName] Extra classes on the fixed overlay (e.g. raise
 *   z-index above PhotoLightbox's z-[80] or another ModalCard with `NESTED_OVERLAY_CLASS`
 *   / `z-[90]`). Default overlay is `z-50`.
 * @property {"selection"|"light"|"medium"|"heavy"|"rigid"|"soft"|"success"|"warning"|"error"|"nudge"|false} [openHaptic]
 */

/** @param {ModalCardProps} props */
export default function ModalCard({
  title,
  children,
  onClose,
  onCloseStart,
  open = true,
  showCloseButton = true,
  size = "md",
  mobileFullscreen = false,
  footer,
  className = "",
  initialFocusRef,
  loading = false,
  overlayClassName = "",
  openHaptic = "medium",
}) {
  const [isClosing, setIsClosing] = useState(false);
  const [present, setPresent] = useState(open);
  const [scrollReady, setScrollReady] = useState(() => prefersReducedMotion());
  const titleId = useId();
  const dialogRef = useRef(null);
  const closeButtonRef = useRef(null);
  const previousFocusRef = useRef(null);
  const focusCapturedRef = useRef(false);
  const prevOpenRef = useRef(false);
  // Rebind when the portal remounts after exit — a mount-only observer would
  // miss the second open and leave height:auto (content jumps instead of easing).
  // While the hook glides the height it sets data-height-animating on the dialog
  // and CSS keeps overflow clipped (no React state, so no re-render per resize).
  // needsVerticalScroll: only enable overflow-y when content exceeds the modal's
  // CSS max-height (already at the viewport cap) — never while it can still grow.
  const { outerRef, innerRef, needsVerticalScroll } = useAnimatedHeight(present);

  // Remember what had focus before the dialog's children mount: a child
  // with autoFocus takes focus during that same commit, before any effect.
  if (!present) {
    previousFocusRef.current = null;
    focusCapturedRef.current = false;
  } else if (!focusCapturedRef.current && typeof document !== "undefined") {
    previousFocusRef.current = document.activeElement;
    focusCapturedRef.current = true;
  }

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onCloseStartRef = useRef(onCloseStart);
  onCloseStartRef.current = onCloseStart;
  const openHapticRef = useRef(openHaptic);
  openHapticRef.current = openHaptic;
  const isClosingRef = useRef(false);
  // A close the person started (X, footer, Escape) while `open` is still
  // true. The dialog is in the page from its first render, before the open
  // effect below runs; a click in that gap must not be undone by it.
  const userClosingRef = useRef(false);
  const exitTimerRef = useRef(/** @type {ReturnType<typeof setTimeout> | null} */ (null));

  const setRefs = useCallback((node) => {
    dialogRef.current = node;
    outerRef.current = node;
  }, [outerRef]);

  const clearExitTimer = useCallback(() => {
    if (exitTimerRef.current != null) {
      clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
  }, []);

  const finishExit = useCallback((notify) => {
    clearExitTimer();
    setPresent(false);
    setIsClosing(false);
    isClosingRef.current = false;
    userClosingRef.current = false;
    if (notify) onCloseRef.current?.();
  }, [clearExitTimer]);

  /** @param {boolean} notify Whether to call onClose after the exit animation. */
  const beginExit = useCallback((notify) => {
    if (isClosingRef.current) return;
    isClosingRef.current = true;
    userClosingRef.current = notify;
    if (notify) {
      haptic("light");
      onCloseStartRef.current?.();
    }
    if (prefersReducedMotion()) {
      finishExit(notify);
      return;
    }
    setIsClosing(true);
    setScrollReady(false);
    exitTimerRef.current = setTimeout(() => {
      finishExit(notify);
    }, EXIT_ANIMATION_MS);
  }, [finishExit]);

  const handleClose = useCallback(() => {
    beginExit(true);
  }, [beginExit]);

  useLayoutEffect(() => {
    if (open) {
      if (!prevOpenRef.current && openHapticRef.current) {
        haptic(openHapticRef.current);
      }
      const wasOpen = prevOpenRef.current;
      prevOpenRef.current = true;
      // Still open and the person already asked to close: let that finish.
      if (!wasOpen && userClosingRef.current) return;
      clearExitTimer();
      userClosingRef.current = false;
      isClosingRef.current = false;
      // eslint-disable-next-line react-hooks/set-state-in-effect -- props/open seed draft UI state
      setIsClosing(false);
      setScrollReady(prefersReducedMotion());
      setPresent(true);
      return;
    }
    prevOpenRef.current = false;
    if (present && !isClosingRef.current) {
      beginExit(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => () => clearExitTimer(), [clearExitTimer]);

  useEffect(() => {
    if (!present || scrollReady || isClosing) return undefined;
    if (prefersReducedMotion()) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- sync when motion is off
      setScrollReady(true);
      return undefined;
    }
    const id = window.setTimeout(() => setScrollReady(true), POP_IN_ANIMATION_MS);
    return () => window.clearTimeout(id);
  }, [present, scrollReady, isClosing]);

  const handlePopInEnd = useCallback((event) => {
    const name = String(event.animationName || event.nativeEvent?.animationName || "");
    if (event.target !== event.currentTarget || isClosingRef.current || name.includes("pop-out")) return;
    if (name && !name.includes("pop-in")) return;
    setScrollReady(true);
  }, []);

  // Memoized so the dialog's own animation state (closing, scroll-ready, the
  // scroll flag) never rebuilds the content: those flips land on the first
  // frame of the exit and the last frame of the entrance, and re-running a
  // function child there re-renders the whole subtree mid-animation. A parent
  // re-render still passes new `children`, so the content stays current.
  const content = useMemo(() => {
    if (!present || loading) return null;
    return typeof children === "function" ? children({ close: handleClose }) : children;
  }, [present, loading, children, handleClose]);

  // Ctrl+Enter (⌘+Enter on Mac) sends the dialog's form from anywhere in it —
  // the way to submit from a multi-line box, where Enter starts a new line.
  useShortcut("Mod+Enter", () => {
    if (overlayStack[overlayStack.length - 1] !== titleId) return false;
    const form = dialogRef.current?.querySelector("form");
    if (!form) return false;
    form.requestSubmit();
  }, {
    label: "Send the open form",
    group: "General",
    enabled: present && !isClosing,
    allowInModal: true,
    allowInInput: true,
  });

  useLayoutEffect(() => {
    if (!present) return undefined;

    const overlayId = titleId;
    const returnFocus = previousFocusRef.current;
    overlayStack.push(overlayId);

    const unlockScroll = lockBodyScroll();
    if (initialFocusRef?.current) {
      initialFocusRef.current.focus({ preventScroll: true });
    } else if (!dialogRef.current?.contains(document.activeElement)) {
      // Keep focus a child's autoFocus already placed; else the close button.
      closeButtonRef.current?.focus({ preventScroll: true });
    }

    const isTopOverlay = () => overlayStack[overlayStack.length - 1] === overlayId;

    const handleKeyDown = (event) => {
      if (!isTopOverlay()) return;

      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        handleClose();
      }

      if (event.key === "Tab") {
        const focusableElements = dialogRef.current?.querySelectorAll(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        );
        const available = Array.from(focusableElements || []).filter((element) =>
          /** @type {HTMLElement} */ (element).tabIndex >= 0 &&
          !element.closest('[inert], [hidden], [aria-hidden="true"]'));
        if (available.length === 0) return;
        const firstElement = available[0];
        const lastElement = available[available.length - 1];

        const focusInside = dialogRef.current?.contains(document.activeElement);
        if (event.shiftKey && (!focusInside || document.activeElement === firstElement)) {
          event.preventDefault();
          lastElement.focus();
        } else if (!event.shiftKey && (!focusInside || document.activeElement === lastElement)) {
          event.preventDefault();
          firstElement.focus();
        }
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      const wasTop = isTopOverlay();
      const idx = overlayStack.lastIndexOf(overlayId);
      if (idx !== -1) overlayStack.splice(idx, 1);
      unlockScroll();
      document.removeEventListener("keydown", handleKeyDown);
      if (wasTop && returnFocus?.isConnected) returnFocus.focus?.({ preventScroll: true });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [present]);

  if (!present) return null;

  const widthClasses =
    size === "fullscreen"
      ? "max-w-[95vw]"
      : size === "lg"
        ? "sm:max-w-3xl"
        : size === "xl"
          ? "sm:max-w-5xl"
          : "sm:max-w-md";

  const maxHeightClasses =
    size === "fullscreen"
      ? "max-h-[95vh]"
      : mobileFullscreen
        ? "max-h-[100dvh] sm:max-h-[calc(95vh-4rem)]"
        // Absolute viewport cap — not max-h-full. Unresolved `max-height: 100%`
        // made parseFloat -> 100 and useAnimatedHeight lock the dialog at 100px
        // (Sharing and other sheets clipped to the title while measure stayed tall).
        // 2rem matches overlay p-4.
        : "max-h-[calc(100dvh-2rem)] sm:max-h-[calc(95vh-4rem)]";

  const mobileFsClasses = mobileFullscreen
    ? "p-0 sm:p-4 [&>div>div>div]:rounded-none sm:[&>div>div>div]:rounded-large-element"
    : "p-4";

  // The blur and the dim fade together; the blur is never transformed or
  // scaled, because Chrome re-blurs the whole page for every frame that a
  // backdrop-filter layer changes shape.
  const backdropMotion = isClosing ? "animate-out fade-out motion-reduce:animate-none" : "animate-in fade-in motion-reduce:animate-none";
  // Closing is one quick beat: the shared pop-out / animate-out timings are
  // too leisurely for a modal that the person has already dismissed.
  const exitTiming = isClosing ? { animationDuration: `${EXIT_DURATION_MS}ms` } : undefined;

  return createPortal(
    <div
      data-slot="dialog-overlay"
      className={cn(
        "fixed inset-0 flex items-center justify-center z-50",
        mobileFsClasses,
        overlayClassName,
      )}
      onClick={handleClose}
    >
      {/*
        Two backdrop layers, both fading: the blur and the dim. They only ever
        change opacity — the dialog animates its own fade, rise and scale — so
        Chrome can reuse the blurred backdrop instead of re-blurring the page
        every frame, which is what made the old full-overlay scale choppy.
      */}
      <div
        data-slot="dialog-blur"
        aria-hidden="true"
        className={cn("absolute inset-0 -z-10 backdrop-blur-sm", backdropMotion)}
        style={exitTiming}
      />
      <div
        data-slot="dialog-scrim"
        aria-hidden="true"
        className={cn("absolute inset-0 -z-10 bg-primary/60", backdropMotion)}
        style={exitTiming}
      />
      <div
        ref={setRefs}
        data-slot="dialog-content"
        role="dialog"
        aria-modal="true"
        aria-busy={loading || undefined}
        aria-labelledby={titleId}
        className={cn(
          "relative w-full overflow-hidden rounded-large-element surface-secondary",
          // One animation for the whole dialog, on its own layer: the surface
          // and everything on it fade, rise and scale together. `pop-in` ends at
          // `transform: none`, so no compositing layer is left behind; the
          // backdrop blur lives outside this element and never moves.
          isClosing ? "pop-out" : "modal-pop-in",
          // Height is animated by useAnimatedHeight; only the size presets ease here.
          "transition-[max-width,max-height,width] ease-[var(--motion-easing-emphasized-decelerate)] motion-reduce:transition-none",
          widthClasses,
          maxHeightClasses
        )}
        style={{ transitionDuration: "var(--motion-duration-short4)", ...exitTiming }}
        onClick={(event) => event.stopPropagation()}
        onAnimationEnd={handlePopInEnd}
      >
        {/*
          Scroller carries viewport max-height + overflow. Measure target is a
          child without max-height so ResizeObserver sees content grow (loading
          -> form) and the outer height transition can run. Measuring the
          max-h-full scroller itself locked the first height forever.
        */}
        <div
          data-slot="dialog-scroller"
          className={cn(
            "h-full max-h-full overscroll-contain",
            // Vertical scroll only when at max-height with genuine overflow.
            // overflow-x-hidden when scrolling: a vertical bar must not create a
            // horizontal one. Otherwise overflow-hidden, and always while the
            // height glides (the hook flags the dialog with data-height-animating).
            scrollReady && !isClosing && needsVerticalScroll
              ? "overflow-y-auto overflow-x-hidden [[data-height-animating]_&]:overflow-hidden"
              : "overflow-hidden",
          )}
          inert={isClosing || undefined}
        >
          <div ref={innerRef} data-slot="dialog-measure">
            <ModalCloseContext.Provider value={handleClose}>
              <Card
                noHeightAnim
                className={cn("relative overflow-hidden", className)}
              >
                {showCloseButton && (
                  <button
                    type="button"
                    data-slot="dialog-close"
                    onClick={handleClose}
                    className={cn(
                      "absolute top-5 right-5 p-2 rounded-pill text-primary cursor-pointer",
                      "motion-safe:transition-[background-color,color] hover:bg-primary hover:text-secondary",
                      "focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2",
                      "focus-visible:ring-offset-secondary no-focus-outline"
                    )}
                    aria-label="Close"
                    ref={closeButtonRef}
                  >
                    <X size={ICON_SIZE.xl} aria-hidden="true" />
                  </button>
                )}

                {title && (
                  <h2 id={titleId} className="text-xl font-mono font-normal mb-4 pr-10">
                    {title}
                  </h2>
                )}

                {loading ? (
                  <div className="p-5 space-y-4" aria-hidden="true">
                    <div className="h-4 w-3/4 rounded-pill bg-primary/20 animate-pulse" />
                    <div className="h-4 w-full rounded-pill bg-primary/20 animate-pulse" />
                    <div className="h-4 w-2/3 rounded-pill bg-primary/20 animate-pulse" />
                    <div className="h-10 w-full rounded-pill bg-primary/20 animate-pulse" />
                    <div className="flex gap-3 pt-2">
                      <div className="h-10 flex-1 rounded-pill bg-primary/20 animate-pulse" />
                      <div className="h-10 flex-1 rounded-pill bg-primary/20 animate-pulse" />
                    </div>
                  </div>
                ) : (
                  content
                )}

                {footer && (
                  <div className="mt-4">
                    {typeof footer === "function" ? footer({ close: handleClose }) : footer}
                  </div>
                )}
              </Card>
            </ModalCloseContext.Provider>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
