import { useMemo, useRef } from "react";

/** @typedef {{ key: string, item: any }} SnapshotEntry */

/**
 * Freeze a list's order and membership while `active` is true.
 *
 * The Photos viewer must not move under the person when a background refresh
 * adds photos. The indexer refreshes the timeline as it finds new photos, and
 * a new photo at the top shifts every later index — the open photo's pane
 * would be remounted and its image reloaded. This keeps the list the viewer
 * opened with until it closes, while each entry still takes the latest version
 * of its item from `items`, so changes like a favorite show up. The snapshot
 * remembers that latest version even if the item later leaves the live list
 * (for example, a photo unfavorited out of the Favorites segment while its
 * viewer is open), so the open viewer keeps showing the confirmed state.
 *
 * @param {any[]} items
 * @param {boolean} active
 * @param {(item: any) => string} keyOf
 * @returns {any[]}
 */
export default function useSnapshotList(items, active, keyOf) {
  const frozen = useRef(/** @type {SnapshotEntry[] | null} */ (null));
  if (!active) frozen.current = null;
  else if (!frozen.current) {
    frozen.current = items.map((item) => ({ key: keyOf(item), item }));
  }
  return useMemo(() => {
    const entries = active ? frozen.current : null;
    if (!entries) return items;
    const live = new Map();
    for (const item of items) {
      const key = keyOf(item);
      // First occurrence wins, matching how the photo list resolves a key.
      if (!live.has(key)) live.set(key, item);
    }
    return entries.map((entry) => {
      const current = live.get(entry.key);
      if (current) entry.item = current;
      return current ?? entry.item;
    });
  }, [items, keyOf, active]);
}
