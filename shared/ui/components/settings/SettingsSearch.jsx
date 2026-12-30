import { useRef } from "react";
import { Search, SearchX, X } from "lucide-react";
import { cn } from "../../lib/utils.js";
import { ICON_SIZE } from "../../lib/ui-tokens.js";
import { haptic } from "../../utils/haptics.js";
import Button from "../ui/Button.jsx";
import EmptyState from "../common/EmptyState.jsx";
import SlideCollapse from "../common/SlideCollapse.jsx";
import { useFlipList } from "../../motion/useFlip.js";

/**
 * The "Search settings" box. Escape clears it (then leaves it); Enter picks the top hit.
 *
 * @param {{
 *   value: string,
 *   onChange: (value: string) => void,
 *   onSubmit?: () => void,
 *   inputRef?: any,
 *   className?: string,
 * }} props
 */
export function SettingsSearchField({ value, onChange, onSubmit, inputRef, className = "" }) {
  return (
    <div
      data-slot="settings-search"
      className={cn(
        "flex items-center gap-3 rounded-pill surface-secondary border-2 border-transparent px-4 py-2 focus-within:border-accent m-state",
        className,
      )}
    >
      <Search size={ICON_SIZE.md} className="shrink-0" aria-hidden="true" />
      <input
        ref={inputRef}
        type="text"
        role="searchbox"
        aria-label="Search settings"
        aria-keyshortcuts="/"
        placeholder="Search settings"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            onSubmit?.();
          } else if (event.key === "Escape") {
            if (value) {
              event.preventDefault();
              onChange("");
            } else {
              event.currentTarget.blur();
            }
          }
        }}
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        className="min-w-0 flex-1 appearance-none border-0 bg-transparent text-sm text-primary shadow-none outline-none no-focus-outline"
      />
      <SlideCollapse show={Boolean(value)} gap="0.75rem">
        <Button variant="ghost" surface="secondary" size="iconSm" aria-label="Clear the settings search" onClick={() => onChange("")}>
          <X size={ICON_SIZE.sm} aria-hidden="true" />
        </Button>
      </SlideCollapse>
    </div>
  );
}

/**
 * Group ranked hits by category, keeping the order the categories first
 * appeared in the ranked list. A category hit becomes the group's clickable
 * header rather than another result row.
 * @param {import("../../lib/settingsSearch.js").SettingsHit[]} results
 */
function groupResults(results) {
  /** @type {{ categoryId: string, categoryLabel: string, categoryIcon?: any, categoryHit?: import("../../lib/settingsSearch.js").SettingsHit, items: import("../../lib/settingsSearch.js").SettingsHit[] }[]} */
  const groups = [];
  /** @type {Map<string, (typeof groups)[number]>} */
  const byCategory = new Map();
  for (const hit of results) {
    let group = byCategory.get(hit.categoryId);
    if (!group) {
      group = {
        categoryId: hit.categoryId,
        categoryLabel: hit.categoryLabel,
        categoryIcon: hit.categoryIcon,
        items: [],
      };
      byCategory.set(hit.categoryId, group);
      groups.push(group);
    }
    if (hit.categoryIcon && !group.categoryIcon) group.categoryIcon = hit.categoryIcon;
    if (hit.kind === "category") {
      group.categoryHit = hit;
      group.categoryLabel = hit.categoryLabel || group.categoryLabel;
    } else {
      group.items.push(hit);
    }
  }
  return groups;
}

/** @param {import("../../lib/settingsSearch.js").SettingsHit} hit */
function secondaryLine(hit) {
  if (hit.kind === "row") return hit.cardTitle || hit.categoryLabel;
  return "";
}

/**
 * What the search found. `results` is null while the index is still being built.
 *
 * @param {{
 *   query: string,
 *   results: import("../../lib/settingsSearch.js").SettingsHit[] | null,
 *   onPick: (hit: import("../../lib/settingsSearch.js").SettingsHit) => void,
 * }} props
 */
export function SettingsSearchResults({ query, results, onPick }) {
  const listRef = useRef(/** @type {HTMLUListElement|null} */ (null));
  const groups = results ? groupResults(results) : [];
  const settingCount = results ? results.filter((hit) => hit.kind !== "category").length : 0;
  const order = results
    ? results.map((hit) => `${hit.categoryId}/${hit.kind}/${hit.cardTitle}/${hit.title}`).join("\u0000")
    : "";
  useFlipList(listRef, order);
  let status = "Searching settings";
  if (results) {
    if (results.length === 0) status = "No matches";
    else if (settingCount === 0) {
      status = `${groups.length} ${groups.length === 1 ? "category" : "categories"}`;
    } else {
      status = `${settingCount} ${settingCount === 1 ? "setting" : "settings"} in ${groups.length} ${groups.length === 1 ? "category" : "categories"}`;
    }
  }
  return (
    <div data-slot="settings-search-results" className="space-y-4">
      <h1 className="sticky top-0 z-10 surface-primary pt-1 text-2xl font-mono font-normal text-secondary">Search results</h1>
      <p role="status" className="sr-only">{status}</p>
      {results && results.length === 0 ? (
        <EmptyState
          icon={SearchX}
          title={`Nothing in Settings matches "${query.trim()}".`}
          description="Try a shorter or different word."
        />
      ) : null}
      {results && results.length > 0 ? (
        <ul ref={listRef} className="m-late grid gap-2 pb-16 md:pb-20">
          {groups.map((group) => {
            const Icon = group.categoryIcon;
            const categoryHit = group.categoryHit || {
              kind: "category",
              categoryId: group.categoryId,
              categoryLabel: group.categoryLabel,
              title: group.categoryLabel,
              cardTitle: "",
              text: "",
              ...(group.categoryIcon ? { categoryIcon: group.categoryIcon } : {}),
            };
            return (
              <li
                key={`category/${group.categoryId}`}
                data-flip-key={`category/${group.categoryId}`}
                data-settings-search-group={group.categoryId}
                className="rounded-large-element surface-secondary p-2"
              >
                <button
                  type="button"
                  aria-label={`Open ${group.categoryLabel} settings`}
                  onClick={() => {
                    haptic("selection");
                    onPick(categoryHit);
                  }}
                  className="flex w-full items-center gap-2 rounded-pill px-3 py-2 text-left hover:ring-2 hover:ring-accent focus-visible:ring-2 focus-visible:ring-accent m-state m-press"
                >
                  {Icon ? <Icon size={ICON_SIZE.md} className="shrink-0" aria-hidden="true" /> : null}
                  <span className="font-mono">{group.categoryLabel}</span>
                </button>
                {group.items.length > 0 ? (
                  <ul className="mt-1 grid gap-1">
                    {group.items.map((hit) => {
                      const secondary = secondaryLine(hit);
                      const flipKey = `${hit.categoryId}/${hit.kind}/${hit.cardTitle}/${hit.title}`;
                      return (
                        <li key={flipKey} data-flip-key={flipKey}>
                          <button
                            type="button"
                            onClick={() => {
                              haptic("selection");
                              onPick(hit);
                            }}
                            className="block w-full rounded-large-element surface-primary px-4 py-2.5 text-left hover:ring-2 hover:ring-accent focus-visible:ring-2 focus-visible:ring-accent m-state m-press"
                          >
                            <span className="block font-mono">{hit.title}</span>
                            {secondary ? <span className="block text-sm">{secondary}</span> : null}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
