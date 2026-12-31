import PropTypes from "prop-types";
import { ChevronRight } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import FaceCrop, { FaceStack } from "./FaceCrop.jsx";

const EMPTY_LIST = [];

/**
 * @typedef {import("./FaceCrop.jsx").FaceCover} FaceCover
 * @typedef {{
 *   id: string,
 *   kind: "person"|"group"|"face",
 *   name: string|null,
 *   count: number,
 *   hidden?: boolean,
 *   can_edit: boolean,
 *   cover: FaceCover|null,
 * }} PersonEntry
 */

/**
 * The horizontal People shelf in Library. Shows named people and unnamed
 * groups of two or more; the whole tile is one control with its own selection
 * haptic. Hides itself when there is nothing to show.
 *
 * @param {{
 *   people?: PersonEntry[],
 *   onOpenPerson?: (entry: PersonEntry) => void,
 *   onNameGroup?: (entry: PersonEntry) => void,
 *   onShowAll?: () => void,
 * }} props
 */
export default function PeopleRow({
  people = EMPTY_LIST,
  onOpenPerson,
  onNameGroup,
  onShowAll,
}) {
  if (!people.length) return null;

  return (
    <section
      className="m-late space-y-3 rounded-large-element surface-secondary p-4"
      data-slot="people-row"
      aria-label="People"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-mono text-sm">People</h2>
        <Button
          variant="ghost"
          size="sm"
          surface="secondary"
          onClick={() => onShowAll?.()}
        >
          Show all
          <ChevronRight size={ICON_SIZE.sm} aria-hidden="true" />
        </Button>
      </div>
      <ul className="flex gap-4 overflow-x-auto pb-1" aria-label="People">
        {people.map((entry) => {
          const named = Boolean(entry?.name);
          return (
            <li key={entry.id} className="shrink-0">
              <button
                type="button"
                aria-label={named ? entry.name : "Add name"}
                title={named ? entry.name : undefined}
                onClick={() => {
                  haptic("selection");
                  if (named) onOpenPerson?.(entry);
                  else onNameGroup?.(entry);
                }}
                className="group m-state m-press flex cursor-pointer flex-col items-center gap-1.5 rounded-large-element px-1 py-1 text-center outline-none no-focus-outline focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-secondary"
              >
                {named ? (
                  <div className="block h-14 w-14 overflow-hidden rounded-full border-2 border-current/20 p-0.5 group-hover:border-accent md:h-16 md:w-16">
                    <FaceCrop cover={entry.cover} size={64} fill className="h-full w-full" />
                  </div>
                ) : (
                  <FaceStack
                    cover={entry.cover}
                    size={64}
                    className="h-14 w-14 md:h-16 md:w-16"
                  />
                )}
                <span className="block max-w-[4.5rem] truncate text-xs font-mono">
                  {named ? entry.name : "Add name"}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

PeopleRow.propTypes = {
  people: PropTypes.arrayOf(PropTypes.object),
  onOpenPerson: PropTypes.func,
  onNameGroup: PropTypes.func,
  onShowAll: PropTypes.func,
};
