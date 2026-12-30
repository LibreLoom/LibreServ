import { useCallback, useRef, useState } from "react";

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
 * @template T
 * @typedef {{
 *   items: T[],
 *   keyOf: (item: T) => string,
 *   keys: string[],
 *   indices: Map<string, number>,
 *   hasDuplicates: boolean,
 * }} SelectionIndex
 */

/**
 * Build the full key index for a list.
 * @template T
 * @param {T[]} items
 * @param {(item: T) => string} keyOf
 * @returns {SelectionIndex<T>}
 */
function buildIndex(items, keyOf) {
  const keys = new Array(items.length);
  /** @type {Map<string, number>} */
  const indices = new Map();
  let hasDuplicates = false;
  for (let i = 0; i < items.length; i += 1) {
    const key = keyOf(items[i]);
    keys[i] = key;
    if (!key) continue;
    if (indices.has(key)) hasDuplicates = true;
    else indices.set(key, i);
  }
  return { items, keyOf, keys, indices, hasDuplicates };
}

/**
 * Extend an index over items appended to the previous list (same prefix).
 * Only the new suffix is keyed; the existing map keeps its first-occurrence indices.
 * @template T
 * @param {SelectionIndex<T>} prev
 * @param {T[]} items
 * @param {(item: T) => string} keyOf
 * @returns {SelectionIndex<T>}
 */
function appendIndex(prev, items, keyOf) {
  const keys = prev.keys.slice();
  const indices = prev.indices;
  let hasDuplicates = prev.hasDuplicates;
  for (let i = prev.items.length; i < items.length; i += 1) {
    const key = keyOf(items[i]);
    keys.push(key);
    if (!key) continue;
    if (indices.has(key)) hasDuplicates = true;
    else indices.set(key, i);
  }
  return { items, keyOf, keys, indices, hasDuplicates };
}

/**
 * Multi-select for photo grids: toggle, range (shift), select-all-in-view, clear.
 *
 * The key index is built incrementally: when the caller appends a page to a
 * loaded list (`appended: true`), only the new items are keyed. Any other list
 * change rebuilds it. Callbacks read the current index and selection through
 * refs so their identities stay stable across pages and selection clicks.
 *
 * @template T
 * @param {{
 *   items?: T[],
 *   keyOf?: (item: T) => string,
 *   appended?: boolean,
 * }} [opts]
 */
export default function useMultiSelect({ items = [], keyOf = photoSelectionKey, appended = false } = {}) {
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState(/** @type {Set<string>} */ (new Set()));
  // The range anchor and the visible keys live in refs so `toggle` keeps one
  // identity for the whole session — a toggle that changed on every click would
  // re-render every thumbnail in the grid.
  const anchorRef = useRef(/** @type {string|null} */ (null));
  /** @type {import("react").MutableRefObject<SelectionIndex<T>|null>} */
  const indexRef = useRef(null);
  const itemsRef = useRef(items);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;

  const index = indexRef.current;
  if (
    !index
    || index.keyOf !== keyOf
    || (index.items !== items && !(appended && items.length > index.items.length))
  ) {
    indexRef.current = buildIndex(items, keyOf);
  } else if (index.items !== items) {
    indexRef.current = appendIndex(index, items, keyOf);
  }
  itemsRef.current = items;

  const indexOfKey = useCallback((key) => indexRef.current.indices.get(key) ?? -1, []);

  const clear = useCallback(() => {
    setSelected((previous) => previous.size ? new Set() : previous);
    anchorRef.current = null;
  }, []);

  const exit = useCallback(() => {
    setSelectMode(false);
    setSelected((previous) => previous.size ? new Set() : previous);
    anchorRef.current = null;
  }, []);

  const enter = useCallback(() => {
    setSelectMode(true);
  }, []);

  const toggle = useCallback(
    (item, { range = false } = {}) => {
      const key = keyOf(item);
      if (!key) return;
      setSelectMode(true);
      // Read before the updater runs: it executes later, after the anchor moves.
      const { keys, indices } = indexRef.current;
      const anchorKey = anchorRef.current;
      setSelected((prev) => {
        if (range && anchorKey) {
          const a = indices.get(anchorKey);
          const b = indices.get(key);
          if (a !== undefined && b !== undefined) {
            const [lo, hi] = a < b ? [a, b] : [b, a];
            let next = prev;
            for (let i = lo; i <= hi; i += 1) {
              const k = keys[i];
              if (!k || next.has(k)) continue;
              if (next === prev) next = new Set(prev);
              next.add(k);
            }
            return next;
          }
        }
        const next = new Set(prev);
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
    setSelected(new Set(indexRef.current.indices.keys()));
  }, []);

  /** Select a specific list of items (e.g. one day in the timeline). */
  const selectItems = useCallback(
    (list) => {
      setSelectMode(true);
      setSelected((prev) => {
        let next = prev;
        for (const item of list || []) {
          const key = keyOf(item);
          if (!key || next.has(key)) continue;
          if (next === prev) next = new Set(prev);
          next.add(key);
        }
        return next;
      });
    },
    [keyOf],
  );

  /** Deselect a specific list of items (e.g. one day in the timeline). */
  const deselectItems = useCallback(
    (list) => {
      setSelected((prev) => {
        let next = prev;
        for (const item of list || []) {
          const key = keyOf(item);
          if (!key || !next.has(key)) continue;
          if (next === prev) next = new Set(prev);
          next.delete(key);
        }
        return next;
      });
    },
    [keyOf],
  );

  // Only bulk actions need the items themselves. Keep the library scan off
  // the selection path and resolve in view order when an action is invoked.
  const getSelectedItems = useCallback(() => {
    const chosen = selectedRef.current;
    if (!chosen.size) return [];
    const items = itemsRef.current;
    const { keys, indices, hasDuplicates } = indexRef.current;
    if (hasDuplicates || chosen.size * 8 > items.length) {
      return items.filter((_item, index) => chosen.has(keys[index]));
    }
    const positions = [];
    for (const key of chosen) {
      const index = indices.get(key);
      if (index !== undefined) positions.push(index);
    }
    positions.sort((a, b) => a - b);
    return positions.map((index) => items[index]);
  }, []);

  const isSelected = useCallback((item) => selectedRef.current.has(keyOf(item)), [keyOf]);

  return {
    selectMode,
    selected,
    selectedCount: selected.size,
    getSelectedItems,
    indexOfKey,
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
