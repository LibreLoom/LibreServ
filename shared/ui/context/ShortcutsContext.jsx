/* eslint-disable react-refresh/only-export-components -- re-exports the paired hooks */
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  isActivatableTarget,
  isActivationKey,
  isBareCombo,
  isEditableTarget,
  matchesCombo,
} from "../lib/shortcuts.js";
import { ShortcutsContext, useShortcut } from "./shortcutsRegistry.js";

export { useShortcut, useShortcutsSheet } from "./shortcutsRegistry.js";

/** @typedef {import("./shortcutsRegistry.js").Registration} Registration */

// The sheet (and ModalCard with it) loads chunked on its first open, so it
// stays out of every app's entry download. It latches mounted afterwards:
// the exit animation needs it to stay.
const ShortcutsSheet = lazy(() => import("./ShortcutsSheet.jsx"));

let nextId = 0;

/** A visible modal dialog is up. Always-mounted but hidden ones (mobile menus) don't count. */
function isDialogOpen() {
  return [...document.querySelectorAll('[aria-modal="true"]')].some(
    (el) => typeof el.checkVisibility !== "function" || el.checkVisibility({ visibilityProperty: true }),
  );
}

/** One listener for the whole app; pages and controls register through `useShortcut`. */
export function ShortcutsProvider({ children }) {
  const registry = useRef(/** @type {Map<number, Registration>} */ (new Map()));
  const [version, setVersion] = useState(0);
  const [sheetOpen, setSheetOpen] = useState(false);
  // Latched on first open: the lazy sheet chunk loads once, then stays
  // mounted for its exit animation (like Luna's FileOpsDock).
  const [sheetMounted, setSheetMounted] = useState(false);

  const register = useCallback((/** @type {Omit<Registration, "id">} */ reg) => {
    const id = ++nextId;
    registry.current.set(id, { ...reg, id });
    setVersion((v) => v + 1);
    return () => {
      registry.current.delete(id);
      setVersion((v) => v + 1);
    };
  }, []);

  const list = useCallback(() => [...registry.current.values()], []);
  const openSheet = useCallback(() => { setSheetMounted(true); setSheetOpen(true); }, []);

  useEffect(() => {
    function onKeyDown(/** @type {KeyboardEvent} */ event) {
      if (event.defaultPrevented || event.isComposing) return;
      const dialogOpen = isDialogOpen();
      const typing = isEditableTarget(event.target);

      const candidates = [];
      for (const reg of registry.current.values()) {
        if (!reg.enabled) continue;
        if (event.repeat && !reg.repeat) continue;
        if (dialogOpen && !reg.allowInModal) continue;
        const combo = reg.combos.find((c) => matchesCombo(event, c));
        if (!combo) continue;
        if (typing && !(reg.allowInInput ?? combo.alt)) continue;
        if (isBareCombo(combo) && isActivationKey(combo) && !reg.allowOnActivatable && isActivatableTarget(event.target)) continue;
        candidates.push(reg);
      }
      candidates.sort((a, b) => b.priority - a.priority || b.id - a.id);

      for (const reg of candidates) {
        if (reg.handlerRef.current(event) === false) continue;
        event.preventDefault();
        return;
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const value = useMemo(() => ({ register, list, openSheet }), [register, list, openSheet]);

  // The sheet reads the registry when it opens and whenever registrations change.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `version` is the change signal
  const registrations = useMemo(() => (sheetOpen ? list() : []), [sheetOpen, list, version]);

  return (
    <ShortcutsContext.Provider value={value}>
      {children}
      <SheetShortcut onOpen={openSheet} />
      {sheetMounted && (
        <Suspense fallback={null}>
          <ShortcutsSheet open={sheetOpen} onClose={() => setSheetOpen(false)} registrations={registrations} />
        </Suspense>
      )}
    </ShortcutsContext.Provider>
  );
}

function SheetShortcut({ onOpen }) {
  // Allowed over dialogs (the photo viewer is one); the sheet raises itself above them.
  useShortcut("?", onOpen, { label: "Show this list of shortcuts", group: "General", allowInModal: true });
  return null;
}
