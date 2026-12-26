import { LogOut, User } from "lucide-react";
import { NavLink, useNavigate } from "react-router-dom";
import React, { useState, useEffect, useLayoutEffect, useRef, useMemo } from "react";
import { cn } from "../../lib/utils.js";
import { ICON_SIZE } from "../../lib/ui-tokens.js";
import { haptic } from "../../utils/haptics.js";
import { lockBodyScroll } from "../../utils/bodyScrollLock.js";
import { useShortcut, useShortcutsSheet } from "../../context/ShortcutsContext.jsx";
import { motionIsInstant } from "../../lib/motionPreference.js";
import { usePresence } from "../../motion/usePresence.js";
import { M3_EASING, M3_EXIT, M3_TIME } from "../../motion/index.js";

const TRANSITION = {
  base: "m-state",
};

const navButtonBaseClasses = cn(
  "flex",
  "items-center",
  "gap-2",
  "px-3",
  "py-1.5",
  "rounded-pill",
  "cursor-pointer",
  "hover:bg-primary",
  "hover:text-secondary",
  "aria-[current=page]:bg-primary",
  "aria-[current=page]:text-secondary",
  "hover:aria-[current=page]:text-primary",
  "hover:aria-[current=page]:bg-secondary",
  "hover:aria-[current=page]:ring-3",
  "hover:aria-[current=page]:ring-accent",
  "focus-visible:ring-3",
  "focus-visible:ring-accent",
);

const navButtonClasses = cn(navButtonBaseClasses, TRANSITION.base, "m-press");

const menuItemClasses = cn(
  "m-press-row",
  "flex",
  "items-center",
  "gap-2",
  "px-3",
  "py-2",
  "rounded-pill",
  "cursor-pointer",
  "hover:bg-primary",
  "hover:text-secondary",
  "focus-visible:bg-primary",
  "focus-visible:text-secondary",
  "focus-visible:ring-3",
  "focus-visible:ring-accent",
  TRANSITION.base,
);

// Mobile menu items: hover states must flip instantly — no TRANSITION classes.
// (Menu open/close animation lives on the dialog itself, not these items.)
const mobileMenuItemClasses = cn(
  "w-full",
  "justify-start",
  "px-5",
  "py-3.5",
  "text-base",
  "m-press-row",
  navButtonBaseClasses,
);

const FAB_SIZE = 60;
// While a fullscreen editor is open the FAB may only live in the headerbar
// strip at the top of the screen (editor-topbar h-10 / EuroOffice's
// toolbar). Below this line -- over the sidebar or document -- it must not
// render.
const EDITOR_HEADERBAR_HEIGHT = 48;

/** @typedef {"top-left" | "top-right" | "bottom-left" | "bottom-right"} FabCorner */

const DEFAULT_CORNER = /** @type {FabCorner} */ ("bottom-right");

// Anchor each parked corner to its own viewport edges (`top`/`bottom` and
// `left`/`right`) instead of pixel `top`/`left` offsets. On mobile browsers,
// scrolling collapses and expands the address bar from the top; anchoring
// bottom corners to `bottom` keeps the button pinned to the bottom edge
// instead of drifting up and down as the viewport height changes.
const CORNER_CLASSES = {
  "top-left":
    "top-[max(1.25rem,env(safe-area-inset-top,0px))] left-[max(1.25rem,env(safe-area-inset-left,0px))]",
  "top-right":
    "top-[max(1.25rem,env(safe-area-inset-top,0px))] right-[max(1.25rem,env(safe-area-inset-right,0px))]",
  "bottom-left":
    "bottom-[max(1.25rem,env(safe-area-inset-bottom,0px))] left-[max(1.25rem,env(safe-area-inset-left,0px))]",
  "bottom-right":
    "bottom-[max(1.25rem,env(safe-area-inset-bottom,0px))] right-[max(1.25rem,env(safe-area-inset-right,0px))]",
};

/**
 * @param {unknown} value
 * @returns {value is FabCorner}
 */
function isValidCorner(value) {
  return (
    value === "top-left" ||
    value === "top-right" ||
    value === "bottom-left" ||
    value === "bottom-right"
  );
}

/** @param {FabCorner} corner */
function isTopCorner(corner) {
  return corner === "top-left" || corner === "top-right";
}

/**
 * @param {number} x
 * @param {number} y
 * @param {number} windowWidth
 * @param {number} windowHeight
 * @param {boolean} [forceTop]
 * @returns {FabCorner}
 */
function getSnapCorner(x, y, windowWidth, windowHeight, forceTop = false) {
  const horizontal = x + FAB_SIZE / 2 < windowWidth / 2 ? "left" : "right";
  const vertical = forceTop || y + FAB_SIZE / 2 < windowHeight / 2 ? "top" : "bottom";
  return /** @type {FabCorner} */ (`${vertical}-${horizontal}`);
}

/**
 * Reads the saved corner from localStorage. Legacy `{ x, y }` pixel values
 * from older builds map to their nearest corner so existing browsers keep
 * their chosen spot without staying tied to `top`/`left`.
 *
 * @param {string | undefined} storageKey
 * @returns {FabCorner}
 */
function readSavedCorner(storageKey) {
  if (!storageKey) return DEFAULT_CORNER;
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return DEFAULT_CORNER;
    if (isValidCorner(raw)) return raw;
    const parsed = JSON.parse(raw);
    if (isValidCorner(parsed)) return parsed;
    if (isValidCorner(parsed?.corner)) return parsed.corner;
    if (
      typeof parsed?.x === "number" &&
      typeof parsed?.y === "number" &&
      Number.isFinite(parsed.x) &&
      Number.isFinite(parsed.y)
    ) {
      return getSnapCorner(
        parsed.x,
        parsed.y,
        window.innerWidth,
        window.innerHeight,
        parsed.y <= EDITOR_HEADERBAR_HEIGHT,
      );
    }
  } catch {
    // Ignore malformed storage values and fall back to the default corner.
  }
  return DEFAULT_CORNER;
}

/** Alt+Shift+<position> jumps to that navbar item, so the keys follow what this user can see. */
function NavShortcut({ item, position, enabled, onNavigationIntent }) {
  const navigate = useNavigate();
  useShortcut(`Alt+Shift+${position}`, () => {
    onNavigationIntent?.(item.to);
    navigate(item.to);
  }, {
    label: `Go to ${item.label}`,
    group: "Go to",
    enabled,
  });
  return null;
}

/**
 * The bottom navigation shared by every LibreLoom product: a pill on desktop,
 * a draggable menu button plus dialog on small screens.
 *
 * @param {object} props
 * @param {string} props.brand Name shown at the left of the desktop pill.
 * @param {{ to: string, icon: React.ElementType, label: string, end?: boolean, adminOnly?: boolean }[]} props.items
 *   Navigation entries in order. `Alt+Shift+<position>` jumps to each visible one.
 * @param {{ username?: string, display_name?: string, role?: string } | null | undefined} props.user The signed-in person.
 * @param {() => unknown} props.onLogout Called from "Sign out".
 * @param {(to: string) => void} [props.onNavigationIntent] Starts loading a destination on focus, press, or shortcut.
 * @param {{ to: string, icon: React.ElementType, label: string, adminOnly?: boolean }[]} [props.menuItems]
 *   Extra links at the top of the desktop user menu.
 * @param {string} props.storageKey localStorage key remembering where the mobile button was parked.
 * @param {boolean} [props.showShortcutsHint] Show "Press ? for keyboard shortcuts" in the user menu. Default true.
 * @param {string} [props.editorKey] `document.documentElement.dataset` key an app sets while a
 *   fullscreen editor is open; the mobile button then hides unless parked in the top strip.
 */
export default function Navbar({ brand, items, user, onLogout, onNavigationIntent, menuItems = [], storageKey, editorKey, showShortcutsHint = true }) {
  const logout = onLogout;
  const isAdmin = user?.role === "admin";
  const shortcutsSheet = useShortcutsSheet();
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const [isUserMenuOpen, setIsUserMenuOpen] = useState(false);
  const userMenu = usePresence(isUserMenuOpen, { exit: M3_EXIT.menu });
  const mobileMenu = usePresence(isMobileMenuOpen, { exit: M3_EXIT.sheet });
  const containerRef = useRef(null);
  const menuButtonRef = useRef(null);
  const firstNavLinkRef = useRef(null);
  const dialogRef = useRef(null);
  const userMenuRef = useRef(null);
  const userMenuPointerRef = useRef("");
  const userTriggerRef = useRef(null);
  // Which item a keyboard open should land on, once the menu is interactive.
  const focusMenuItemRef = useRef(/** @type {"first" | "last" | null} */ (null));
  const mobileMenuId = "mobile-nav-menu";

  const [corner, setCorner] = useState(() => readSavedCorner(storageKey));
  const [dragPosition, setDragPosition] = useState(
    /** @type {{ x: number, y: number } | null} */ (null),
  );
  const [isDragging, setIsDragging] = useState(false);
  const dragOriginRef = useRef({
    buttonX: 0,
    buttonY: 0,
    pointerOffsetX: 0,
    pointerOffsetY: 0,
  });
  const hasMovedRef = useRef(false);
  const suppressClickRef = useRef(false);
  const suppressClickTimerRef = useRef(/** @type {ReturnType<typeof setTimeout> | null} */ (null));
  const dragPositionRef = useRef(dragPosition);
  dragPositionRef.current = dragPosition;
  const animationFrameRef = useRef(/** @type {number | null} */ (null));
  const pendingPositionRef = useRef(/** @type {{ x: number, y: number } | null} */ (null));
  const snapFromRef = useRef(/** @type {{ x: number, y: number } | null} */ (null));
  const snapAnimationRef = useRef(/** @type {Animation | null} */ (null));

  // The app marks documentElement[data-<editorKey>] while a fullscreen
  // editor overlay is mounted; the FAB floats above that overlay, so it must
  // hide — except when parked inside the headerbar strip.
  const [editorOpen, setEditorOpen] = useState(
    () => Boolean(editorKey && document.documentElement.dataset[editorKey]),
  );
  const editorOpenRef = useRef(editorOpen);
  editorOpenRef.current = editorOpen;

  useEffect(() => {
    if (!editorKey) return undefined;
    const observer = new MutationObserver(() => {
      setEditorOpen(Boolean(document.documentElement.dataset[editorKey]));
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [`data-${editorKey.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`],
    });
    return () => observer.disconnect();
  }, [editorKey]);

  // Portaled full-screen dialogs (such as PhotoLightbox via useDialogFocus)
  // mark the app root inert. The FAB sits inside that root yet paints above
  // the dialog, so taps would pass right through it to controls underneath.
  const [ancestorInert, setAncestorInert] = useState(false);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return undefined;
    const sync = () => {
      const next = Boolean(el.closest("[inert]"));
      setAncestorInert((prev) => (prev === next ? prev : next));
    };
    sync();
    const targets = [];
    let node = el.parentElement;
    while (node && node !== document.documentElement) {
      targets.push(node);
      node = node.parentElement;
    }
    if (!targets.length) return undefined;
    const observer = new MutationObserver(sync);
    for (const target of targets) {
      observer.observe(target, { attributes: true, attributeFilter: ["inert"] });
    }
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const handleResize = () => {
      if (window.innerWidth >= 1024) {
        setIsMobileMenuOpen(false);
      }
    };

    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  const handleDragStart = (e) => {
    if (window.innerWidth >= 1024 || e.button !== 0) return;

    // Pointer capture keeps the drag alive over iframes -- the EuroOffice
    // editor swallows document-level mouse/touch events otherwise.
    e.currentTarget.setPointerCapture?.(e.pointerId);

    const rect = menuButtonRef.current?.getBoundingClientRect();
    const buttonX = rect ? rect.left : 0;
    const buttonY = rect ? rect.top : 0;

    snapAnimationRef.current?.cancel();
    snapAnimationRef.current = null;
    if (suppressClickTimerRef.current !== null) {
      clearTimeout(suppressClickTimerRef.current);
      suppressClickTimerRef.current = null;
    }

    dragOriginRef.current = {
      buttonX,
      buttonY,
      pointerOffsetX: e.clientX - buttonX,
      pointerOffsetY: e.clientY - buttonY,
    };
    hasMovedRef.current = false;
    suppressClickRef.current = false;
    setIsDragging(true);
  };

  const handleDrag = (e) => {
    if (!isDragging || window.innerWidth >= 1024) return;

    const { buttonX, buttonY, pointerOffsetX, pointerOffsetY } = dragOriginRef.current;
    let newX = e.clientX - pointerOffsetX;
    let newY = e.clientY - pointerOffsetY;

    const moveThreshold = 12;
    const deltaX = Math.abs(newX - buttonX);
    const deltaY = Math.abs(newY - buttonY);

    if (!hasMovedRef.current) {
      if (deltaX > moveThreshold || deltaY > moveThreshold) {
        hasMovedRef.current = true;
        suppressClickRef.current = true;
      } else {
        return;
      }
    }

    e.preventDefault();

    newX = Math.max(0, Math.min(newX, Math.max(0, window.innerWidth - FAB_SIZE)));
    newY = Math.max(0, Math.min(newY, Math.max(0, window.innerHeight - FAB_SIZE)));
    // While the editor is open the FAB is confined to the headerbar strip.
    if (editorOpenRef.current) {
      newY = Math.min(newY, EDITOR_HEADERBAR_HEIGHT);
    }

    pendingPositionRef.current = { x: newX, y: newY };

    if (!animationFrameRef.current) {
      animationFrameRef.current = requestAnimationFrame(() => {
        if (pendingPositionRef.current) {
          setDragPosition(pendingPositionRef.current);
          pendingPositionRef.current = null;
        }
        animationFrameRef.current = null;
      });
    }
  };

  const handleDragEnd = () => {
    if (!isDragging || window.innerWidth >= 1024) return;

    if (animationFrameRef.current) {
      cancelAnimationFrame(animationFrameRef.current);
      animationFrameRef.current = null;
    }

    const finalPosition = pendingPositionRef.current ?? dragPositionRef.current;
    pendingPositionRef.current = null;
    setIsDragging(false);

    if (!hasMovedRef.current || !finalPosition) {
      return;
    }

    // Clear click suppression after the synthetic post-drag click tick so a
    // later keyboard activation or tap always opens the menu.
    suppressClickTimerRef.current = setTimeout(() => {
      suppressClickRef.current = false;
      suppressClickTimerRef.current = null;
    }, 0);

    const nextCorner = getSnapCorner(
      finalPosition.x,
      finalPosition.y,
      window.innerWidth,
      window.innerHeight,
      editorOpenRef.current,
    );

    snapFromRef.current = finalPosition;
    haptic("rigid");
    setCorner(nextCorner);
    setDragPosition(null);
    if (storageKey) {
      try {
        localStorage.setItem(storageKey, nextCorner);
      } catch {
        // Ignore storage quota or private-mode failures.
      }
    }
  };

  // Glide smoothly on the compositor from the release point into the snapped
  // corner, then leave the button anchored purely by its CSS edge classes.
  useLayoutEffect(() => {
    if (dragPosition !== null || !snapFromRef.current) return;
    const from = snapFromRef.current;
    snapFromRef.current = null;
    const el = menuButtonRef.current;
    if (!el || motionIsInstant()) return;

    const rect = el.getBoundingClientRect();
    const dx = from.x - rect.left;
    const dy = from.y - rect.top;
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return;

    snapAnimationRef.current =
      el.animate?.(
        [
          { translate: `${dx}px ${dy}px` },
          { translate: "0 0" },
        ],
        { duration: M3_TIME.direct, easing: M3_EASING.spatialFast, fill: "none" },
      ) ?? null;
  }, [corner, dragPosition]);

  useEffect(() => {
    if (isDragging) {
      const handlePointerMove = (e) => handleDrag(e);
      const handlePointerEnd = () => handleDragEnd();

      document.addEventListener("pointermove", handlePointerMove);
      document.addEventListener("pointerup", handlePointerEnd);
      document.addEventListener("pointercancel", handlePointerEnd);

      return () => {
        document.removeEventListener("pointermove", handlePointerMove);
        document.removeEventListener("pointerup", handlePointerEnd);
        document.removeEventListener("pointercancel", handlePointerEnd);
      };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isDragging]);

  useEffect(() => {
    return () => {
      if (animationFrameRef.current) {
        cancelAnimationFrame(animationFrameRef.current);
      }
      if (suppressClickTimerRef.current !== null) {
        clearTimeout(suppressClickTimerRef.current);
      }
      snapAnimationRef.current?.cancel();
    };
  }, []);

  // A keyboard open waits for the menu to stop being inert, then lands on an item.
  useEffect(() => {
    if (!isUserMenuOpen || !userMenu.present || !focusMenuItemRef.current) return;
    const which = focusMenuItemRef.current;
    focusMenuItemRef.current = null;
    const items = userMenuItems();
    (which === "last" ? items[items.length - 1] : items[0])?.focus();
  }, [isUserMenuOpen, userMenu.present]);

  /** The user menu's items, in order. */
  function userMenuItems() {
    return [...(userMenuRef.current?.querySelectorAll('[role="menuitem"]') ?? [])];
  }

  // Arrow keys move through the menu (and open it from the trigger); Escape
  // closes it and puts focus back on the trigger.
  const handleUserMenuKeyDown = (event) => {
    if (event.key === "Escape") {
      if (!isUserMenuOpen) return;
      setIsUserMenuOpen(false);
      userTriggerRef.current?.focus();
      return;
    }
    const isNav = ["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key);
    if (!isNav) return;
    const toEnd = event.key === "ArrowUp" || event.key === "End";
    if (event.target.closest?.('[aria-haspopup="menu"]')) {
      event.preventDefault();
      if (!isUserMenuOpen) {
        focusMenuItemRef.current = toEnd ? "last" : "first";
        setIsUserMenuOpen(true);
      } else {
        const items = userMenuItems();
        (toEnd ? items[items.length - 1] : items[0])?.focus();
      }
      return;
    }
    const items = userMenuItems();
    const at = items.indexOf(document.activeElement);
    if (at < 0) return;
    event.preventDefault();
    const next =
      event.key === "Home" ? 0
      : event.key === "End" ? items.length - 1
      : event.key === "ArrowDown" ? (at + 1) % items.length
      : (at - 1 + items.length) % items.length;
    items[next].focus();
  };

  // The user menu opens on mouse hover; touch and keyboard toggle it by click.
  // Close it on outside click or Escape.
  useEffect(() => {
    if (!isUserMenuOpen) return;
    const onPointerDown = (e) => {
      if (!userMenuRef.current?.contains(e.target)) {
        setIsUserMenuOpen(false);
      }
    };
    const onKeyDown = (e) => {
      if (e.key === "Escape") setIsUserMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [isUserMenuOpen]);

  const getHamburgerStyle = () => {
    if (!dragPosition) {
      return {};
    }
    return {
      left: `${dragPosition.x}px`,
      top: `${dragPosition.y}px`,
      right: "auto",
      bottom: "auto",
    };
  };

  useEffect(() => {
    if (!isMobileMenuOpen || !mobileMenu.present) return;

    firstNavLinkRef.current?.focus({ preventScroll: true });
    const unlockScroll = lockBodyScroll();

    const handleKeyDown = (event) => {
      if (event.key === "Escape") {
        setIsMobileMenuOpen(false);
        menuButtonRef.current?.focus();
      }

      if (event.key === "Tab") {
        const focusableElements = dialogRef.current?.querySelectorAll(
          'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])',
        );
        if (!focusableElements || focusableElements.length === 0) return;
        const firstElement = focusableElements[0];
        const lastElement = focusableElements[focusableElements.length - 1];

        if (event.shiftKey && document.activeElement === firstElement) {
          event.preventDefault();
          lastElement.focus();
        } else if (!event.shiftKey && document.activeElement === lastElement) {
          event.preventDefault();
          firstElement.focus();
        }
      }
    };

    globalThis.addEventListener("keydown", handleKeyDown);
    return () => {
      unlockScroll();
      globalThis.removeEventListener("keydown", handleKeyDown);
    };
  }, [isMobileMenuOpen, mobileMenu.present]);

  const closeMobileMenu = () => {
    haptic("light");
    setIsMobileMenuOpen(false);
    menuButtonRef.current?.focus();
  };

  // In the fullscreen editor the FAB is suppressed unless it is parked in
  // the headerbar strip -- anything lower overlaps the sidebar/document.
  // While an ancestor is inert it cannot receive clicks at all, so hide it
  // everywhere (even in the top strip).
  const fabHidden = ancestorInert || (editorOpen && !isTopCorner(corner));

  const visibleNav = useMemo(
    () => items.filter((item) => !item.adminOnly || isAdmin),
    [items, isAdmin],
  );

  const navButtonsElements = useMemo(
    () =>
      visibleNav.map((item, index) => (
        <React.Fragment key={`desktopNav-${item.to}`}>
          <NavLink
            to={item.to}
            end={item.end}
            aria-keyshortcuts={`Alt+Shift+${index + 1}`}
            className={navButtonClasses}
            onFocus={() => onNavigationIntent?.(item.to)}
            onPointerDown={(event) => { if (event.button === 0) onNavigationIntent?.(item.to); }}
            onClick={() => haptic("selection")}
          >
            <item.icon size={ICON_SIZE.lg} aria-hidden="true" />
            <span>{item.label}</span>
          </NavLink>
        </React.Fragment>
      )),
    [visibleNav, onNavigationIntent],
  );

  return (
    <div ref={containerRef} data-slot="navbar">
      {visibleNav.slice(0, 9).map((item, index) => (
        <NavShortcut key={item.to} item={item} position={index + 1} enabled={!editorOpen} onNavigationIntent={onNavigationIntent} />
      ))}
      <div className="hidden lg:flex">
        <nav
          data-fixed-navbar=""
          className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 min-w-screen pl-6 pr-6"
          aria-label="Primary"
        >
          <div className="surface-secondary rounded-pill px-3 py-3 ring-2 ring-accent flex items-center gap-6">
            <span className="font-mono px-3 py-1.5 flex items-center">
              {brand}
            </span>
            <div className="flex items-center gap-6 text-sm font-sans justify-center flex-1">
              {navButtonsElements}
            </div>
            <div
              className="group flex items-center gap-2 relative"
              ref={userMenuRef}
              onKeyDown={handleUserMenuKeyDown}
              onPointerEnter={(e) => {
                if (e.pointerType === "mouse") setIsUserMenuOpen(true);
              }}
              onPointerLeave={(e) => {
                if (e.pointerType === "mouse") setIsUserMenuOpen(false);
              }}
            >
              <button
                type="button"
                className={cn("m-morph font-semibold", "text-sm", "inline-block", "min-w-[6ch]", "max-w-[18ch]", "truncate", "text-right", "cursor-pointer", (user?.display_name || user?.username) ? "opacity-100 translate-y-0" : "opacity-0 translate-y-1", "translate-y-[-0.5px]")}
                aria-label="User menu"
                aria-haspopup="menu"
                aria-expanded={isUserMenuOpen}
                onPointerDown={(e) => {
                  userMenuPointerRef.current = e.pointerType;
                }}
                onClick={() => {
                  haptic("light");
                  // A keyboard click (no pointer) that opens the menu lands on its first item.
                  if (userMenuPointerRef.current === "" && !isUserMenuOpen) focusMenuItemRef.current = "first";
                  // A mouse click lands while hover already opened the menu, so keep it open.
                  if (userMenuPointerRef.current === "mouse") setIsUserMenuOpen(true);
                  else setIsUserMenuOpen((v) => !v);
                  userMenuPointerRef.current = "";
                }}
              >
                {user?.display_name || user?.username || ""}
              </button>
              <button
                ref={userTriggerRef}
                type="button"
                className={cn("h-8", "w-8", "rounded-full", "surface-primary", "flex", "items-center", "justify-center", "cursor-pointer", TRANSITION.base, "focus-visible:ring-3", "focus-visible:ring-accent")}
                aria-label="User menu"
                aria-haspopup="menu"
                aria-expanded={isUserMenuOpen}
                onPointerDown={(e) => {
                  userMenuPointerRef.current = e.pointerType;
                }}
                onClick={() => {
                  haptic("light");
                  // A keyboard click (no pointer) that opens the menu lands on its first item.
                  if (userMenuPointerRef.current === "" && !isUserMenuOpen) focusMenuItemRef.current = "first";
                  // A mouse click lands while hover already opened the menu, so keep it open.
                  if (userMenuPointerRef.current === "mouse") setIsUserMenuOpen(true);
                  else setIsUserMenuOpen((v) => !v);
                  userMenuPointerRef.current = "";
                }}
              >
                <User size={ICON_SIZE.md} aria-hidden="true" />
              </button>

              {userMenu.present && (
              <div
                role="menu"
                aria-label="User menu"
                // Closed means out of the tab order and the accessibility tree, not just invisible.
                inert={userMenu.state === "closed" || undefined}
                className={cn("absolute", "bottom-0", "right-0", "pb-16", userMenu.state === "open" ? "pointer-events-auto" : "pointer-events-none")}
              >
                <div
                  className="m-menu surface-secondary rounded-large-element ring-2 ring-accent px-4 py-3 flex flex-col gap-2 min-w-48"
                  data-state={userMenu.state}
                >
                  {menuItems
                    .filter((item) => !item.adminOnly || isAdmin)
                    .map((item) => (
                      <NavLink
                        key={item.to}
                        to={item.to}
                        role="menuitem"
                        onFocus={() => onNavigationIntent?.(item.to)}
                        onPointerDown={(event) => { if (event.button === 0) onNavigationIntent?.(item.to); }}
                        onClick={() => {
                          haptic("selection");
                          setIsUserMenuOpen(false);
                        }}
                        className={menuItemClasses}
                      >
                        <item.icon size={ICON_SIZE.md} aria-hidden="true" />
                        <span className="text-sm font-semibold">{item.label}</span>
                      </NavLink>
                    ))}
                  <button
                    type="button"
                    role="menuitem"
                    onClick={async () => {
                      haptic("medium");
                      setIsUserMenuOpen(false);
                      await logout();
                    }}
                    className={cn(menuItemClasses, "text-left")}
                  >
                    <LogOut size={ICON_SIZE.md} aria-hidden="true" />
                    <span className="text-sm font-semibold">Sign out</span>
                  </button>
                  {shortcutsSheet && showShortcutsHint && (
                    <p className="px-3 pt-1 text-sm">Press ? for keyboard shortcuts</p>
                  )}
                </div>
              </div>
              )}
            </div>
          </div>
        </nav>
      </div>

      {!fabHidden && (
      <button
        ref={menuButtonRef}
        type="button"
        data-no-press-scale=""
        className={cn(
          "lg:hidden",
          "fixed",
          CORNER_CLASSES[corner],
          "flex",
          "flex-col",
          "justify-center",
          "items-center",
          "w-[60px]",
          "h-[60px]",
          "surface-secondary",
          "border-2",
          "border-accent",
          "rounded-full",
          "cursor-grab",
          "p-0",
          "z-[1001]",
          "touch-none",
          "select-none",
          dragPosition ? "cursor-grabbing scale-105" : "m-indicator",
          isMobileMenuOpen ? "active" : "",
        )}
        style={getHamburgerStyle()}
        onClick={() => {
          if (suppressClickRef.current) {
            suppressClickRef.current = false;
            return;
          }
          haptic("light");
          setIsMobileMenuOpen((open) => !open);
        }}
        onPointerDown={handleDragStart}
        aria-label="Toggle menu"
        aria-expanded={isMobileMenuOpen}
        aria-controls={mobileMenuId}
      >
        <span className={cn("m-morph absolute", "w-6", "h-[3px]", "surface-primary", "rounded-full", isMobileMenuOpen ? "translate-y-0 rotate-45" : "-translate-y-2")} />
        <span className={cn("m-morph absolute", "w-6", "h-[3px]", "surface-primary", "rounded-full", isMobileMenuOpen ? "opacity-0 scale-0" : "opacity-100 scale-100")} />
        <span className={cn("m-morph absolute", "w-6", "h-[3px]", "surface-primary", "rounded-full", isMobileMenuOpen ? "translate-y-0 -rotate-45" : "translate-y-2")} />
      </button>
      )}

      {/* No backdrop-filter on the scrim: it blurs the page behind on every
          change and costs a visible stall on the first open. The dim carries
          the state; the menu slides over it. */}
      {mobileMenu.present && (
      <>
      {/* The scrim's opacity follows the presence state, never the intent:
          `mobileMenu.state` flips one commit after `isMobileMenuOpen`, so
          keying the class off the intent dropped the dim to 0 for a frame
          before the exit began and the page flashed back into view. The
          recipe owns both ends of the fade; this class holds the steady
          state. `pointer-events` still follows the intent, so a tap during
          the exit does not land on the scrim. */}
      <button
        type="button"
        data-no-press-scale=""
        className={cn(
          "m-scrim fixed inset-0 lg:hidden",
          "bg-secondary/60",
          "z-999",
          mobileMenu.state === "open" ? "opacity-100" : "opacity-0",
          !isMobileMenuOpen && "pointer-events-none",
        )}
        data-state={mobileMenu.state}
        onClick={() => {
          haptic("light");
          closeMobileMenu();
        }}
        aria-label="Close navigation menu"
        aria-hidden={!isMobileMenuOpen}
        tabIndex={isMobileMenuOpen ? 0 : -1}
      />

      <dialog
        id={mobileMenuId}
        ref={dialogRef}
        className={cn("m-sheet fixed top-1/2 -translate-y-1/2 left-1/2 -translate-x-1/2 z-2000 lg:hidden bg-transparent", mobileMenu.state === "closed" && "pointer-events-none")}
        data-state={mobileMenu.state}
        inert={mobileMenu.state === "closed" || undefined}
        open
        aria-modal="true"
        role="dialog"
        aria-label="Primary navigation"
      >
        <nav
          className="flex flex-col w-[82vw] max-w-xs relative surface-secondary rounded-large-element ring-2 ring-accent"
          aria-label="Primary"
        >
          <div className="p-2.5 gap-1 flex flex-col">
            {visibleNav.map((item, index) => (
              <React.Fragment key={`mobileNav-${item.to}`}>
                <NavLink
                  to={item.to}
                  end={item.end}
                  aria-keyshortcuts={`Alt+Shift+${index + 1}`}
                  className={mobileMenuItemClasses}
                  onFocus={() => onNavigationIntent?.(item.to)}
                  onPointerDown={(event) => { if (event.button === 0) onNavigationIntent?.(item.to); }}
                  onClick={() => {
                    haptic("selection");
                    closeMobileMenu();
                  }}
                  ref={index === 0 ? firstNavLinkRef : null}
                >
                  <item.icon size={ICON_SIZE.lg} aria-hidden="true" />
                  <span>{item.label}</span>
                </NavLink>
              </React.Fragment>
            ))}
            <div className="mx-4 my-1 h-px bg-accent" aria-hidden="true" />
            <button
              type="button"
              onClick={async () => {
                haptic("medium");
                closeMobileMenu();
                await logout();
              }}
              className={mobileMenuItemClasses}
            >
              <LogOut size={ICON_SIZE.lg} aria-hidden="true" />
              <span>Sign out</span>
            </button>
          </div>
        </nav>
      </dialog>
      </>
      )}
    </div>
  );
}
