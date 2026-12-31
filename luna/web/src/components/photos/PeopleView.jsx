import { useId, useState } from "react";
import PropTypes from "prop-types";
import { Eye, EyeOff, Search, Users, X } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import EmptyState from "@libreloom/ui/components/common/EmptyState.jsx";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import FaceCrop, { FaceStack } from "./FaceCrop.jsx";

const EMPTY_LIST = [];

/**
 * @typedef {import("./PeopleRow.jsx").PersonEntry} PersonEntry
 */

/*** @param {number|undefined} count */
function photoCount(count) {
  const value = Number.isFinite(count) ? Number(count) : 0;
  return `${value} ${value === 1 ? "photo" : "photos"}`;
}

/**
 * @param {{
 *   entry: PersonEntry,
 *   onOpenPerson?: (entry: PersonEntry) => void,
 *   onNameGroup?: (entry: PersonEntry) => void,
 * }} props
 */
function PersonCard({ entry, onOpenPerson, onNameGroup }) {
  const named = Boolean(entry?.name);
  return (
    <button
      type="button"
      aria-label={named ? entry.name : "Add name"}
      title={named ? entry.name : undefined}
      onClick={() => {
        haptic("selection");
        if (named) onOpenPerson?.(entry);
        else onNameGroup?.(entry);
      }}
      className="group m-state m-press-card block w-full cursor-pointer overflow-hidden rounded-large-element surface-secondary text-left outline-none no-focus-outline focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-primary"
      data-slot="person-card"
    >
      <div className="relative flex aspect-square items-center justify-center surface-primary">
        {named ? (
          <div className="block h-24 w-24 overflow-hidden rounded-full border-2 border-current/20 p-0.5 group-hover:border-accent md:h-32 md:w-32">
            <FaceCrop cover={entry.cover} size={128} fill className="h-full w-full" />
          </div>
        ) : (
          <FaceStack
            cover={entry.cover}
            size={128}
            className="h-24 w-24 md:h-32 md:w-32"
          />
        )}
      </div>
      <div className="p-3">
        <p className="truncate font-mono text-sm">{named ? entry.name : "Add name"}</p>
        <p className="mt-1 text-xs">{photoCount(entry.count)}</p>
      </div>
    </button>
  );
}

PersonCard.propTypes = {
  entry: PropTypes.object.isRequired,
  onOpenPerson: PropTypes.func,
  onNameGroup: PropTypes.func,
};

/**
 * The all-people view: searchable grid of named people and unnamed groups,
 * plus a quiet reveal section for people hidden by this viewer.
 *
 * @param {{
 *   people?: PersonEntry[],
 *   hiddenPeople?: PersonEntry[],
 *   onOpenPerson?: (entry: PersonEntry) => void,
 *   onNameGroup?: (entry: PersonEntry) => void,
 *   onUnhide?: (entry: PersonEntry) => void,
 * }} props
 */
export default function PeopleView({
  people = EMPTY_LIST,
  hiddenPeople = EMPTY_LIST,
  onOpenPerson,
  onNameGroup,
  onUnhide,
}) {
  const [query, setQuery] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  const searchId = useId();

  if (people.length === 0 && hiddenPeople.length === 0) {
    return (
      <div data-slot="people-view">
        <EmptyState
          icon={Users}
          title="No people yet"
          description="Luna adds people here as it finds them in your photos."
        />
      </div>
    );
  }

  const needle = query.trim().toLowerCase();
  const matches = (entry) =>
    !needle || Boolean(entry?.name && String(entry.name).toLowerCase().includes(needle));
  const visiblePeople = people.filter(matches);
  const visibleHidden = hiddenPeople.filter(matches);
  const noMatches = Boolean(needle) && visiblePeople.length === 0 && visibleHidden.length === 0;

  return (
    <div className="space-y-4" data-slot="people-view">
      <div className="w-full sm:w-72">
        <div className="flex items-center gap-1 surface-secondary rounded-pill border-2 border-primary/20 p-1 focus-within:border-accent m-state">
          <div className="relative min-w-0 flex-1 surface-primary rounded-pill">
            <Search
              size={18}
              className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2"
              aria-hidden="true"
            />
            <input
              id={searchId}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && query) {
                  event.preventDefault();
                  haptic("light");
                  setQuery("");
                }
              }}
              placeholder="Search people"
              aria-label="Search people"
              className="w-full rounded-pill bg-transparent py-2 pl-11 pr-9 text-sm text-secondary focus:outline-none no-focus-outline [&::-webkit-search-cancel-button]:appearance-none [&::-webkit-search-cancel-button]:hidden"
            />
            {query ? (
              <button
                type="button"
                aria-label="Clear search"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-pill p-1 m-state m-press hover:bg-secondary/10"
                onClick={() => {
                  haptic("light");
                  setQuery("");
                }}
              >
                <X size={15} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        </div>
      </div>

      {noMatches ? (
        <EmptyState
          icon={Users}
          title="No people match"
          description="Try another name or clear the search."
          action={
            <Button variant="primary" onClick={() => setQuery("")}>
              <X size={ICON_SIZE.sm} aria-hidden="true" />
              Clear search
            </Button>
          }
        />
      ) : (
        <>
          {visiblePeople.length > 0 ? (
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4">
              {visiblePeople.map((entry) => (
                <PersonCard
                  key={entry.id}
                  entry={entry}
                  onOpenPerson={onOpenPerson}
                  onNameGroup={onNameGroup}
                />
              ))}
            </div>
          ) : null}

          {visibleHidden.length > 0 ? (
            <div className="space-y-3">
              <Button
                variant="outline"
                size="sm"
                surface="primary"
                aria-expanded={showHidden}
                onClick={() => setShowHidden((open) => !open)}
              >
                {showHidden ? (
                  <EyeOff size={ICON_SIZE.sm} aria-hidden="true" />
                ) : (
                  <Eye size={ICON_SIZE.sm} aria-hidden="true" />
                )}
                {showHidden ? "Hide hidden people" : "Show hidden people"} ({visibleHidden.length})
              </Button>
              {showHidden ? (
                <div
                  className="m-late grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4"
                  data-slot="hidden-people-grid"
                >
                  {visibleHidden.map((entry) => (
                    <div
                      key={entry.id}
                      className="overflow-hidden rounded-large-element surface-secondary"
                      data-slot="hidden-person-card"
                    >
                      <div className="relative flex aspect-square items-center justify-center surface-primary">
                        <div className="block h-24 w-24 overflow-hidden rounded-full border-2 border-current/20 p-0.5 md:h-32 md:w-32">
                          <FaceCrop cover={entry.cover} size={128} fill className="h-full w-full" />
                        </div>
                      </div>
                      <div className="space-y-2 p-3">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="truncate font-mono text-sm">
                              {entry.name || "Unnamed group"}
                            </p>
                            <p className="mt-1 text-xs">{photoCount(entry.count)}</p>
                          </div>
                          <Pill>Hidden</Pill>
                        </div>
                        <Button
                          variant="outline"
                          size="sm"
                          surface="secondary"
                          onClick={() => onUnhide?.(entry)}
                        >
                          <Eye size={ICON_SIZE.sm} aria-hidden="true" />
                          Show
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

PeopleView.propTypes = {
  people: PropTypes.arrayOf(PropTypes.object),
  hiddenPeople: PropTypes.arrayOf(PropTypes.object),
  onOpenPerson: PropTypes.func,
  onNameGroup: PropTypes.func,
  onUnhide: PropTypes.func,
};
