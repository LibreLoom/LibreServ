import { useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { cn } from "@libreloom/ui/lib/utils.js";
import { AlertTriangle, ChevronDown } from "lucide-react";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import { useSystemHealthCheck } from "../../hooks/useSystemHealthCheck.jsx";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { SYSTEM_DISK_CHECKS, SYSTEM_DISK_HINT, pillChecks } from "../../lib/needsYouChecks.js";
import { InfoHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import CheckStatusIcon from "./CheckStatusIcon.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

/**
 * SystemHealthPill — the dashboard header's health pill: every warning (a
 * feature that won't work) plus the failed checks nobody can act on, which
 * have no Needs you row of their own. Failed checks with a real fix are rows
 * in Needs you, not here. With nothing to show the pill renders nothing.
 */
export default function SystemHealthPill() {
  const { data } = useSystemHealthCheck();
  const [isOpen, setIsOpen] = useState(false);
  const [isClosing, setIsClosing] = useState(false);
  const [position, setPosition] = useState(
    /** @type {{ top: number, left: number, room: number, origin: string }} */ (
      { top: 0, left: 0, room: 0, origin: "top center" }
    ),
  );
  const containerRef = useRef(null);
  const buttonRef = useRef(null);
  const portalRef = useRef(null);
  const exitTimer = useRef(/** @type {ReturnType<typeof setTimeout>|null} */ (null));

  const issues = useMemo(() => pillChecks(data), [data]);
  if (isOpen && !issues.length) {
    setIsOpen(false);
    setIsClosing(false);
  }
  const present = isOpen && issues.length > 0;
  const resetTimer = useCallback(() => {
    if (exitTimer.current !== null) clearTimeout(exitTimer.current);
    exitTimer.current = null;
  }, []);

  const updatePosition = useCallback(() => {
    if (buttonRef.current) {
      const rect = buttonRef.current.getBoundingClientRect();
      const menuWidth = portalRef.current?.offsetWidth || 280;
      const menuHeight = portalRef.current?.offsetHeight || 0;
      // The same box the menu is laid out in. On a phone the visual viewport is
      // shorter than the window while the on-screen keyboard is up, and it is
      // what the menu must fit into.
      const viewport = window.visualViewport;
      const viewX = viewport?.offsetLeft ?? 0;
      const viewY = viewport?.offsetTop ?? 0;
      const viewWidth = viewport?.width ?? window.innerWidth;
      const viewHeight = viewport?.height ?? window.innerHeight;
      const left =
        window.scrollX +
        viewX +
        Math.max(8, Math.min(rect.right - menuWidth - viewX, viewWidth - menuWidth - 8));
      // Below the pill normally; above it when there is no room below and more
      // room above. The height is capped to whichever side it takes, so the
      // Settings link is reachable on a short screen instead of running off it.
      const below = viewY + viewHeight - rect.bottom - 12;
      const above = rect.top - viewY - 12;
      const flip = menuHeight > below && above > below;
      const room = Math.max(0, flip ? above : below);
      const top = window.scrollY + (flip ? rect.top - 4 - Math.min(menuHeight, room) : rect.bottom + 4);
      const next = { top, left, room, origin: flip ? "bottom center" : "top center" };
      setPosition((prev) =>
        prev.top === next.top && prev.left === next.left && prev.room === next.room &&
        prev.origin === next.origin
          ? prev
          : next,
      );
    }
  }, []);

  const close = useCallback(() => {
    if (exitTimer.current !== null) return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      setIsOpen(false);
      setIsClosing(false);
      return;
    }
    setIsClosing(true);
    exitTimer.current = setTimeout(() => {
      exitTimer.current = null;
      setIsOpen(false);
      setIsClosing(false);
    }, 160);
  }, []);
  useEffect(() => present ? resetTimer : undefined, [present, resetTimer]);

  useEffect(() => {
    if (!present) return;
    function handleClickOutside(event) {
      if (
        containerRef.current?.contains(event.target) ||
        portalRef.current?.contains(event.target)
      ) {
        return;
      }
      close();
    }
    function handleEscape(event) {
      if (event.key === "Escape") {
        close();
        buttonRef.current?.focus({ preventScroll: true });
      }
    }
    let frame = 0;
    function handleScroll() {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        updatePosition();
      });
    }
    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("keydown", handleEscape);
    window.addEventListener("scroll", handleScroll, { capture: true, passive: true });
    window.addEventListener("resize", handleScroll);
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleEscape);
      window.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", handleScroll);
    };
  }, [present, updatePosition, close]);

  useLayoutEffect(() => {
    if (present) updatePosition();
  }, [present, updatePosition]);

  const handleToggle = () => {
    haptic("light");
    if (present && !isClosing) close();
    else {
      resetTimer();
      setIsOpen(true);
      setIsClosing(false);
    }
  };

  const count = issues.length;
  if (count === 0) return null;

  const failed = issues.filter((check) => check.status === "failed").length;
  const warned = count - failed;
  // A failed check outranks a warning, so the pill takes the error tint and
  // counts the failures; the warnings are still listed inside.
  const countText =
    failed > 0
      ? `${failed} problem${failed !== 1 ? "s" : ""}`
      : `${warned} warning${warned !== 1 ? "s" : ""}`;
  const foundText =
    failed > 0 && warned > 0
      ? `${failed} problem${failed !== 1 ? "s" : ""} and ${warned} warning${warned !== 1 ? "s" : ""} found`
      : `${countText} found`;

  return (
    <div className="relative" ref={containerRef} data-slot="system-health-pill" data-header-item>
      <button
        ref={buttonRef}
        type="button"
        onClick={handleToggle}
        className={cn(
          "m-press cursor-pointer",
          "no-focus-outline focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2",
          "rounded-pill",
        )}
        aria-expanded={present && !isClosing}
        aria-haspopup="dialog"
        aria-label={`${countText}. Click to view details.`}
      >
        <Pill variant={failed > 0 ? "error" : "warning"} className="hover:brightness-110">
          <AlertTriangle size={ICON_SIZE.xs} strokeWidth={2.5} aria-hidden="true" />
          <span className="font-medium">{countText}</span>
          <ChevronDown
            size={ICON_SIZE.xs}
            className="m-chevron"
            data-open={isOpen && !isClosing ? "true" : "false"}
            aria-hidden="true"
          />
        </Pill>
      </button>

      {present &&
        createPortal(
          <div
            ref={portalRef}
            data-slot="system-health-dropdown"
            role="dialog"
            aria-label="System health problems"
            inert={isClosing || undefined}
            data-state={isClosing ? "closed" : "open"}
            style={/** @type {any} */ ({
              position: "absolute",
              top: position.top,
              left: position.left,
              maxHeight: position.room || undefined,
              "--m-origin": position.origin,
            })}
            className="m-menu surface-secondary ring-inset ring-2 ring-accent rounded-large-element py-0 z-50 overflow-y-auto min-w-[16rem] max-w-[20rem]"
          >
            <div className="px-4 py-3 border-b border-primary/10">
              <div className="flex items-center gap-2">
                <CheckStatusIcon status={failed > 0 ? "failed" : "warning"} size="sm" />
                <span className="font-mono text-sm text-primary">{foundText}</span>
              </div>
            </div>
            <ul className="py-2">
              {issues.map((check) => (
                <li key={check.name}>
                  <div className="px-4 py-2 flex items-start gap-2">
                    <CheckStatusIcon status={check.status} size="sm" className="mt-0.5" />
                    <div className="min-w-0">
                      <div className="text-sm text-primary font-medium">
                        {check.label}
                        {SYSTEM_DISK_CHECKS.has(check.name) && (
                          <>
                            {" "}
                            <InfoHint content={SYSTEM_DISK_HINT} />
                          </>
                        )}
                      </div>
                      {check.message && (
                        <div className="text-xs mt-0.5 break-words">{check.message}</div>
                      )}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
            <div className="px-4 py-3 border-t border-primary/10">
              <Link
                to="/settings#about"
                className="text-sm link-accent-card"
                onClick={close}
              >
                Open system checks in Settings
              </Link>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
