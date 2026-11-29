import { useCallback, useEffect, useMemo, useRef, useState } from "react";

/**
 * @param {unknown} item
 * @returns {string}
 */
export function photoSelectionKey(item) {
  if (!item || typeof item !== "object") return "";
  const drive = /** @type {{ drive_id?: string, path?: string }} */ (item).drive_id || "";
  const path = /** @type {{ drive_id?: string, path?: string }} */ (item).path || "";
  return `${drive}\0${path}`;
}

/**
 * Generation of the listed row a selection was made from. A refresh that puts
 * a replacement at the same drive and path must not inherit that selection.
 * @param {unknown} item
 * @returns {string}
 */
export function photoSelectionGeneration(item) {
  if (!item || typeof item !== "object") return "";
  const generation = /** @type {{ generation?: unknown }} */ (item).generation;
  return typeof generation === "string" ? generation : "";
}

/**
 * Multi-select for photo grids: toggle, range (shift), select-all-in-view, clear.
 *
 * @param {{
 *   items?: object[],
 *   keyOf?: (item: object) => string,
 * }} [opts]
 */
export default function useMultiSelect({ items = [], keyOf = photoSelectionKey } = {}) {
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState(/** @type {Set<string>} */ (new Set()));
  // Generation each key was selected from. A refresh that resolves the same
  // key to a different file must drop the selection instead of carrying it over.
  /** @type {{ current: Map<string, string> }} */
  const generationRef = useRef(new Map());
  // The range anchor and the visible keys live in refs so `toggle` keeps one
  // identity for the whole session — a toggle that changed on every click would
  // re-render every thumbnail in the grid.
  const anchorRef = useRef(/** @type {string|null} */ (null));

  const keysInView = useMemo(() => items.map((item) => keyOf(item)).filter(Boolean), [items, keyOf]);
  const keysInViewRef = useRef(keysInView);
  keysInViewRef.current = keysInView;
  const itemsInViewRef = useRef(items);
  itemsInViewRef.current = items;

  const remember = useCallback(
    (list) => {
      for (const item of list) {
        const key = keyOf(item);
        if (key) generationRef.current.set(key, photoSelectionGeneration(item));
      }
    },
    [keyOf],
  );

  // A listed row can be replaced between a selection and a refresh. Keep only
  // the file the person actually selected; the new one needs a fresh selection.
  useEffect(() => {
    const current = new Map();
    for (const item of items) {
      const key = keyOf(item);
      if (key) current.set(key, photoSelectionGeneration(item));
    }
    setSelected((prev) => {
      let next = prev;
      for (const key of prev) {
        const selectedGeneration = generationRef.current.get(key) || "";
        const now = current.get(key);
        if (now !== undefined && selectedGeneration && now !== selectedGeneration) {
          if (next === prev) next = new Set(prev);
          next.delete(key);
          generationRef.current.delete(key);
        }
      }
      return next;
    });
  }, [items, keyOf]);

  const clear = useCallback(() => {
    setSelected(new Set());
    generationRef.current.clear();
    anchorRef.current = null;
  }, []);

  const exit = useCallback(() => {
    setSelectMode(false);
    setSelected(new Set());
    generationRef.current.clear();
    anchorRef.current = null;
  }, []);

  const enter = useCallback(() => {
    setSelectMode(true);
  }, []);

  const toggle = useCallback(
    (item, { range = false } = {}) => {
      const key = keyOf(item);
      if (!key) return;
      generationRef.current.set(key, photoSelectionGeneration(item));
      setSelectMode(true);
      // Read before the updater runs: it executes later, after the anchor moves.
      const keys = keysInViewRef.current;
      const anchorKey = anchorRef.current;
      setSelected((prev) => {
        const next = new Set(prev);
        if (range && anchorKey && keys.includes(anchorKey)) {
          const a = keys.indexOf(anchorKey);
          const b = keys.indexOf(key);
          if (a >= 0 && b >= 0) {
            const [lo, hi] = a < b ? [a, b] : [b, a];
            for (let i = lo; i <= hi; i += 1) {
              next.add(keys[i]);
              const selected = itemsInViewRef.current.find((item) => keyOf(item) === keys[i]);
              if (selected) {
                generationRef.current.set(keys[i], photoSelectionGeneration(selected));
              }
            }
            return next;
          }
        }
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      });
      anchorRef.current = key;
    },
    [keyOf],
  );

  const selectAllInView = useCallback(() => {
    setSelectMode(true);
    remember(itemsInViewRef.current);
    setSelected(new Set(keysInView));
  }, [keysInView, remember]);

  /** Select a specific list of items (e.g. one day in the timeline). */
  const selectItems = useCallback(
    (list) => {
      setSelectMode(true);
      remember(list || []);
      setSelected((prev) => {
        const next = new Set(prev);
        for (const item of list || []) {
          const key = keyOf(item);
          if (key) next.add(key);
        }
        return next;
      });
    },
    [keyOf, remember],
  );

  /** Deselect a specific list of items (e.g. one day in the timeline). */
  const deselectItems = useCallback(
    (list) => {
      for (const item of list || []) {
        const key = keyOf(item);
        if (key) generationRef.current.delete(key);
      }
      setSelected((prev) => {
        const next = new Set(prev);
        for (const item of list || []) {
          const key = keyOf(item);
          if (key) next.delete(key);
        }
        return next;
      });
    },
    [keyOf],
  );

  const selectedItems = useMemo(
    () => items.filter((item) => selected.has(keyOf(item))),
    [items, keyOf, selected],
  );

  const isSelected = useCallback((item) => selected.has(keyOf(item)), [keyOf, selected]);

  return {
    selectMode,
    selected,
    selectedCount: selected.size,
    selectedItems,
    isSelected,
    enter,
    exit,
    clear,
    toggle,
    selectAllInView,
    selectItems,
    deselectItems,
    setSelectMode,
  };
}
