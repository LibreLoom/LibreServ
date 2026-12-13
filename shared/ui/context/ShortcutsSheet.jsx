import { useMemo } from "react";
import ModalCard, { NESTED_OVERLAY_CLASS } from "../components/cards/ModalCard.jsx";
import { comboKeycaps } from "../lib/shortcuts.js";

/** @typedef {import("./shortcutsRegistry.js").Registration} Registration */

/** Every entry the sheet shows: one row per shortcut, only for keys it actually wins. */
function sheetGroups(/** @type {Registration[]} */ registrations) {
  /** @type {Map<string, Registration>} */
  const winners = new Map();
  for (const reg of registrations) {
    for (const key of reg.keys) {
      const current = winners.get(key);
      if (!current || reg.priority > current.priority || (reg.priority === current.priority && reg.id > current.id)) {
        winners.set(key, reg);
      }
    }
  }
  /** @type {Map<string, { label: string, keys: string[] }[]>} */
  const groups = new Map();
  for (const reg of registrations) {
    if (reg.hidden) continue;
    const keys = reg.keys.filter((key) => winners.get(key) === reg);
    if (keys.length === 0) continue;
    const rows = groups.get(reg.group) || [];
    const same = rows.find((row) => row.label === reg.label);
    if (same) same.keys.push(...keys.filter((k) => !same.keys.includes(k)));
    else rows.push({ label: reg.label, keys });
    groups.set(reg.group, rows);
  }
  const GROUP_ORDER = ["Search", "Go to", "Files", "Photos", "Settings", "General"];
  const rank = (/** @type {string} */ name) => {
    const index = GROUP_ORDER.indexOf(name);
    return index === -1 ? GROUP_ORDER.length : index;
  };
  return [...groups.entries()].sort((a, b) => rank(a[0]) - rank(b[0]));
}

function Keycaps({ combo }) {
  return (
    <span className="inline-flex items-center gap-1">
      {comboKeycaps(combo).map((cap) => (
        <kbd key={cap} className="font-mono text-xs rounded-pill surface-primary px-2 py-0.5">
          {cap}
        </kbd>
      ))}
    </span>
  );
}

/**
 * The `?` shortcuts sheet. Loaded lazily by ShortcutsProvider on first
 * open, so ModalCard and this list stay out of the entry chunk.
 * @param {{ open: boolean, onClose: () => void, registrations: Registration[] }} props
 */
export default function ShortcutsSheet({ open, onClose, registrations }) {
  const groups = useMemo(() => sheetGroups(registrations), [registrations]);
  return (
    <ModalCard title="Keyboard shortcuts" open={open} onClose={onClose} size="md" openHaptic="light" overlayClassName={NESTED_OVERLAY_CLASS}>
      <div className="space-y-5">
        {groups.map(([group, rows]) => (
          <section key={group} aria-label={group}>
            <h3 className="font-mono text-xs mb-2">{group}</h3>
            <ul className="space-y-1.5">
              {rows.map((row) => (
                <li key={row.label} className="flex items-center justify-between gap-4 text-sm text-primary">
                  <span>{row.label}</span>
                  <span className="flex flex-wrap items-center justify-end gap-x-2 gap-y-1">
                    {row.keys.map((combo, i) => (
                      <span key={combo} className="inline-flex items-center gap-2">
                        {i > 0 && <span className="text-xs">or</span>}
                        <Keycaps combo={combo} />
                      </span>
                    ))}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </ModalCard>
  );
}
